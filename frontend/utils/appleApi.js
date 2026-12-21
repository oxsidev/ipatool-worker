import { classifyAppleLoginState, failureCode, failureText, LOGIN_STATES } from './appleLoginState.js'
// High-level client for Apple's iTunes private API.
// Routes through the Worker's /apple/proxy endpoint (allow-listed Apple
// hosts only). The Worker is fully trusted in this single-user private
// deployment.
//
// Reference: server/src/apple_auth.rs (the Rust impl this is a 1:1 port of)

import { buildPlist, parsePlist } from './plist.js'

import { reliableRequest, RequestError, responseError } from './requestReliability.js'
import { appleRetryFeedback } from './requestFeedback.js'
import { headerValue, identifyStoreRegion, regionFromHeaders, STOREFRONT_TO_REGION } from './regionIdentity.js'

async function appleRequest(operation, replaySafe, signal) {
  const feedback = appleRetryFeedback()
  try {
    return await reliableRequest(operation, {
      replaySafe,
      signal,
      attemptTimeout: replaySafe ? undefined : 75_000,
      onRetry: feedback.onRetry,
    })
  } finally {
    feedback.clear()
  }
}

const USER_AGENT = 'Configurator/2.17 (Macintosh; OS X 15.2; 24C5089c) AppleWebKit/0620.1.16.11.6'

// Store pod directive Apple sends back on auth/store replies. `p25` is the
// fallback the Rust implementation uses when it has not seen one yet.
const DEFAULT_STORE_POD = '25'

// The native auth host only answers `…/native/fast/`. The bare path redirects
// with an empty Location, and `…/native` has to be extended, so both are
// normalised here instead of being followed.
const NATIVE_AUTH_HOST = 'auth.itunes.apple.com'

function isBuyHost(host) {
  if (host === 'buy.itunes.apple.com') return true
  const match = /^p(\d+)-buy\.itunes\.apple\.com$/.exec(host || '')
  return Boolean(match)
}

export function normalizeAuthUrl(raw) {
  let url
  try {
    url = new URL(raw)
  } catch {
    return raw
  }
  if (isBuyHost(url.hostname) && url.pathname.replace(/\/+$/, '') === '/WebObjects/MZFinance.woa/wa/authenticate') {
    url.pathname = '/WebObjects/MZFinance.woa/wa/authenticate/'
    return url.toString()
  }
  if (url.hostname !== NATIVE_AUTH_HOST) return raw
  const path = url.pathname.replace(/\/+$/, '')
  if (path === '/auth/v1/native' || path === '/auth/v1/native/fast') {
    url.pathname = '/auth/v1/native/fast/'
  }
  return url.toString()
}

/** Only ever send credentials back to Apple's own HTTPS auth hosts. */
function approvedAuthEndpoint(value) {
  let url
  try {
    url = new URL(value)
  } catch {
    return null
  }
  if (url.protocol !== 'https:') return null
  if (url.username || url.password || url.port) return null
  if (url.hostname !== NATIVE_AUTH_HOST && !isBuyHost(url.hostname)) return null
  return url.toString()
}

function podFromHeaders(headers) {
  // The Worker rebuilds response headers through Headers.forEach(), so names
  // arrive lower-cased in practice, but do not depend on that.
  const headerPod = headerValue(headers, 'pod')
  if (headerPod && validPod(headerPod)) return String(headerPod).trim()
  return null
}

function validPod(value) {
  return Boolean(value) && /^\d{1,10}$/.test(String(value).trim())
}

function bytesToBase64(bytes) {
  let s = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.byteLength; i += chunk) {
    s += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + chunk)))
  }
  return btoa(s)
}

function base64ToBytes(b64) {
  const bin = atob(b64)
  const arr = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i)
  return arr
}

