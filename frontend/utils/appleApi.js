// High-level client for Apple's iTunes private API.
// Routes through the Worker's /apple/proxy endpoint (allow-listed Apple
// hosts only). The Worker is fully trusted in this single-user private
// deployment.
//
// Reference: server/src/apple_auth.rs (the Rust impl this is a 1:1 port of)

import { buildPlist, parsePlist } from './plist.js'

import { reliableRequest, RequestError, responseError } from './requestReliability.js'
import { appleRetryFeedback } from './requestFeedback.js'

async function appleRequest(operation, replaySafe) {
  const feedback = appleRetryFeedback()
  try {
    return await reliableRequest(operation, {
      replaySafe,
      attemptTimeout: replaySafe ? undefined : 75_000,
      onRetry: feedback.onRetry,
    })
  } finally {
    feedback.clear()
  }
}

const USER_AGENT = 'Configurator/2.17 (Macintosh; OS X 15.2; 24C5089c) AppleWebKit/0620.1.16.11.6'

const STOREFRONT_REGIONS = {
  '143441': 'US',
  '143465': 'CN',
  '143462': 'JP',
  '143444': 'GB',
  '143443': 'DE',
  '143442': 'FR',
  '143455': 'CA',
  '143460': 'AU',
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
async function proxyFetch({ url, method = 'GET', headers = {}, bodyBytes, sapSignature = false, signal: externalSignal }) {
  const replaySafe = method === 'GET' || method === 'HEAD'
  try {
    return await appleRequest(async (signal) => {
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
        signal: externalSignal ? AbortSignal.any([signal, externalSignal]) : signal,
      }).catch((error) => {
        if (error instanceof TypeError) error.network = true
        throw error
      })
      if (!resp.ok) {
        const detail = await resp.json().catch(() => null)
        if (detail?.error === 'sap unavailable') {
          const err = new RequestError('upstream', 502)
          err.message = 'Apple 登录签名失败（' + (detail.step || 'sign') + '）：' + sapHint(detail)
          err.sap = detail
          err.proxy = true
          throw err
        }
        const err = responseError(resp, detail?.code)
        err.proxy = true
        err.retryAfter ??= resp.headers.get('Retry-After')
        throw err
      }
      const json = await resp.json()
      const result = {
        status: json.status,
        headers: json.headers || {},
        finalUrl: json.finalUrl,
      }
      if (replaySafe && result.status === 429) throw upstreamError(result)
      return {
        ...result,
        body: json.body ? base64ToBytes(json.body) : new Uint8Array(),
      }
    }, replaySafe)
  } catch (e) {
    if (e instanceof RequestError && (e.code === 'network' || e.code === 'timeout')) e.network = true
    throw e
  }
}

function upstreamError({ status, headers }) {
  if (status === 429) return new RequestError('rate_limit', status, headers['retry-after'])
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
  const step = detail?.step || ''
  const cause = detail?.cause || ''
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
  return `${where}（${step || 'sign'}${cause ? `/${cause}` : ''}）${reason}`
}

function generateGuid() {
  // 12 hex chars, matches /sys/class/net MAC pattern from the server impl.
  const buf = new Uint8Array(6)
  crypto.getRandomValues(buf)
  return Array.from(buf, (b) => b.toString(16).padStart(2, '0').toUpperCase()).join('')
}

function ensureGuidQuery(endpoint, guid) {
  if (endpoint.includes('guid=')) return endpoint
  return endpoint + (endpoint.includes('?') ? '&' : '?') + 'guid=' + guid
}

function normalizeRegionCandidate(raw) {
  if (!raw) return null
  const trimmed = String(raw).trim()
  if (!trimmed) return null
  const alpha = trimmed.replace(/[^a-zA-Z]/g, '').toUpperCase()
  if (alpha.length >= 2 && alpha.length <= 3) return alpha
  const digits = trimmed.match(/^\d+/)?.[0]
  if (digits && STOREFRONT_REGIONS[digits]) return STOREFRONT_REGIONS[digits]
  return null
}

function extractRegionFromHeaders(headers) {
  const keys = ['x-set-apple-store-front', 'x-apple-store-front', 'x-apple-storefront']
  for (const k of keys) {
    const v = headers[k] || headers[k.toLowerCase()]
    if (v) {
      const r = normalizeRegionCandidate(v)
      if (r) return r
    }
  }
  return null
}

export class Store {
  constructor() {
    this.guid = generateGuid()
  }

  async _resolveAuthEndpoint() {
    const url = `https://init.itunes.apple.com/bag.xml?guid=${this.guid}`
    const r = await proxyFetch({
      url,
      method: 'GET',
      headers: { 'User-Agent': USER_AGENT, Accept: 'application/xml' },
    })
    if (r.status !== 200) throw new Error(`bag returned ${r.status}`)
    const parsed = parsePlist(utf8(r.body))
    const ep = parsed?.urlBag?.authenticateAccount
    if (!ep) throw new Error('bag missing urlBag.authenticateAccount')
    return ep
  }

