// End-to-end pipeline: Apple auth → choose app → download IPA from CDN →
// WASM patch → multipart upload to R2 → return asset_id for OTA install.
//
// Every phase reports a stage, and every failure surfaces as a PipelineError
// naming the stage it died in (see pipelineStages.js). Retries are bounded:
// CDN range requests get a few attempts with backoff, never an endless loop.

import { Store } from './appleApi.js'
import { withApple2042Recovery } from './appleSessionRecovery.js'
import { classifyPurchaseStatus } from './purchaseStatus.js'
import { uploadMultipart } from './r2Upload.js'
import * as wakeLock from './wakeLock.js'
import {
  PipelineError,
  assertCompleteDownload,
  isRetryableError,
  isRetryableStatus,
  runStage,
  withRetry,
} from './pipelineStages.js'

let wasmModule = null

function licenseFailure(stage, license) {
  const purchase = classifyPurchaseStatus(license)
  const specific = purchase.detail && purchase.detail.kind !== 'unknown'
  const appleMessage = String(license?.customerMessage || '').replace(/[。.!！]+$/, '')
  // Classified login/region copy wins. Otherwise keep Apple's own sentence
  // (no licence, delisted, unknown) and still attach the next step.
  const message = specific
    ? `${purchase.message}，${purchase.nextStep}`
    : `${appleMessage || purchase.message}，${purchase.nextStep}`
  return new PipelineError(stage, message, {
    purchaseRequired: purchase.state === 'not-purchased',
    purchaseState: purchase.state,
    appleResult: license,
  })
}

function sessionExpired(stage, result, fallback) {
  return new PipelineError(stage, result?.customerMessage || fallback, {
    appleResult: result,
    purchaseState: 'session-expired',
  })
}

async function getWasm() {
  if (wasmModule) return wasmModule
  const wasmJsUrl = new URL('/wasm/ipa_wasm.js', window.location.origin).href
  const wasmBgUrl = new URL('/wasm/ipa_wasm_bg.wasm', window.location.origin).href
  const mod = await import(/* @vite-ignore */ wasmJsUrl)
  await mod.default(wasmBgUrl)
  wasmModule = mod
  return mod
}

const CDN_CHUNK_SIZE = 8 * 1024 * 1024 // 8 MB
const CDN_RANGE_ATTEMPTS = 3

function getHeader(headers, name) {
  return headers.get(name) || headers.get(name.toLowerCase()) || headers.get(name.toUpperCase())
}

function parseTotalSize(resp) {
  const contentRange = getHeader(resp.headers, 'content-range')
  if (contentRange) {
    const m = contentRange.match(/\/([0-9]+)$/)
    if (m) return Number.parseInt(m[1], 10)
  }
  const contentLength = getHeader(resp.headers, 'content-length')
  if (contentLength) return Number.parseInt(contentLength, 10)
  return 0
}

function cdnProxyUrl(cdnUrl) {
  return `/apple/cdn?url=${encodeURIComponent(cdnUrl)}`
}

async function fetchWithTimeout(url, init, timeoutMs) {
  const controller = new AbortController()
  const timeout = window.setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await fetch(url, { ...init, signal: controller.signal })
  } finally {
    window.clearTimeout(timeout)
  }
}

async function probeBrowserCdn(cdnUrl) {
  try {
    const resp = await fetchWithTimeout(
      cdnUrl,
      {
        method: 'GET',
        mode: 'cors',
        credentials: 'omit',
        cache: 'no-store',
        headers: { Range: 'bytes=0-0' },
      },
      8000
    )
    if (resp.status !== 206 && resp.status !== 200) return null
    const buf = new Uint8Array(await resp.arrayBuffer())
    const total = parseTotalSize(resp)
    if (!total || !buf.byteLength) return null
    return { mode: 'direct', total, firstChunk: buf, firstRange: getHeader(resp.headers, 'content-range') || '' }
  } catch {
    return null
  }
}