// The Worker signs the exact body it forwards, so `sapSignature` is a request
// to sign — never a signature computed here.
async function proxyFetch({ url, method = 'GET', headers = {}, bodyBytes, sapSignature = false, signal: externalSignal, replaySafe }) {
  return appleRequest(async (signal) => {
    const resp = await fetch('/apple/proxy', {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url,
        method,
        headers,
        body: bodyBytes ? bytesToBase64(bodyBytes) : undefined,
        sapSignature: sapSignature || undefined,
      }),
      signal,
    }).catch((error) => {
      if (error instanceof TypeError) error.network = true
      throw error
    })
    if (!resp.ok) {
      const detail = await resp.json().catch(() => null)
      if (detail?.error === 'sap unavailable') {
        const err = new RequestError('upstream', 502)
        err.message = 'Apple 登录签名失败：' + sapHint(detail)
        err.sap = { cause: detail.cause }
        err.proxy = true
        throw err
      }
      const err = responseError(resp, detail?.code)
      err.proxy = true
      err.retryAfter ??= resp.headers.get('Retry-After')
      throw err
    }
    const json = await resp.json().catch(() => null)
    if (!Number.isInteger(json?.status) || json.status < 100 || json.status > 599) {
      throw new RequestError('parse', resp.status)
    }
    const result = {
      status: json.status,
      headers: json.headers || {},
      finalUrl: json.finalUrl,
    }
    // The Worker returns signed login redirects for the client to handle.
    // A 429 is surfaced as an
    // error so the caller's retry policy sees the rate limit instead of having
    // to inspect every plist.
    if (result.status === 429) throw upstreamError(result)
    return {
      ...result,
      body: decodeProxyBody(json.body, result.status),
    }
  }, replaySafe ?? (method === 'GET' || method === 'HEAD'), externalSignal).catch((error) => {
    // The retry loop wraps anything that is not a RequestError into a generic
    // `unknown`; a failed proxy request keeps its own classification so the
    // caller can still tell rate limiting from a network drop.
    if (error instanceof RequestError && (error.code === 'network' || error.code === 'timeout')) {
      error.network = true
    }
    throw error
  })
}

function decodeProxyBody(body, status) {
  try {
    return body ? base64ToBytes(body) : new Uint8Array()
  } catch {
    // Preserve the upstream status so routing failures can still be handled.
    if (status >= 400) return new Uint8Array()
    throw new RequestError('parse', status)
  }
}

function upstreamError({ status, headers }) {
  if (status === 429) return new RequestError('rate_limit', status, headers?.['retry-after'])
  const code = status === 401 || status === 403 ? 'auth' : status >= 500 ? 'upstream' : 'unknown'
  return new RequestError(code, status)
}

function utf8(bytes) {
  return new TextDecoder('utf-8').decode(bytes)
}

// Human-readable reason for an SAP signing failure, without leaking Worker
// internals to the user. `step` names the handshake phase that broke and
// `cause` the classifier the Worker attached (`http-403`, `timeout`, ...);
// both are shown so the next report says which phase and which cause.
export function sapHint(detail) {
  const step = ['certificate', 'setup', 'handshake', 'request', 'sign'].includes(detail?.step) ? detail.step : 'sign'
  const cause = /^(timeout|network|unexpected|oversized|unparsable-response|http-\d{3})$/.test(detail?.cause) ? detail.cause : ''
  const where =
    step === 'certificate'
      ? '获取签名证书失败'
      : step === 'setup' || step === 'handshake'
        ? '签名握手失败'
        : step === 'request'
          ? '签名服务地址被拒绝'
          : '生成登录签名失败'
  let reason = ''
  if (/^http-\d+$/.test(cause)) reason = `，Apple 返回 HTTP ${cause.slice(5)}`
  else if (cause === 'timeout') reason = '，请求超时'
  else if (cause === 'network') reason = '，无法连接 Apple 签名服务'
  else if (cause === 'unparsable-response') reason = '，Apple 响应无法解析'
  return `${where}（${step}${cause ? `/${cause}` : ''}）${reason}`
}

function generateGuid() {
  // 12 hex chars, matches /sys/class/net MAC pattern from the server impl.
  const buf = new Uint8Array(6)
  crypto.getRandomValues(buf)
  return Array.from(buf, (b) => b.toString(16).padStart(2, '0').toUpperCase()).join('')
}

function ensureGuidQuery(endpoint, guid) {
  const url = new URL(endpoint)
  url.hash = ''
  url.searchParams.set('guid', guid)
  return url.toString()
}

/**
 * `X-Apple-Store-Front` for a region: the numeric storefront plus its language
 * and ring ids (e.g. `143465-19,29`). Apple answers an app the account does not
 * own in *that* storefront with "not available", so the account's own region
 * has to travel with every store call.
 */