  async authenticate(email, password, mfa) {
    const fallback = `https://auth.itunes.apple.com/auth/v1/native/fast?guid=${this.guid}`
    let endpoint
    try {
      endpoint = await this._resolveAuthEndpoint()
    } catch (e) {
      signal?.throwIfAborted()
      if (e instanceof RequestError && ['rate_limit', 'timeout'].includes(e.code)) throw e
      if (e.status === 429) throw e
      console.warn('Apple endpoint discovery failed, using fallback')
      endpoint = fallback
    }
    let url = ensureGuidQuery(endpoint, this.guid)
    let inferredRegion = null
    let lastResult = {}
    const cleanMfa = (mfa || '').replace(/\s+/g, '')

    for (let attempt = 1; attempt <= 4; attempt++) {
      const combinedPassword = password + cleanMfa
      const bodyXml = buildPlist({
        appleId: email,
        attempt: String(attempt),
        createSession: 'true',
        guid: this.guid,
        password: combinedPassword,
        rmp: '0',
        why: 'signIn',
      })
      const bodyBytes = new TextEncoder().encode(bodyXml)

      const r = await proxyFetch({
        url,
        method: 'POST',
        headers: {
          'User-Agent': USER_AGENT,
          'Content-Type': 'application/x-apple-plist',
        },
        bodyBytes,
        // Apple rejects unsigned sign-in requests (403 since 2026-08); the
        // signature is produced in the Worker over these exact bytes. It is a
        // separate step from the request so a signing failure is reported as
        // such instead of looking like bad credentials.
        sapSignature: true,
      }).catch((e) => {
        if (!e.sap) throw e
        return { _state: 'failure', failureType: 'SapSigningError', customerMessage: e.message }
      })
      if (r._state === 'failure') return r

      const region = extractRegionFromHeaders(r.headers)
      if (region) inferredRegion = region

      // 302 redirect handling
      if (r.status === 301 || r.status === 302) {
        const loc = r.headers['location'] || r.headers['Location']
        if (loc) {
          let next
          try {
            next = new URL(loc, url).toString()
          } catch {
            next = null
          }
          if (next) {
            url = ensureGuidQuery(next, this.guid)
            continue
          }
        }
        return {
          _state: 'failure',
          failureType: 'RedirectError',
          customerMessage: 'Apple 登录重定向异常，请重新开始登录流程',
        }
      }

      let result
      try {
        result = parsePlist(utf8(r.body))
      } catch {
        if (r.status >= 400) throw upstreamError(r)
        return {
          _state: 'failure',
          failureType: 'ParseError',
          customerMessage: '无法解析 Apple 的响应，请稍后重试',
        }
      }
      if (r.status >= 400 && !result?.failureType && !result?.customerMessage) throw upstreamError(r)
      if (inferredRegion) result.region = inferredRegion

      const failureType = result?.failureType || ''
      // Apple sometimes returns -5000 on first attempt even with correct password;
      // automatically retry once.
      if (attempt === 1 && failureType === '-5000') {
        lastResult = result
        continue
      }
      lastResult = result
      break
    }

    const out = { ...lastResult }
    const success = lastResult.dsPersonId || lastResult.passwordToken
    if (success) {
      delete out.customerMessage
      out._state = 'success'
      const ai = lastResult.accountInfo || {}
      const addr = ai.address || {}
      const display = [addr.firstName, addr.lastName].filter(Boolean).join(' ').trim()
      if (display) out.displayName = display
      if (ai.appleId) out.email = ai.appleId
      const region = normalizeRegionCandidate(addr.countryCode || ai.countryCode || ai.storefront)
      if (region) out.region = region
      else if (inferredRegion) out.region = inferredRegion
    } else {
      const message = lastResult.customerMessage
      out.customerMessage = typeof message === 'string' &&
        ['验证码', 'verification', 'two-factor', 'two step'].some(term => message.includes(term))
        ? 'Apple 账号需要验证码'
        : 'Apple 登录失败，请检查账号和登录状态'
      out._state = 'failure'
    }
    return out
  }

  async ensureLicense(appIdentifier, appVerId, authInfo) {
    const url = `https://p25-buy.itunes.apple.com/WebObjects/MZFinance.woa/wa/buyProduct?guid=${this.guid}`
    const fields = {
      appExtVrsId: appVerId || '0',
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
      salableAdamId: appIdentifier,
    }
    if (appVerId) fields.externalVersionId = appVerId
    const bodyXml = buildPlist(fields)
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
    const r = await proxyFetch({
      url,
      method: 'POST',
      headers,
      bodyBytes: new TextEncoder().encode(bodyXml),
    })
    const result = parseAppleResult(r)
    const failureType = result?.failureType || ''
    result._state = failureType ? 'failure' : 'success'
    return result
  }

  async downloadProduct(appIdentifier, appVerId, authInfo) {
    const url = `https://p25-buy.itunes.apple.com/WebObjects/MZFinance.woa/wa/volumeStoreDownloadProduct?guid=${this.guid}`
    const fields = {
      creditDisplay: '',
      guid: this.guid,
      salableAdamId: appIdentifier,
    }
    if (appVerId) fields.externalVersionId = appVerId
    const bodyXml = buildPlist(fields)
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
    const r = await proxyFetch({
      url,
      method: 'POST',
      headers,
      bodyBytes: new TextEncoder().encode(bodyXml),
    })
    const result = parseAppleResult(r)
    const failureType = result?.failureType || ''
    const songList = Array.isArray(result?.songList) ? result.songList : []
    result._state = failureType || songList.length === 0 ? 'failure' : 'success'
    return result
  }
}

function parseAppleResult(response) {
  let result
  try {
    result = parsePlist(utf8(response.body))
  } catch {
    // The parser error can contain Apple response data.
  }
  if (response.status >= 400 && !result?.failureType) throw upstreamError(response)
  if (result && typeof result === 'object' && !Array.isArray(result) && Object.keys(result).length) return result
  throw new RequestError('unknown')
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
