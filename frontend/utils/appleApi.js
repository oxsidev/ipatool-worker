// High-level client for Apple's iTunes private API.
// Routes through the Worker's /apple/proxy endpoint (allow-listed Apple
// hosts only). The Worker is fully trusted in this single-user private
// deployment.
//
// Reference: server/src/apple_auth.rs (the Rust impl this is a 1:1 port of)

import { retryAppleLogin } from './appleLoginRetry.js'
import { buildPlist, parsePlist } from './plist.js'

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
async function proxyFetch({ url, method = 'GET', headers = {}, bodyBytes, sapSignature = false, signal }) {
  const resp = await fetch('/apple/proxy', {
    method: 'POST',
    credentials: 'include',
    signal,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      url,
      method,
      headers,
      body: bodyBytes ? bytesToBase64(bodyBytes) : undefined,
      sapSignature: sapSignature || undefined,
    }),
  }).catch((error) => {
    if (error instanceof TypeError) error.network = true
    throw error
  })
  if (!resp.ok) {
    const txt = await resp.text().catch(() => '')
    let detail
    try {
      detail = JSON.parse(txt)
    } catch {
      detail = null
    }
    const err = new Error(
      detail?.error === 'sap unavailable'
        ? `Apple 登录签名失败（${detail.step || 'sign'}）：${sapHint(detail)}`
        : `apple proxy ${resp.status}: ${txt}`
    )
    err.proxy = true
    err.status = resp.status
    err.retryAfter = resp.headers.get('Retry-After')
    err.sap = detail?.error === 'sap unavailable' ? detail : undefined
    throw err
  }
  const json = await resp.json()
  return {
    status: json.status,
    headers: json.headers || {},
    body: json.body ? base64ToBytes(json.body) : new Uint8Array(),
    finalUrl: json.finalUrl,
  }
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

  async _resolveAuthEndpoint(signal) {
    const url = `https://init.itunes.apple.com/bag.xml?guid=${this.guid}`
    const r = await proxyFetch({
      url,
      signal,
      method: 'GET',
      headers: { 'User-Agent': USER_AGENT, Accept: 'application/xml' },
    })
    if (r.status !== 200) {
      throw Object.assign(new Error(`bag returned ${r.status}`), {
        status: r.status,
        retryAfter: r.headers['retry-after'],
      })
    }
    const parsed = parsePlist(utf8(r.body))
    const ep = parsed?.urlBag?.authenticateAccount
    if (!ep) throw new Error('bag missing urlBag.authenticateAccount')
    return ep
  }

  authenticate(email, password, mfa, options) {
    return retryAppleLogin(() => this._authenticateOnce(email, password, mfa, options?.signal), options)
  }

  async _authenticateOnce(email, password, mfa, signal) {
    const fallback = `https://auth.itunes.apple.com/auth/v1/native/fast?guid=${this.guid}`
    let endpoint
    try {
      endpoint = await this._resolveAuthEndpoint(signal)
    } catch (e) {
      signal?.throwIfAborted()
      if (e.status === 429) throw e
      console.warn('bag resolve failed, falling back:', e)
      endpoint = fallback
    }
    let url = ensureGuidQuery(endpoint, this.guid)
    let inferredRegion = null
    let lastResult = {}
    const cleanMfa = (mfa || '').replace(/\s+/g, '')

    for (let attempt = 1; attempt <= 4; attempt++) {
      signal?.throwIfAborted()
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
        signal,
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

      const transportFailure = {
        status: r.status,
        retryAfter: r.headers['retry-after'],
      }
      let result
      try {
        result = parsePlist(utf8(r.body))
      } catch (e) {
        return {
          _state: 'failure',
          ...transportFailure,
          failureType: 'ParseError',
          customerMessage: '无法解析 Apple 的响应，请稍后重试',
        }
      }
      if (inferredRegion) result.region = inferredRegion

      lastResult = r.status >= 400 ? { ...result, ...transportFailure } : result
      break
    }

    const out = { ...lastResult }
    const success = !lastResult.status && (lastResult.dsPersonId || lastResult.passwordToken)
    if (success) {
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
    let result = {}
    try {
      result = parsePlist(utf8(r.body))
    } catch {}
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
    let result = {}
    try {
      result = parsePlist(utf8(r.body))
    } catch {}
    const failureType = result?.failureType || ''
    const songList = Array.isArray(result?.songList) ? result.songList : []
    result._state = failureType || songList.length === 0 ? 'failure' : 'success'
    return result
  }
}

// iTunes Search API - public, doesn't need auth, returns JSON. CORS-friendly.
export async function searchApps(term, country = 'US', limit = 25) {
  const url = `https://itunes.apple.com/search?media=software&country=${encodeURIComponent(country)}&limit=${limit}&term=${encodeURIComponent(term)}`
  const resp = await fetch(url, { mode: 'cors' })
  if (!resp.ok) throw new Error(`search failed: ${resp.status}`)
  const json = await resp.json()
  return json.results || []
}