const STOREFRONT_HEADERS = {
  CN: '143465-19,29',
  US: '143441-1,29',
  JP: '143462-9,29',
  GB: '143444-2,29',
  UK: '143444-2,29',
  DE: '143443-2,29',
  FR: '143442-3,29',
  CA: '143455-6,29',
  AU: '143460-14,29',
  HK: '143463-20,29',
  TW: '143470-20,29',
  KR: '143466-19,29',
  SG: '143464-2,29',
}

export function storefrontHeader(region) {
  const clean = String(region || '').trim().toUpperCase()
  if (!clean) return null
  if (STOREFRONT_HEADERS[clean]) return STOREFRONT_HEADERS[clean]
  const code = /^\d{5,6}$/.test(clean)
    ? clean
    : Object.keys(STOREFRONT_TO_REGION).find((key) => STOREFRONT_TO_REGION[key] === clean)
  return code ? `${code}-1,29` : null
}

/**
 * Apple's sign-in answer, classified for the caller.
 *
 * `-5000` is Apple's "Check the account information you entered and try
 * again" — a wrong Apple ID or password, not a verification-code prompt. It is
 * returned both when the credentials are wrong and on the first attempt of a
 * correct sign-in, which is why the first attempt is retried once. A real
 * two-factor prompt comes back as `-1006` / `-1007` (or carries
 * `verificationRequired`), and only that is reported as `mfa`.
 */
function withLoginState(result, hasMfa = false) {
  const appleCustomerMessage = result.customerMessage || result.dialog?.customerMessage
    || result.dialog?.explanation || result.dialog?.message || ''
  const loginState = classifyAppleLoginState(result, { hasMfa })
  return { ...result, appleCustomerMessage, loginState, needsMfa: loginState === LOGIN_STATES.mfaRequired }
}

/**
 * Give Apple's download answer a structured `failureType` even when the code is
 * hidden in `metrics.messageCode` or only spelled out in the customer text.
 *
 * Apple answers an app this account never obtained with an empty songList and
 * often no failureType at all, so "no items" alone cannot be shown as a network
 * error: it has to become a licence/ownership message the user can act on.
 * Codes mirror the Rust implementation: `2042` = sign-in required,
 * `9610` = licence not found for this account.
 */
const SIGN_IN_TEXT =
  /^(sign in to the itunes store|sign-in required)$|登录到 iTunes Store/i
const REDOWNLOAD_UNAVAILABLE_TEXT =
  /redownload unavailable with this apple|not available for this apple account|bought by a different user|license not found|重新下载不可用|未找到许可|无法使用此.+重新下载|无法重新下载/i

function collapseWhitespace(value) {
  return String(value || '').split(/\s+/).filter(Boolean).join(' ')
}

export function normalizeDownloadFailure(result) {
  if (Array.isArray(result?.songList) && result.songList.length > 0) return result
  if (!result || typeof result !== 'object') return result

  let failure = collapseWhitespace(result.failureType).trim()
  if (!failure) {
    const code = collapseWhitespace(result.metrics?.messageCode).trim()
    if (code) {
      failure = code
      result.failureType = code
    }
  }
  if (failure === '2034' || failure === '2042') return result

  const customerMessage = collapseWhitespace(result.customerMessage)
  const dialog = result.dialog || {}
  const dialogMessage = collapseWhitespace(dialog.message)
  const dialogExplanation = collapseWhitespace(dialog.explanation)

  if (SIGN_IN_TEXT.test(customerMessage) || SIGN_IN_TEXT.test(dialogMessage)) {
    result.failureType = '2042'
    return result
  }
  if ([customerMessage, dialogMessage, dialogExplanation].some((text) =>
    !/storefront|region|sign[ -]in|地区|登录/i.test(text) && REDOWNLOAD_UNAVAILABLE_TEXT.test(text))) {
    result.failureType = '9610'
    if (!customerMessage && dialogMessage) result.customerMessage = dialogMessage
  }
  return result
}

/** What the user should do about a failed download answer. */
export function downloadFailureMessage(result) {
  const failureType = String(result?.failureType ?? '')
  if (failureType === '9610') return '该 Apple ID 没有此应用的许可，请先在该账号的 App Store 获取一次'
  if (failureType === '2034') return '登录状态已失效，请到设置里重新登录该账号'
  if (failureType === '2042') return 'Apple 要求重新登录，请到设置里重新登录该账号'
  if (/不再可用|no longer available/i.test(String(result?.customerMessage || ''))) {
    return '此应用在当前的 App Store 地区已下架'
  }
  const message = collapseWhitespace(result?.customerMessage)
  if (message && !/^[-\d]+$/.test(message)) return message
  if (failureType) return 'Apple 没有返回下载地址，请稍后重试'
  return 'Apple 未返回可用的下载列表（songList）'
}

