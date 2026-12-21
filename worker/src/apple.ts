// Apple iTunes API proxy (HTTPS pass-through).
//
// Per the plan, the strongest privacy mode is Wisp + browser-side TLS so the
// Worker never sees plaintext Apple credentials. That requires shipping
// libcurl.js + mbedTLS WASM (~1.5 MB) — kept as a future enhancement.
//
// In the meantime, this hybrid endpoint lets the browser ship requests
// targeted at allow-listed Apple hosts; the Worker terminates TLS to Apple
// and forwards the body. This is acceptable in a *single-user private*
// deployment because the user trusts their own Worker.
//
// Hard-coded constraints:
//   - host must match APPLE_HOST_ALLOWLIST
//   - response body is returned in the proxy envelope; Worker does not log payload
//   - rate-limited via the same 5/15min/IP gate as login (defence in depth)

import { errorResponse } from './errors'
import type { Env } from './types'
import { compileHostAllowlist, isHostAllowed } from './wisp-allowlist'
import { signForSession } from './sap/setup'

interface ProxyBody {
  url: string
  method?: string
  headers?: Record<string, string>
  body?: string // base64 of raw bytes
  /**
   * Ask the Worker to sign `body` with the session's SAP signer and add
   * `X-Apple-ActionSignature`. Only the exact bytes sent upstream are signed,
   * so `body` is required and an inbound signature header is ignored.
   */
  sapSignature?: boolean
}

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    ...init,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      ...init.headers,
    },
  })
}

function toBase64(bytes: Uint8Array): string {
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + chunk)))
  }
  return btoa(binary)
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const out = new ArrayBuffer(bytes.length)
  new Uint8Array(out).set(bytes)
  return out
}

/** Hard ceiling on an upstream body. Apple API replies are plist/JSON; a
 * multi-megabyte answer means something is wrong and holding it in memory (plus
 * the base64 copy in the envelope) would blow the Worker's limits. */
const MAX_PROXY_BYTES = 4 * 1024 * 1024

class ProxyTooLarge extends Error {}

