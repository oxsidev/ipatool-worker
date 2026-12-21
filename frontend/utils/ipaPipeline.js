// End-to-end pipeline: Apple auth → choose app → download IPA from CDN →
// WASM patch → multipart upload to R2 → return asset_id for OTA install.
//
// Every phase reports a stage, and every failure surfaces as a PipelineError
// naming the stage it died in (see pipelineStages.js). Retries are bounded:
// CDN range requests get a few attempts with backoff, never an endless loop.

import { Store } from './appleApi.js'
import { isAuthorizationFailure } from './appleSessionRecovery.js'
import { classifyAppleLoginState, failureCode, failureText, LOGIN_STATES } from './appleLoginState.js'
import { codeStep, initialLoginState, isCompleteCode, LOGIN_STEPS, submitLogin } from './appleLoginFlow.js'
import { classifyPurchaseStatus } from './purchaseStatus.js'
import { uploadMultipart } from './r2Upload.js'
import * as wakeLock from './wakeLock.js'
import {
  PipelineError,
  assertCompleteDownload,
  isRetryableError,
  runStage,
  withRetry,
} from './pipelineStages.js'

let wasmModule = null

function licenseFailure(stage, license) {
  const purchase = classifyPurchaseStatus(license)
  const specific = purchase.detail && purchase.detail.kind !== 'unknown'
  const appleMessage = String(license?.customerMessage || license?.appleCustomerMessage || '').replace(/[。.!！]+$/, '')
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

function purchaseFailure(result) {
  const text = failureText(result)
  if (failureCode(result) === '2059' || /confirm|terms|conditions|price|条款|确认|价格/i.test(text)) {
    const message = result.appleCustomerMessage?.replace(/[。.!！]+$/, '')
    return new PipelineError('purchase', [message, '请在当前账号地区的 App Store 查看价格、确认购买或接受条款']
      .filter(Boolean).join('，'), { appleResult: result })
  }
  return licenseFailure('purchase', result)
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

function rangeMatches(response, start, end, total) {
  return getHeader(response.headers, 'content-range') === `bytes ${start}-${end}/${total}`
}

async function readProbe(response, mode) {
  const match = getHeader(response.headers, 'content-range')?.match(/^bytes 0-0\/(\d+)$/)
  const total = Number(response.status === 206 ? match?.[1] : getHeader(response.headers, 'content-length'))
  if (!Number.isSafeInteger(total) || total <= 0) {
    await response.body?.cancel()
    throw new Error('CDN 未提供可读取的文件总大小（Content-Range 或 Content-Length）')
  }
  const firstChunk = new Uint8Array(await response.arrayBuffer())
  if (firstChunk.byteLength !== (response.status === 206 ? 1 : total)) {
    throw new Error('CDN 探测返回的文件长度不符')
  }
  return { mode, total, firstChunk }
}

function cdnStatusError(status) {
  const reason = {
    400: '下载地址无效或协议不受支持',
    401: '登录会话已失效',
    403: '访问被拒绝，下载地址可能已过期',
    404: '找不到下载文件',
    416: '下载分段不受支持',
    429: '请求过于频繁',
  }[status] || '服务器未能提供下载数据'
  const error = new Error(`CDN 请求失败（HTTP ${status}）：${reason}`)
  error.status = status
  return error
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
    return await readProbe(resp, 'direct')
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
  if (resp.status !== 206 && resp.status !== 200) {
    await resp.body?.cancel()
    throw cdnStatusError(resp.status)
  }
  return readProbe(resp, 'proxy')
}

async function fetchRange(cdnUrl, mode, start, end, total) {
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
      if (!resp.ok) {
        await resp.body?.cancel()
        throw cdnStatusError(resp.status)
      }
      if (resp.status !== 206 || !rangeMatches(resp, start, end, total)) {
        await resp.body?.cancel()
        throw new Error('CDN 返回的分段位置或文件总大小不符')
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
  if (directProbe) {
    try {
      return await assembleIpa(cdnUrl, directProbe, onProgress)
    } catch {
      // A later range can fail CORS even when the probe succeeded.
    }
  }
  return assembleIpa(cdnUrl, await probeProxyCdn(cdnUrl), onProgress)
}

async function assembleIpa(cdnUrl, { mode, total, firstChunk }, onProgress) {
  const out = firstChunk.byteLength === total ? firstChunk : new Uint8Array(total)
  if (out !== firstChunk) out.set(firstChunk)
  let received = firstChunk.byteLength
  onProgress?.({ received, total, fraction: received / total, mode })

  while (received < total) {
    const end = Math.min(received + CDN_CHUNK_SIZE - 1, total - 1)
    const chunk = await fetchRange(cdnUrl, mode, received, end, total)
    out.set(chunk, received)
    received += chunk.byteLength
    onProgress?.({ received, total, fraction: received / total, mode })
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
  appPrice,
  onStage,
  onAuthRequired,
  savedAuth,
  accountRegion = savedAuth?.region,
  onAuthUpdated,
  login,
}) {
  const stage = (s, p, m) => onStage && onStage({ stage: s, progress: p, message: m })

  await wakeLock.acquire()
  try {

  const store = new Store()
  let authInfo = savedAuth?.dsPersonId && savedAuth?.passwordToken ? savedAuth : null
  let password = applePassword
  let challengeUsed = false
  let recovered = false
  const signal = login?.signal

  async function authenticate(reason, challenge = false) {
    if (challenge && challengeUsed) {
      throw new PipelineError('authorize', 'Apple 再次要求验证码，本次下载已停止，请重新发起下载')
    }
    let state = { ...initialLoginState(), email }
    if (!password) {
      stage('apple-auth', 0, '请输入 Apple ID 密码以继续…')
      password = await onAuthRequired?.({ email, reason, step: LOGIN_STEPS.credentials })
      signal?.throwIfAborted()
      if (!password) throw cancelledAuth()
    }
    const options = { store, password, signal, onRetry: login?.onRetry }
    if (challenge) {
      state = codeStep(state)
    } else {
      stage('apple-auth', 0, 'Apple ID 登录中…')
      state = await submitLogin(state, options)
    }
    const needsCode = state.step === LOGIN_STEPS.code
    if (needsCode) {
      if (challengeUsed || !onAuthRequired) {
        throw new PipelineError('authorize', '本次下载无法继续验证，请重新发起下载')
      }
      challengeUsed = true
      while (state.step === LOGIN_STEPS.code) {
        stage('apple-auth', 0, '需要验证码，等待输入…')
        const code = await onAuthRequired({ email, reason, step: state.step, attempts: state.codeAttempts, error: state.error })
        signal?.throwIfAborted()
        if (!code) throw cancelledAuth()
        if (!isCompleteCode(code)) throw new PipelineError('authorize', '需要 6 位验证码才能继续下载')
        stage('apple-auth', 0, '正在验证验证码…')
        state = await submitLogin(state, { ...options, code })
      }
    }
    signal?.throwIfAborted()
    if (state.step !== LOGIN_STEPS.done) {
      const stepLabel = needsCode ? 'Apple 验证码步骤' : 'Apple 密码步骤'
      throw new PipelineError('authorize', `${stepLabel}：${state.error}`)
    }
    const { dsPersonId, passwordToken, region } = state.auth
    if (accountRegion && region && accountRegion !== region) {
      throw new PipelineError('authorize', 'Apple 账号地区与所选地区不一致，请检查账号地区')
    }
    authInfo = { dsPersonId, passwordToken, region: accountRegion || region }
    await onAuthUpdated?.({ ...authInfo })
    signal?.throwIfAborted()
  }

  function cancelledAuth() {
    const error = new PipelineError('authorize', '已取消 Apple 验证，本次下载已停止')
    error.cancelled = true
    return error
  }

  async function requestApple(request, { purchase = false } = {}) {
    const stageName = purchase ? 'purchase' : 'download-url'
    async function send() {
      signal?.throwIfAborted()
      try {
        const result = await request()
        signal?.throwIfAborted()
        return result
      } catch (error) {
        signal?.throwIfAborted()
        if (!purchase) throw error
        throw new PipelineError(stageName, `Apple 未确认获取结果，请先在 App Store 核对购买记录再重试（${error.message}）`, { cause: error })
      }
    }
    let result = await runStage(stageName, send)
    if (!purchase && isAuthorizationFailure(result) && !recovered
      && classifyAppleLoginState(result) !== LOGIN_STATES.mfaRequired) {
      recovered = true
      await runStage('authorize', () => authenticate('recover'))
      result = await runStage(stageName, send)
    }
    if (classifyAppleLoginState(result) === LOGIN_STATES.mfaRequired) {
      await runStage('authorize', () => authenticate(purchase ? 'purchase' : 'download', true))
      result = await runStage(stageName, send)
    }
    if (isAuthorizationFailure(result)) throw sessionExpired(stageName, result, 'Apple 登录状态已失效，请重新登录')
    if (classifyAppleLoginState(result) === LOGIN_STATES.mfaRequired) {
      throw new PipelineError(stageName, 'Apple 再次要求验证码，本次下载已停止，请重新发起下载')
    }
    return result
  }

  if (!authInfo) await runStage('authorize', () => authenticate('login'))

  const download = () => store.downloadProduct(appIdentifier, appVerId, authInfo, { signal })
  stage('apple-download', 0.05, '获取下载信息…')
  let dl = await requestApple(download)
  if (dl._state !== 'success' && classifyPurchaseStatus(dl).state === 'not-purchased') {
    if (Number(appPrice) > 0) {
      throw new PipelineError('purchase', '此应用需要付费，请先在当前账号地区的 App Store 确认价格并购买', { appleResult: dl })
    }
    stage('apple-license', 0.05, '该账号还没有此应用，正在获取许可…')
    const license = await requestApple(
      () => store.ensureLicense(appIdentifier, appVerId, authInfo, { signal }),
      { purchase: true },
    )
    if (license._state !== 'success') throw purchaseFailure(license)
    stage('apple-license', 0.08, '许可已获取，重新获取下载信息…')
    dl = await requestApple(download)
  }
  if (dl._state !== 'success') throw licenseFailure('download-url', dl)
  const songList0 = dl.songList?.[0]
  if (!songList0) throw new PipelineError('download-url', 'Apple 返回的下载信息为空')
  const cdnUrl = songList0.URL || songList0.url
  if (!cdnUrl) throw new PipelineError('download-url', '下载信息缺少 URL')
  if (!/^https?:\/\//i.test(cdnUrl)) throw new PipelineError('download-url', 'Apple 返回的 CDN 地址协议无效')
  // An HTTP Apple CDN link is blocked as mixed content on the HTTPS panel.
  const secureCdnUrl = cdnUrl.replace(/^http:/i, 'https:')

  stage('cdn-fetch', 0.15, '探测 Apple CDN 下载方式…')
  let downloadMode = 'proxy'
  const ipaBytes = await runStage('cdn-fetch', () =>
    fetchIpaToBytes(secureCdnUrl, ({ fraction, received, total, mode }) => {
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