export class Store {
  constructor() {
    this.guid = generateGuid()
    this.pod = DEFAULT_STORE_POD
  }

  /**
   * Follow the store pod Apple directs us to. Sending buyProduct /
   * volumeStoreDownloadProduct to a pod that has since moved answers with an
   * account error instead of the product, so every reply is inspected.
   */
  _observePod(headers, url) {
    const fromHeader = podFromHeaders(headers)
    if (fromHeader) {
      this.pod = fromHeader
      return
    }
    try {
      const match = /^p(\d+)-buy\.itunes\.apple\.com$/.exec(new URL(url).hostname)
      if (match && validPod(match[1])) this.pod = match[1]
    } catch {
      // A non-buy host simply carries no pod information.
    }
  }

  _storeEndpoint(action) {
    return `https://p${this.pod}-buy.itunes.apple.com/WebObjects/MZFinance.woa/wa/${action}?guid=${this.guid}`
  }

  _storeHeaders(authInfo) {
    const headers = {
      'User-Agent': USER_AGENT,
      'Content-Type': 'application/x-apple-plist',
      Accept: 'application/x-apple-plist, text/xml, application/xml, */*',
    }
    if (authInfo?.dsPersonId) {
      headers['X-Dsid'] = authInfo.dsPersonId
      headers['iCloud-DSID'] = authInfo.dsPersonId
    }
    if (authInfo?.passwordToken) headers['X-Token'] = authInfo.passwordToken
    const storefront = storefrontHeader(authInfo?.region)
    if (storefront) headers['X-Apple-Store-Front'] = storefront
    return headers
  }

  async _resolveAuthEndpoint(signal) {
    const url = `https://init.itunes.apple.com/bag.xml?guid=${this.guid}`
    const r = await proxyFetch({
      url,
      method: 'GET',
      headers: { 'User-Agent': USER_AGENT, Accept: 'application/xml' },
      signal,
    })
    if (r.status !== 200) return { reason: `bag 返回 HTTP ${r.status}` }
    this._observePod(r.headers, r.finalUrl || url)
    let parsed
    try {
      parsed = parsePlist(utf8(r.body))
    } catch {
      return { reason: 'bag（HTTP 200）无法解析 plist' }
    }

    const candidates = [parsed?.authenticateAccount, parsed?.urlBag?.authenticateAccount]
    for (const candidate of candidates) {
      if (typeof candidate !== 'string' || !candidate.trim()) continue
      // Resolve path-only bag values on the Apple service that owns the path.
      let resolved
      try {
        resolved = new URL(candidate.trim(), `https://${NATIVE_AUTH_HOST}/`)
        if (resolved.host === NATIVE_AUTH_HOST
          && !/^(?:[a-z][a-z0-9+.-]*:|[\\/]{2})/i.test(candidate.trim())
          && resolved.pathname.startsWith('/WebObjects/MZFinance.woa/')) {
          resolved.hostname = 'buy.itunes.apple.com'
        }
      } catch {
        continue
      }
      const endpoint = approvedAuthEndpoint(normalizeAuthUrl(resolved.href))
      if (endpoint) return { endpoint }
    }
    const reason = candidates.some((value) => value != null && value !== '')
      ? 'authenticateAccount 地址无效或未获准'
      : '缺少 authenticateAccount 和 urlBag.authenticateAccount'
    return { reason: `bag（HTTP 200）${reason}` }
  }