async function readCapped(resp: Response, limit: number): Promise<Uint8Array> {
  const declared = Number(resp.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > limit) {
    await resp.body?.cancel().catch(() => {})
    throw new ProxyTooLarge()
  }
  const reader = resp.body?.getReader()
  if (!reader) return new Uint8Array(0)
  const chunks: Uint8Array[] = []
  let length = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      length += value.byteLength
      if (length > limit) {
        await reader.cancel().catch(() => {})
        throw new ProxyTooLarge()
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const out = new Uint8Array(length)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

function isHttpsAppleUrl(rawUrl: string, allowlist: RegExp[]): URL | null {
  let u: URL
  try {
    u = new URL(rawUrl)
  } catch {
    return null
  }
  if (u.protocol !== 'https:') return null
  if (!isHostAllowed(u.hostname, allowlist)) return null
  return u
}

export async function handleAppleProxy(req: Request, env: Env, sessionId?: string): Promise<Response> {
  if (req.method !== 'POST') {
    return jsonResponse({ error: 'method not allowed' }, { status: 405 })
  }
  let body: ProxyBody
  try {
    body = (await req.json()) as ProxyBody
  } catch {
    return jsonResponse({ error: 'invalid json' }, { status: 400 })
  }
  if (!body.url) return jsonResponse({ error: 'missing url' }, { status: 400 })

  const allowlist = compileHostAllowlist(env)
  const target = isHttpsAppleUrl(body.url, allowlist)
  if (!target) {
    return jsonResponse({ error: 'host not allowed' }, { status: 403 })
  }

  const method = (body.method || 'GET').toUpperCase()
  if (!['GET', 'POST', 'HEAD', 'PUT'].includes(method)) {
    return jsonResponse({ error: 'invalid method' }, { status: 400 })
  }

  // Reconstruct body bytes (preserving exact byte sequence Apple expects).
  let bodyBytes: Uint8Array | undefined = undefined
  if (body.body && (method === 'POST' || method === 'PUT')) {
    const bin = atob(body.body)
    bodyBytes = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) bodyBytes[i] = bin.charCodeAt(i)
  }

  // SAP signature: computed here, over the exact bytes about to be sent. The
  // browser cannot do this itself, and a signature it passed in would not match
  // the body after any edit, so an inbound value is always overwritten.
  let signature: string | undefined
  let signedBody: ArrayBuffer | undefined
  const started = Date.now()
  const phase = body.sapSignature ? 'authenticate'
    : /\/bag\.xml$/.test(target.pathname) ? 'bag'
    : /\/buyProduct\/?$/.test(target.pathname) ? 'purchase'
    : /\/volumeStoreDownloadProduct\/?$/.test(target.pathname) ? 'download'
    : 'other'
  const logProxy = (marker: string, upstreamStatus: number | null = null) => {
    console.info('apple_proxy', { phase, upstreamStatus, marker, elapsedMs: Date.now() - started })
  }

  if (body.sapSignature) {
    if (!sessionId) {
      return jsonResponse({ error: 'sap signing requires a session' }, { status: 401 })
    }
    if (!bodyBytes) {
      return jsonResponse({ error: 'sap signing requires a body' }, { status: 400 })
    }
    let signingTimer: ReturnType<typeof setTimeout> | undefined
    try {
      // Allow the certificate and setup exchanges their existing retry budget,
      // while bounding the signer even if a response body stalls after headers.
      const signingDeadline = new Promise<never>((_, reject) => {
        signingTimer = setTimeout(() => reject(Object.assign(
          new Error('SAP signing timed out'),
          { step: 'handshake', causeCode: 'timeout' }
        )), 65_000)
      })
      const signed = await Promise.race([signForSession(env, sessionId, bodyBytes), signingDeadline])
      signature = toBase64(signed)
      signedBody = toArrayBuffer(bodyBytes)
    } catch (err) {
      logProxy('sap-signing')
      const failure = err as Error & { step?: string; causeCode?: string; causeDetail?: string }
      return jsonResponse(
        {
          error: 'sap unavailable',
          step: failure.step || 'sign',
          cause: failure.causeCode,
          causeDetail: failure.causeDetail,
          message: failure.message,
          hint: 'SAP signature could not be produced; see Worker logs',
        },
        { status: 502 }
      )
    } finally {
      clearTimeout(signingTimer)
    }
  }

  const headers = new Headers()
  if (body.headers) {
    for (const [k, v] of Object.entries(body.headers)) {
      // Strip hop-by-hop / dangerous headers.
      const lk = k.toLowerCase()
      if (lk === 'host' || lk === 'cookie' || lk === 'connection') continue
      // Credentials belong to the Worker's own session cookie, never to an
      // Apple request the browser composed; forwarding them would hand an
      // attacker-controlled header straight to Apple.
      if (lk === 'authorization' || lk === 'proxy-authorization') continue
      // Never forward a browser-supplied SAP signature: it would not match
      // the bytes signed here.
      if (lk === 'x-apple-actionsignature') continue
      headers.set(k, v)
    }
  }
  if (signature !== undefined) headers.set('X-Apple-ActionSignature', signature)
  // Always set User-Agent to the iTunes Configurator UA (Apple is sensitive
  // to this; if the caller already set one, prefer theirs).
  if (!headers.has('user-agent')) {
    headers.set(
      'User-Agent',
      'Configurator/2.17 (Macintosh; OS X 15.2; 24C5089c) AppleWebKit/0620.1.16.11.6'
    )
  }

  // The login client resolves, validates and normalizes signed POST redirects.
  // Other Store POSTs still follow Apple pod redirects here.
  const redirectMode = (method === 'GET' || method === 'HEAD') ? 'follow' : 'manual'
  const storeHost = /^(?:p[0-9]{1,4}-)?buy\.itunes\.apple\.com$/
  const authenticatedStore = method === 'POST' && storeHost.test(target.hostname)
    && /\/(?:buyProduct|volumeStoreDownloadProduct)\/?$/.test(target.pathname)
  const MAX_REDIRECTS = authenticatedStore ? 5 : 4

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 8_000)
  let upstream: Response
  let buf: Uint8Array
  let finalUrl = target.toString()
  try {
    upstream = await fetch(finalUrl, {
      method,
      headers,
      body: signedBody ?? (bodyBytes && toArrayBuffer(bodyBytes)),
      redirect: redirectMode,
      signal: controller.signal,
    })
    for (let hop = 0; !body.sapSignature && hop < MAX_REDIRECTS; hop++) {
      const location = upstream.headers.get('location')
      if (upstream.status < 300 || upstream.status >= 400 || redirectMode === 'follow' || !location) break
      let next: URL | null
      try {
        next = isHttpsAppleUrl(new URL(location, finalUrl).toString(), allowlist)
      } catch {
        break
      }
      if (!next || (authenticatedStore && !storeHost.test(next.hostname))) break
      await upstream.body?.cancel()
      finalUrl = next.toString()
      upstream = await fetch(finalUrl, {
        method,
        headers,
        body: signedBody ?? (bodyBytes && toArrayBuffer(bodyBytes)),
        redirect: redirectMode,
        signal: controller.signal,
      })
    }
    buf = await readCapped(upstream, MAX_PROXY_BYTES)
  } catch (err) {
    if (err instanceof ProxyTooLarge) {
      logProxy('response-too-large')
      return jsonResponse({ error: 'response too large' }, { status: 413 })
    }
    const code = controller.signal.aborted ? 'timeout' : 'network'
    logProxy(code)
    return errorResponse(code)
  } finally {
    clearTimeout(timer)
  }

  const marker = upstream.status >= 300 && upstream.status < 400
    ? upstream.headers.has('location') ? 'redirect' : 'redirect-without-location'
    : !buf.byteLength ? 'empty' : 'response'
  logProxy(marker, upstream.status)

  const upstreamHeaders: Record<string, string> = {}
  upstream.headers.forEach((value, name) => {
    // `set-cookie` would let an Apple session cookie be replayed by the page,
    // and the rest are hop-by-hop or proxy-internal.
    const lk = name.toLowerCase()
    if (lk === 'set-cookie' || lk === 'set-cookie2' || lk === 'connection' ||
      lk === 'transfer-encoding' || lk === 'keep-alive') return
    upstreamHeaders[name] = value
  })
  return jsonResponse({
    status: upstream.status,
    headers: upstreamHeaders,
    body: toBase64(buf),
    finalUrl,
  })
}