async function probeProxyCdn(cdnUrl) {
  const url = cdnProxyUrl(cdnUrl)
  const resp = await fetch(url, {
    method: 'GET',
    credentials: 'include',
    cache: 'no-store',
    headers: { Range: 'bytes=0-0' },
  })
  if (!resp.ok && resp.status !== 206) {
    const text = await resp.text().catch(() => '')
    throw new Error(`CDN 探测失败: ${resp.status}${text ? ` ${text}` : ''}`)
  }
  const buf = new Uint8Array(await resp.arrayBuffer())
  const total = parseTotalSize(resp)
  if (!total || !buf.byteLength) {
    throw new Error('CDN 未返回可用的 Content-Length/Content-Range，已拒绝全量下载以避免 Worker OOM')
  }
  return { mode: 'proxy', total, firstChunk: buf, firstRange: getHeader(resp.headers, 'content-range') || '' }
}

function rangeStartFromProbe(probe) {
  if (!probe.firstRange) return 0
  const m = probe.firstRange.match(/^bytes\s+(\d+)-(\d+)\//i)
  if (!m) return 0
  return Number.parseInt(m[1], 10)
}

function rangeEndFromProbe(probe) {
  if (!probe.firstRange) return probe.firstChunk.byteLength - 1
  const m = probe.firstRange.match(/^bytes\s+(\d+)-(\d+)\//i)
  if (!m) return probe.firstChunk.byteLength - 1
  return Number.parseInt(m[2], 10)
}

async function fetchRange(cdnUrl, mode, start, end) {
  const url = mode === 'direct' ? cdnUrl : cdnProxyUrl(cdnUrl)
  const expected = end - start + 1
  return withRetry(
    async () => {
      const resp = await fetchWithTimeout(
        url,
        {
          method: 'GET',
          mode: mode === 'direct' ? 'cors' : 'same-origin',
          credentials: mode === 'direct' ? 'omit' : 'include',
          cache: 'no-store',
          headers: { Range: `bytes=${start}-${end}` },
        },
        60_000,
      )
      if (resp.status !== 206 && resp.status !== 200) {
        const text = await resp.text().catch(() => '')
        const err = new Error(`CDN 分段 ${start}-${end} 失败（HTTP ${resp.status}）${text ? ` ${text}` : ''}`)
        err.status = resp.status
        // Only server-side / rate-limit failures are worth another attempt.
        err.retryable = isRetryableStatus(resp.status)
        throw err
      }
      const buf = new Uint8Array(await resp.arrayBuffer())
      if (buf.byteLength !== expected) {
        const err = new Error(`CDN 分段 ${start}-${end} 长度不符：收到 ${buf.byteLength}，应为 ${expected}`)
        err.retryable = true
        throw err
      }
      return buf
    },
    { attempts: CDN_RANGE_ATTEMPTS, baseDelayMs: 500, shouldRetry: isRetryableError },
  )
}

async function fetchIpaToBytes(cdnUrl, onProgress) {
  const directProbe = await probeBrowserCdn(cdnUrl)
  const probe = directProbe || (await probeProxyCdn(cdnUrl))
  const { mode, total } = probe
  const out = new Uint8Array(total)

  const firstStart = rangeStartFromProbe(probe)
  const firstEnd = rangeEndFromProbe(probe)
  // Refuse to assemble anything that does not start at byte 0: a probe that
  // began mid-file would leave a hole the CDN never fills.
  if (firstStart !== 0) {
    throw new PipelineError('cdn-fetch', `CDN 探测返回了非起始分段（偏移 ${firstStart}）`)
  }
  out.set(probe.firstChunk, firstStart)
  let received = probe.firstChunk.byteLength
  if (onProgress) onProgress({ received, total, fraction: received / total, mode })

  let offset = firstEnd + 1
  while (offset < total) {
    const end = Math.min(offset + CDN_CHUNK_SIZE - 1, total - 1)
    const chunk = await fetchRange(cdnUrl, mode, offset, end)
    out.set(chunk, offset)
    received += chunk.byteLength
    offset = end + 1
    if (onProgress) onProgress({ received, total, fraction: received / total, mode })
  }

  // Whole-file reconciliation before the bytes go anywhere near the patcher.
  assertCompleteDownload({ received, total })
  return out
}

export async function runPipeline({
  email,
  applePassword,
  mfa,
  appIdentifier,
  appVerId,
  onStage,
  savedAuth,
  onAuthUpdated,
  login,
}) {
  const stage = (s, p, m) => onStage && onStage({ stage: s, progress: p, message: m })

  await wakeLock.acquire()
  try {

  const store = new Store()
  let authInfo = null
  let licenseDone = false

  async function authenticate(code) {
    // Transient Apple failures are retried once in retryAppleLogin
    // (appleLoginRetry.js): bounded backoff, cancellable, and credential /
    // MFA / locked failures stop immediately because replaying cannot succeed.
    // Do not wrap this in withRetry as well or the two policies multiply.
    const auth = await store.authenticate(email, applePassword, code, { signal: login?.signal })
    login?.signal?.throwIfAborted()
    if (auth._state !== 'success' || !auth.dsPersonId || !auth.passwordToken) {
      // Keep the reliability layer's failure classification reachable from the
      // UI (mfa / locked / credentials), on top of the staged PipelineError.
      throw new PipelineError(
        'authorize',
        auth.customerMessage || 'Apple 登录失败，请核对账号信息后重试',
        { appleResult: auth },
      )
    }
    authInfo = { dsPersonId: auth.dsPersonId, passwordToken: auth.passwordToken, region: auth.region }
    await onAuthUpdated?.({ ...authInfo })
  }

  async function recoverAuthorization() {
    stage('apple-auth', 0.02, 'Apple 登录状态已失效，正在重新登录…')
    if (!applePassword) throw new PipelineError('authorize', '没有可用的账号密码，请到设置里重新登录该账号')
    // The account's own password is replayed; the verification code (if the
    // account needs one) is the user's to enter, so it is not guessed here.
    await authenticate(mfa || '')
  }

  async function ensureLicense() {
    return withApple2042Recovery(
      () => store.ensureLicense(appIdentifier, appVerId, authInfo),
      recoverAuthorization,
    ).catch((err) => {
      throw err instanceof PipelineError ? err : new PipelineError('authorize', err.message, { cause: err })
    })
  }

  // Phase 1: Try reusing saved tokens via a quick ensureLicense probe.
  // Both 2034 and 2042 mean "this token is no longer accepted" — the Rust
  // implementation treats them as the same session-expiry class. A saved token
  // is only reused when Apple actually answered the probe with a licence.
  if (savedAuth?.dsPersonId && savedAuth?.passwordToken) {
    stage('apple-auth', 0.02, '尝试验证已保存的登录状态…')
    authInfo = {
      dsPersonId: savedAuth.dsPersonId,
      passwordToken: savedAuth.passwordToken,
      region: savedAuth.region,
    }
    let probe = null
    try {
      probe = await ensureLicense()
    } catch (err) {
      // A probe failure must not abort the download: fall through to a fresh
      // sign-in, which is the one thing that can fix an expired session.
      if (!(err instanceof PipelineError) || err.stage !== 'authorize') throw err
      probe = null
    }
    // Only a real licence reuses the saved token. 2034 is the same dead-session
    // class as 2042 here; the read-only purchase checker still treats a bare
    // 2034 as already owned when the user asks.
    if (probe?._state === 'success') {
      licenseDone = true
      stage('apple-auth', 0.05, '登录状态有效 ✓')
    } else {
      authInfo = null
    }
  }

  // Phase 2: Fresh authentication
  if (!authInfo) {
    stage('apple-auth', 0, 'Apple ID 登录中…')
    await authenticate(mfa)
  }

  // Phase 3: ensureLicense (buyProduct)
  if (!licenseDone) {
    stage('apple-license', 0.05, '确认 license（buyProduct）…')
    const license = await ensureLicense()
    // buyProduct answers with no failureType once the licence exists. 2034 /
    // 2042 mean the session, not the licence, is the problem: withApple2042
    // Recovery already replayed 2042, so reaching here means the user has to
    // sign in again. Every other answer keeps the three purchase states.
    if (license._state !== 'success') {
      const failureType = String(license.failureType ?? '')
      if (failureType === '2034' || failureType === '2042') {
        throw sessionExpired(
          'authorize',
          license,
          'Apple 登录状态已失效，请到设置里重新登录该账号',
        )
      }
      throw licenseFailure('authorize', license)
    }
  }

  stage('apple-download', 0.1, '获取下载 URL（downloadProduct）…')
  const dl = await withApple2042Recovery(
    () => store.downloadProduct(appIdentifier, appVerId, authInfo),
    recoverAuthorization,
  )
  if (dl._state !== 'success') {
    // downloadProduct already turned Apple's code into an actionable message
    // (no licence / signed out / delisted). Session codes stay a login problem;
    // everything else carries the purchase three-state.
    const failureType = String(dl.failureType ?? '')
    if (failureType === '2034' || failureType === '2042') {
      throw sessionExpired(
        'download-url',
        dl,
        'Apple 登录状态已失效，请到设置里重新登录该账号',
      )
    }
    throw licenseFailure('download-url', dl)
  }
  const songList0 = dl.songList?.[0]
  if (!songList0) throw new PipelineError('download-url', 'Apple 返回的下载信息为空')
  const cdnUrl = songList0.URL || songList0.url
  if (!cdnUrl) throw new PipelineError('download-url', '下载信息缺少 URL')

  stage('cdn-fetch', 0.15, '探测 Apple CDN 下载方式…')
  let downloadMode = 'proxy'
  const ipaBytes = await runStage('cdn-fetch', () =>
    fetchIpaToBytes(cdnUrl, ({ fraction, received, total, mode }) => {
      downloadMode = mode
      const modeLabel = mode === 'direct' ? '直连' : '代理'
      stage('cdn-fetch', 0.15 + fraction * 0.40, `${modeLabel}下载中 ${Math.round(received / 1024 / 1024)} / ${Math.round(total / 1024 / 1024)} MB`)
    }),
  )

  stage('wasm-patch', 0.55, 'WASM 注入 sinf + iTunesMetadata…')
  const { patched, inspection, bundleId, version, title } = await runStage('patch', async () => {
    const wasm = await getWasm()
    const out = wasm.applyPatch(ipaBytes, JSON.stringify(songList0), email)
    stage('inspect', 0.65, '检查注入结果…')
    const info = wasm.inspect(out)
    const bid = info.bundle_id || songList0.metadata?.bundleId || ''
    const ver = info.bundle_short_version || songList0.metadata?.bundleShortVersionString || ''
    const name = info.bundle_display_name || songList0.metadata?.bundleDisplayName || songList0.metadata?.itemName || 'App'
    if (!bid || !ver) throw new Error('无法确定 bundleId/version，IPA 可能损坏')
    return { patched: out, inspection: info, bundleId: bid, version: ver, title: name }
  })

  stage('upload', 0.7, '上传到 R2…')
  const { assetId, linkSegment } = await runStage('upload', () =>
    uploadMultipart({
      bytes: patched,
      bundleId,
      version,
      title,
      email,
      contentType: 'application/octet-stream',
      onStage: ({ message }) => stage('upload', 0.7, message),
      onProgress: ({ fraction }) => {
        stage('upload', 0.7 + fraction * 0.28, `上传中 ${Math.round(fraction * 100)}%`)
      },
    }),
  )

  stage('link', 0.99, '生成安装链接…')
  const assetLinks = await runStage('link', () => {
    if (!assetId) throw new Error('缺少 asset id，未生成安装链接')
    // The signed segment comes from the Worker; it carries the expiry and HMAC.
    const origin = location.origin
    const segment = linkSegment || assetId
    const manifestUrl = `${origin}/m/${segment}.plist`
    return {
      installUrl: `${origin}/i/${segment}`,
      manifestUrl,
      itmsServicesUrl: `itms-services://?action=download-manifest&url=${encodeURIComponent(manifestUrl)}`,
    }
  })

  stage('done', 1, '完成')
  return {
    assetId,
    bundleId,
    version,
    title,
    inspection,
    downloadMode,
    ...assetLinks,
  }
  } finally {
    await wakeLock.release()
  }
}

export async function patchExistingIpa({ file, songList0Json, email, onStage }) {
  const stage = (s, p, m) => onStage && onStage({ stage: s, progress: p, message: m })
  stage('read-file', 0, '读取本地 IPA…')
  const buf = new Uint8Array(await file.arrayBuffer())
  stage('wasm-patch', 0.4, 'WASM patch…')
  const wasm = await getWasm()
  const patched = wasm.applyPatch(buf, songList0Json, email)
  const inspection = wasm.inspect(patched)
  return { patched, inspection }
}