  async authenticate(email, password, mfa, { signal } = {}) {
    signal?.throwIfAborted()
    const cleanMfa = String(mfa || '').replace(/\s+/g, '')
    const challenge = cleanMfa && this.authChallenge?.email === email ? this.authChallenge : null
    this.authChallenge = null
    let discovery
    const annotate = (error, targetHost, fallback) => Object.assign(error, {
      targetHost,
      fallback,
    })
    try {
      discovery = challenge || await this._resolveAuthEndpoint(signal)
    } catch (e) {
      signal?.throwIfAborted()
      if (e instanceof RequestError && (e.proxy || ['rate_limit', 'timeout'].includes(e.code))) {
        throw annotate(e, 'bag 服务')
      }
      discovery = { reason: e.status ? `bag 请求失败（HTTP ${e.status}）` : e.code === 'network' ? 'bag 网络连接失败' : 'bag 请求失败' }
    }
    const nativeFallback = ensureGuidQuery('https://auth.itunes.apple.com/auth/v1/native/fast/', this.guid)
    let url = discovery.endpoint ? ensureGuidQuery(discovery.endpoint, this.guid) : nativeFallback
    let fallbackReason = discovery.reason
    const visited = new Set([url])
    let redirects = 0
    const phase = cleanMfa ? '验证码验证' : '密码验证'
    const hostCategory = () => isBuyHost(new URL(url).hostname) ? '商店登录主机' : '原生登录主机'
    const loginFailure = (failureType, status, reason) => ({
      _state: 'failure',
      failureType,
      httpStatus: status,
      targetHost: hostCategory(),
      fallback: fallbackReason,
      customerMessage: `${fallbackReason ? fallbackReason + '，已尝试原生登录。' : ''}Apple ${phase}${reason}（HTTP ${status}），目标：${hostCategory()}`,
    })
    const loginHttpError = (response) => {
      const error = upstreamError(response)
      annotate(error, hostCategory(), fallbackReason)
      error.loginDiagnostic = loginFailure('RequestError', response.status, '请求失败').customerMessage
      error.message = error.loginDiagnostic
      return error
    }
    let inferredRegion = challenge?.region || null
    let lastResult = null
    let lastStatus
    // `attempt` tells Apple which sign-in step this is: 4 = Apple ID +
    // password, 2 = the verification code for the session the password step
    // opened. Sending anything else makes Apple answer with a challenge we
    // cannot resolve.
    const step = cleanMfa ? '2' : '4'

    for (let round = 1; round <= 2; round++) {
      signal?.throwIfAborted()
      const bodyXml = buildPlist({
        appleId: email,
        attempt: step,
        guid: this.guid,
        password: `${password}${cleanMfa}`,
        rmp: '0',
        why: 'signIn',
      })

      let r
      try {
        r = await proxyFetch({
          url,
          method: 'POST',
          headers: {
            'User-Agent': USER_AGENT,
            'Content-Type': 'application/x-apple-plist',
          },
          bodyBytes: new TextEncoder().encode(bodyXml),
          signal,
          // Apple rejects unsigned sign-in requests (403 since 2026-08); the
          // signature is produced in the Worker over these exact bytes. It is a
          // separate step from the request so a signing failure is reported as
          // such instead of looking like bad credentials.
          sapSignature: true,
        })
      } catch (e) {
        if (signal?.aborted) throw e
        if (!e.sap) {
          annotate(e, hostCategory(), fallbackReason)
          if (e instanceof RequestError && e.status && e.code !== 'timeout') {
            e.loginDiagnostic = loginFailure('RequestError', e.status, '请求失败').customerMessage
              + (e.proxy ? '（站点代理）' : '')
            e.message = e.loginDiagnostic
          }
          throw e
        }
        return { _state: 'failure', failureType: 'SapSigningError', httpStatus: e.status, sap: e.sap, loginDiagnostic: e.message, targetHost: hostCategory(), fallback: fallbackReason }
      }

      this._observePod(r.headers, r.finalUrl || url)
      const region = regionFromHeaders(r.headers)
      if (region) inferredRegion = region

      if (r.status === 404 && discovery.endpoint && !cleanMfa && !visited.has(nativeFallback)) {
        fallbackReason = `bag 登录端点返回 HTTP 404（${hostCategory()}）`
        url = nativeFallback
        visited.add(url)
        round -= 1
        continue
      }
      if (r.status === 404) throw loginHttpError(r)

      if (r.status >= 300 && r.status < 400) {
        const location = headerValue(r.headers, 'location')?.trim()
        if (![301, 302, 303, 307, 308].includes(r.status)) {
          return loginFailure('RedirectError', r.status, '收到不支持的重定向状态')
        }
        if (!location) {
          if (r.status === 301 && !cleanMfa && isBuyHost(new URL(url).hostname) && !visited.has(nativeFallback)) {
            fallbackReason = '旧版登录端点返回 HTTP 301，缺少 Location'
            url = nativeFallback
            visited.add(url)
            round -= 1
            continue
          }
          return loginFailure('RedirectError', r.status, '重定向缺少 Location')
        }
        let next
        try {
          next = new URL(location, r.finalUrl || url)
        } catch {
          return loginFailure('RedirectError', r.status, '重定向 Location 格式无效')
        }
        const target = approvedAuthEndpoint(normalizeAuthUrl(next.href))
        if (!target) return loginFailure('RedirectError', r.status, '重定向 Location 不在允许的 Apple HTTPS 登录地址内')
        const nextUrl = ensureGuidQuery(target, this.guid)
        if (visited.has(nextUrl)) return loginFailure('RedirectError', r.status, '重定向出现循环')
        if (redirects >= 4) return loginFailure('RedirectError', r.status, '重定向超过 4 跳')
        redirects += 1
        visited.add(nextUrl)
        this._observePod({}, nextUrl)
        url = nextUrl
        round -= 1
        continue
      }

      if (!r.body.length && r.status < 400) return loginFailure('EmptyResponse', r.status, '响应为空')
      let result
      try {
        result = parsePlist(utf8(r.body), { missing: null })
      } catch {
        if (r.status >= 400) throw loginHttpError(r)
        return loginFailure('ParseError', r.status, '响应无法解析 plist')
      }
      if (r.status >= 400 && !failureText(result) && classifyAppleLoginState(result) === LOGIN_STATES.unknown) throw loginHttpError(r)
      if (!result || typeof result !== 'object' || Array.isArray(result)) {
        return loginFailure('ParseError', r.status, '响应无法解析 plist')
      }
      if (r.status >= 400 && result.dsPersonId && result.passwordToken) throw loginHttpError(r)
      lastResult = result
      lastStatus = r.status

      // Apple sometimes answers the first sign-in with -5000 even for a
      // correct password; replaying once is the documented workaround. A
      // verification-code reply is not retried — that needs the user's code.
      if (round === 1 && r.status < 400 && failureCode(result) === '-5000' && !cleanMfa
        && classifyAppleLoginState(result) === LOGIN_STATES.credentialsError) continue
      break
    }

    const out = { ...(lastResult || {}) }
    const success = Boolean(lastResult?.dsPersonId && lastResult?.passwordToken)
    if (success) {
      delete out.customerMessage
      out._state = 'success'
      out.loginState = LOGIN_STATES.authenticated
      const ai = lastResult.accountInfo || {}
      const addr = ai.address || {}
      const display = [addr.firstName, addr.lastName].filter(Boolean).join(' ').trim()
      if (display) out.displayName = display
      if (ai.appleId) out.email = ai.appleId
      const identified = identifyStoreRegion({
        accountInfo: ai,
        address: addr,
        headerRegion: inferredRegion,
      })
      if (identified.region) out.region = identified.region
      return out
    }

    const missing = ['dsPersonId', 'passwordToken'].filter((field) => !out[field])
    const failure = withLoginState(out, Boolean(cleanMfa))
    if ([LOGIN_STATES.mfaRequired, LOGIN_STATES.codeRejected].includes(failure.loginState)) {
      this.authChallenge = { email, endpoint: url, region: inferredRegion }
    }
    const messages = {
      [LOGIN_STATES.mfaRequired]: 'Apple 账号需要二次验证码',
      [LOGIN_STATES.credentialsError]: 'Apple ID 或密码不正确，请重新输入',
      [LOGIN_STATES.locked]: 'Apple 账号已锁定或停用，请先到 Apple 官网恢复账号',
    }
    return {
      ...failure,
      httpStatus: lastStatus,
      targetHost: hostCategory(),
      fallback: fallbackReason,
      _state: 'failure',
      customerMessage: messages[failure.loginState] || failure.appleCustomerMessage
        || loginFailure('MissingCredentials', lastStatus, `响应缺少 ${missing.join('、')}`).customerMessage,
      ...(!failureCode(failure) && !failure.appleCustomerMessage && failure.loginState === LOGIN_STATES.unknown
        ? { failureType: 'MissingCredentials' } : {}),
    }
  }

