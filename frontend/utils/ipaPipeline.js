// End-to-end pipeline: Apple auth → choose app → download IPA from CDN →
// WASM patch → multipart upload to R2 → return asset_id for OTA install.
//
// Every phase reports a stage, and every failure surfaces as a PipelineError
// naming the stage it died in (see pipelineStages.js). Retries are bounded:
// CDN range requests get a few attempts with backoff, never an endless loop.

import { Store } from './appleApi.js'
import { isAuthorizationFailure } from './appleSessionRecovery.js'
import { classifyAppleLoginState, LOGIN_STATES } from './appleLoginState.js'
import { isCompleteCode, normalizeCode, retryTransientAppleLogin } from './appleLoginFlow.js'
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
  appIdentifier,
  appVerId,
  onStage,
  onAuthRequired,
  savedAuth,
  onAuthUpdated,
  login,
}) {
  const stage = (s, p, m) => onStage && onStage({ stage: s, progress: p, message: m })

  await wakeLock.acquire()
  try {

  const store = new Store()
  let authInfo = null
  // A verification challenge may be answered at most once per pipeline run:
  // the login this pipeline paused for, and the purchase it replays, are both
  // one-shot. Anything else either loops or pops a code the user did not ask
  // for.
  let challengesUsed = 0

  function authInfoFrom(result) {
    return { dsPersonId: result.dsPersonId, passwordToken: result.passwordToken, region: result.region }
  }

  async function persistAuth() {
    if (!authInfo) return
    await onAuthUpdated?.({ ...authInfo })
  }

  function authFailure(stageName, auth) {
    return new PipelineError(
      stageName,
      auth.customerMessage || 'Apple 登录失败，请核对账号信息后重试',
      { appleResult: auth },
    )
  }

  /**
   * One sign-in attempt with an optional verification code. `attempt` 4 goes
   * out for the credentials step and `attempt` 2 for the code step, which is
   * the two-step split Apple expects; the code is never guessed here.
   */
  async function signIn(code = '') {
    const auth = await retryTransientAppleLogin(
      () => store.authenticate(email, applePassword, code, { signal: login?.signal }),
      { signal: login?.signal, onRetry: login?.onRetry },
    )
    login?.signal?.throwIfAborted()
    return auth
  }

  /**
   * Interactive sign-in. When Apple answers with a verification challenge the
   * pipeline parks here and hands the step to the UI (the same code-step
   * component the settings page uses); the download resumes once the code
   * arrives. A missing handler is a readable failure, never a silent retry.
   */
  async function authenticateInteractively({ reason = 'login', allowChallenge = true } = {}) {
    stage('apple-auth', 0, reason === 'recover' ? '登录状态已失效，正在重新登录…' : 'Apple ID 登录中…')
    const auth = await signIn('')
    if (auth._state === 'success' && auth.dsPersonId && auth.passwordToken) {
      authInfo = authInfoFrom(auth)
      await persistAuth()
      return auth
    }

    const state = classifyAppleLoginState(auth)
    if (state === LOGIN_STATES.mfaRequired) {
      if (!allowChallenge || challengesUsed >= 1 || typeof onAuthRequired !== 'function') {
        throw authFailure('authorize', {
          ...auth,
          customerMessage: '该 Apple 账号需要验证码才能继续，请先完成验证后重试下载',
        })
      }
      challengesUsed += 1
      stage('apple-auth', 0, '需要验证码，等待输入…')
      const code = normalizeCode(await onAuthRequired({ email, reason }))
      login?.signal?.throwIfAborted()
      if (!isCompleteCode(code)) {
        const err = new PipelineError('authorize', '需要 6 位验证码才能继续下载', { appleResult: auth })
        err.needsMfa = true
        err.cancelled = !code
        throw err
      }
      stage('apple-auth', 0, '正在验证验证码…')
      const verified = await signIn(code)
      if (verified._state !== 'success' || !verified.dsPersonId || !verified.passwordToken) {
        const verifiedState = classifyAppleLoginState(verified)
        const err = authFailure('authorize', verifiedState === LOGIN_STATES.mfaRequired
          ? { ...verified, customerMessage: '验证码不正确或已过期，请重新登录并输入新的验证码' }
          : verified)
        // The challenge is spent either way; the UI has to start over.
        err.needsMfa = true
        throw err
      }
      authInfo = authInfoFrom(verified)
      await persistAuth()
      return verified
    }

    throw authFailure('authorize', auth)
  }

  /**
   * 2034 / 2042 recovery: at most one replay of the request that failed. A
   * challenge during recovery is allowed only when the pipeline has not asked
   * for a code yet, so recovery can never produce a second prompt.
   */
  async function requestWithSessionRecovery(request, stageName) {
    const first = await request()
    if (!isAuthorizationFailure(first)) return first
    if (!applePassword) throw new PipelineError('authorize', '没有可用的账号密码，请到设置里重新登录该账号')
    await authenticateInteractively({ reason: 'recover', allowChallenge: challengesUsed < 1 })
    const replayed = await request()
    if (isAuthorizationFailure(replayed)) {
      throw sessionExpired(stageName, replayed, '重新登录后 Apple 仍拒绝授权，请到设置里重新登录该账号')
    }
    return replayed
  }

  async function ensureLicense() {
    return requestWithSessionRecovery(
      () => store.ensureLicense(appIdentifier, appVerId, authInfo),
      'authorize',
    )
  }

  // Phase 1: is the stored token still good? A 2042/2034 answer here only
  // selects the licence, but a downloadProduct 2042 would need a fresh login,
  // so check the token with an endpoint that never re-authenticates. This is
  // also why an already-purchased app with a live session never signs in.
  let dl = null
  if (savedAuth?.dsPersonId && savedAuth?.passwordToken) {
    stage('apple-auth', 0.02, '确认已保存的登录状态…')
    authInfo = {
      dsPersonId: savedAuth.dsPersonId,
      passwordToken: savedAuth.passwordToken,
      region: savedAuth.region,
    }
    try {
      const check = await store.downloadProduct(appIdentifier, appVerId, authInfo)
      // A live session answers with the song list, a licence error (not
      // purchased yet), or a region mismatch. Only a dead session means the
      // stored token is worthless.
      if (isAuthorizationFailure(check)) {
        authInfo = null
      } else {
        // The token answered, so its answer is the download answer: asking
        // again would be a second request for the same thing.
        dl = check
      }
    } catch {
      // An unchecked token is retried below through the normal path.
      authInfo = null
    }
    if (!authInfo) stage('apple-auth', 0.02, '已保存的登录状态已失效…')
  }

  // Phase 2: sign in only when there is no usable token.
  if (!authInfo) {
    await authenticateInteractively()
  }

  // Phase 3: downloadProduct now. The licence is only bought when Apple says
  // this account does not have it; buyProduct is not idempotent, so it is not
  // sent as a probe on every download.
  if (!dl) {
    stage('apple-download', 0.05, '获取下载信息…')
    dl = await requestWithSessionRecovery(
      () => store.downloadProduct(appIdentifier, appVerId, authInfo),
      'download-url',
    )
  }

  if (dl._state !== 'success' && classifyPurchaseStatus(dl).state === 'not-purchased') {
    stage('apple-license', 0.05, '该账号还没有此应用，正在获取许可…')
    const license = await ensureLicense()
    if (license._state !== 'success') {
      const failureType = String(license.failureType ?? '')
      if (failureType === '2034' || failureType === '2042') {
        throw sessionExpired('authorize', license, 'Apple 登录状态已失效，请到设置里重新登录该账号')
      }
      const err = licenseFailure('authorize', license)
      // Apple can ask for a code at the purchase step instead of the login
      // step; that is the same second step, not a purchase failure.
      if (classifyAppleLoginState(license) === LOGIN_STATES.mfaRequired) {
        err.needsMfa = true
        err.customerMessage = 'Apple 要求重新验证此账号后才能获取许可，请完成验证码验证'
      }
      throw err
    }
    stage('apple-license', 0.08, '许可已获取，重新获取下载信息…')
    // Exactly one replay of the download after the licence landed.
    dl = await requestWithSessionRecovery(
      () => store.downloadProduct(appIdentifier, appVerId, authInfo),
      'download-url',
    )
  }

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
    const err = licenseFailure('download-url', dl)
    if (classifyAppleLoginState(dl) === LOGIN_STATES.mfaRequired) {
      err.needsMfa = true
      err.customerMessage = 'Apple 要求重新验证此账号，请完成验证码验证后再下载'
    }
    throw err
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
