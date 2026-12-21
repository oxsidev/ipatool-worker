const MAX_BYTES = 256 * 1024
const METHODS = new Set(['PROPFIND', 'MKCOL', 'PUT', 'GET', 'HEAD'])
// Only statuses the client actually interprets on success. Everything else is
// upstream failure detail and must not reach the page.
const OK_STATUS = new Set([200, 201, 204, 207])
const TIMEOUT_MS = 15_000

class BodyTooLarge extends Error {}

function targetUrl(raw: string): URL {
  const url = new URL(raw)
  if (url.protocol !== 'https:' || !/^https:\/\//i.test(raw) ||
    /[?#]/.test(raw) || /^https:\/\/[^/]*@/i.test(raw) || /[\\\s]/.test(raw) ||
    url.username || url.password) throw new Error()

  const host = url.hostname.replace(/\.$/, '')
  // WHATWG URL canonicalizes IPv4 literals, including hex and shorthand.
  // IPv6 literals are disabled, including mapped IPv4 and transition addresses.
  if (host.startsWith('[') || !host.includes('.') ||
    /(?:^|\.)(localhost|local|internal|onion|invalid|test|example)$/.test(host) ||
    host.endsWith('.home.arpa')) throw new Error()
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
    const [a, b, c] = host.split('.').map(Number)
    if (a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b! >= 64 && b! < 128) || (a === 169 && b === 254) ||
      (a === 172 && b! >= 16 && b! < 32) || (a === 192 && b === 168) ||
      (a === 192 && b === 0 && (c === 0 || c === 2)) ||
      (a === 192 && b === 88 && c === 99) ||
      (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
      (a === 203 && b === 0 && c === 113)) throw new Error()
  }
  return url
}

async function limitedBody(message: Request | Response): Promise<ArrayBuffer | null> {
  const reader = message.body?.getReader()
  if (Number(message.headers.get('content-length')) > MAX_BYTES) {
    void reader?.cancel().catch(() => {})
    throw new BodyTooLarge()
  }
  if (!reader) return null
  const chunks: Uint8Array[] = []
  let length = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      length += value.byteLength
      if (length > MAX_BYTES) {
        void reader.cancel().catch(() => {})
        throw new BodyTooLarge()
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const bytes = new Uint8Array(length)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return bytes.buffer
}

export async function handleWebDav(request: Request, fetchUpstream = fetch): Promise<Response> {
  const headers = { 'cache-control': 'no-store', 'content-type': 'text/plain; charset=utf-8' }
  const error = (code: number, message: string) => new Response(message, { status: code, headers })
  if (request.method !== 'POST') return error(405, 'Method not allowed')

  const method = request.headers.get('x-dav-method') || ''
  const authorization = request.headers.get('x-dav-authorization') || ''
  const ifNoneMatch = request.headers.get('x-dav-if-none-match')
  if (ifNoneMatch !== null && (method !== 'PUT' || ifNoneMatch !== '*')) {
    return error(400, 'Invalid WebDAV request')
  }
  const depth = request.headers.get('x-dav-depth') || '0'
  if (!METHODS.has(method) || !/^Basic [A-Za-z0-9+/]+={0,2}$/.test(authorization) ||
    (depth !== '0' && depth !== '1')) return error(400, 'Invalid WebDAV request')

  let url: URL
  try {
    url = targetUrl(request.headers.get('x-dav-url') || '')
  } catch {
    return error(400, 'Invalid WebDAV URL')
  }

  const signal = AbortSignal.timeout(TIMEOUT_MS)
  try {
    const body = await limitedBody(request)
    if (method !== 'PUT' && body?.byteLength) return error(400, 'Unexpected request body')
    const upstreamHeaders = new Headers({ authorization })
    if (method === 'PROPFIND') upstreamHeaders.set('depth', depth)
    if (method === 'PUT') upstreamHeaders.set('content-type', 'application/json')

    if (ifNoneMatch) upstreamHeaders.set('if-none-match', ifNoneMatch)

    const upstream = await fetchUpstream(url, {
      method,
      headers: upstreamHeaders,
      body: method === 'PUT' ? body : null,
      redirect: 'manual',
      signal,
    })
    if (!upstream.ok) {
      void upstream.body?.cancel().catch(() => {})
      if (upstream.status >= 300 && upstream.status < 400) return error(502, 'WebDAV redirect refused')
      return error(upstream.status, 'WebDAV request failed')
    }
    if (!OK_STATUS.has(upstream.status)) {
      void upstream.body?.cancel().catch(() => {})
      return error(502, 'WebDAV request failed')
    }

    const data = await limitedBody(upstream)
    return new Response(data, {
      status: upstream.status,
      headers: { ...headers, 'content-type': 'application/octet-stream' },
    })
  } catch (e) {
    if (e instanceof BodyTooLarge) return error(413, 'WebDAV body exceeds 256 KiB')
    if (signal.aborted) return error(504, 'WebDAV request timed out')
    return error(502, 'WebDAV request failed')
  }
}