  async ensureLicense(appIdentifier, appVerId, authInfo, { signal } = {}) {
    const url = this._storeEndpoint('buyProduct')
    const fields = {
      appExtVrsId: String(appVerId || '0'),
      hasAskedToFulfillPreorder: 'true',
      buyWithoutAuthorization: 'true',
      hasDoneAgeCheck: 'true',
      guid: this.guid,
      needDiv: '0',
      origPage: `Software-${appIdentifier}`,
      origPageLocation: 'Buy',
      price: '0',
      pricingParameters: 'STDQ',
      productType: 'C',
      salableAdamId: String(appIdentifier),
    }
    if (appVerId) fields.externalVersionId = String(appVerId)
    const bodyXml = buildPlist(fields)
    const r = await proxyFetch({
      url,
      method: 'POST',
      headers: this._storeHeaders(authInfo),
      signal,
      bodyBytes: new TextEncoder().encode(bodyXml),
    })
    this._observePod(r.headers, r.finalUrl || url)
    const result = withLoginState(parseAppleResult(r))
    const hasDialog = result.dialog && typeof result.dialog === 'object'
      && Object.keys(result.dialog).length > 0
    const nonzeroStatus = result.status != null && String(result.status) !== '0'
    const blocked = failureCode(result) || result.needsMfa || hasDialog || failureText(result) || nonzeroStatus || r.status >= 400
    result.httpStatus = r.status
    if (nonzeroStatus && !result.customerMessage) result.customerMessage = `Apple 未确认获取许可（业务状态 ${result.status}）`
    result._state = blocked ? 'failure' : 'success'
    return result
  }

  async downloadProduct(appIdentifier, appVerId, authInfo, { signal } = {}) {
    const rawId = String(appIdentifier)
    if (!/^[0-9]+$/.test(rawId)) throw new TypeError('Apple app ID must be a positive integer')
    const appId = BigInt(rawId)
    if (appId <= 0n || appId > 9223372036854775807n) {
      throw new TypeError('Apple app ID must be a positive integer')
    }
    const url = this._storeEndpoint('volumeStoreDownloadProduct')
    const fields = {
      creditDisplay: '',
      guid: this.guid,
      salableAdamId: appId,
      // "0" means "no device
      // serial", which is what a Mac/Configurator client sends.
      serialNumber: '0',
    }
    if (appVerId) fields.externalVersionId = String(appVerId)
    const bodyXml = buildPlist(fields)
    const r = await proxyFetch({
      url,
      method: 'POST',
      headers: this._storeHeaders(authInfo),
      signal,
      bodyBytes: new TextEncoder().encode(bodyXml),
    })
    this._observePod(r.headers, r.finalUrl || url)
    const result = withLoginState(parseAppleResult(r))
    if (!result.needsMfa && result.loginState === LOGIN_STATES.unknown) normalizeDownloadFailure(result)
    result.httpStatus = r.status
    const failureType = failureCode(result) || r.status >= 400
    const songList = Array.isArray(result?.songList) ? result.songList : []
    result._state = failureType || result.needsMfa || songList.length === 0 ? 'failure' : 'success'
    if (result._state === 'failure' && !result.needsMfa) result.customerMessage = downloadFailureMessage(result)
    return result
  }
}

function parseAppleResult(response) {
  let result
  try {
    result = parsePlist(utf8(response.body), { missing: null })
  } catch {
    // The parser error can contain Apple response data.
  }
  if (response.status >= 400 && !failureText(result) && classifyAppleLoginState(result) === LOGIN_STATES.unknown) throw upstreamError(response)
  if (result && typeof result === 'object' && !Array.isArray(result)) return result
  throw new RequestError('unknown', response.status)
}

// iTunes Search API - public, doesn't need auth, returns JSON. CORS-friendly.
export async function searchApps(term, country = 'US', limit = 25) {
  const url = `https://itunes.apple.com/search?media=software&country=${encodeURIComponent(country)}&limit=${limit}&term=${encodeURIComponent(term)}`
  return fetchCatalog(url)
}

export function lookupApp(id, country) {
  return fetchCatalog(`https://itunes.apple.com/lookup?id=${encodeURIComponent(id)}&country=${encodeURIComponent(country)}`)
}

function fetchCatalog(url) {
  return appleRequest(async (signal) => {
    const resp = await fetch(url, { mode: 'cors', signal })
    if (!resp.ok) throw responseError(resp)
    const json = await resp.json()
    if (!Array.isArray(json?.results)) throw new Error('Apple 返回的应用目录无法解析')
    return json.results
  }, true)
}
