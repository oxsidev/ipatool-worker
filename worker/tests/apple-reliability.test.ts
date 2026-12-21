import { afterEach, expect, it, vi } from 'vitest'
import { handleAppleProxy } from '../src/apple'
import type { Env } from '../src/types'

const env = { APPLE_HOST_ALLOWLIST: 'init.itunes.apple.com' } as Env

function request(method = 'GET') {
  return new Request('https://worker.example.com/apple/proxy', {
    method: 'POST',
    body: JSON.stringify({
      url: 'https://init.itunes.apple.com/bag.xml',
      method,
      body: method === 'POST' ? btoa('request bytes') : undefined,
    }),
  })
}

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('preserves the full proxy envelope for a 403 Apple plist failure', async () => {
  const plist = '<plist><dict><key>failureType</key><string>2042</string></dict></plist>'
  vi.stubGlobal('fetch', vi.fn(async () => new Response(plist, {
    status: 403,
    headers: { 'Content-Type': 'application/x-apple-plist', 'X-Apple-Store-Front': '143441' },
  })))
  const response = await handleAppleProxy(request('POST'), env)
  expect(response.status).toBe(200)
  expect(await response.json()).toEqual({
    status: 403,
    headers: { 'content-type': 'application/x-apple-plist', 'x-apple-store-front': '143441' },
    body: btoa(plist),
    finalUrl: 'https://init.itunes.apple.com/bag.xml',
  })
})

it('forwards Retry-After and body in the envelope without replaying a POST', async () => {
  const fetchApple = vi.fn(async (_url: string, init: RequestInit) => {
    expect(new TextDecoder().decode(init.body as ArrayBuffer)).toBe('request bytes')
    return new Response('secret-token', {
      status: 429,
      headers: { 'Retry-After': 'Wed, 21 Oct 2015 07:28:00 GMT' },
    })
  })
  vi.stubGlobal('fetch', fetchApple)
  const response = await handleAppleProxy(request('POST'), env)
  expect(response.status).toBe(200)
  expect(await response.json()).toMatchObject({
    status: 429,
    headers: { 'retry-after': 'Wed, 21 Oct 2015 07:28:00 GMT' },
    body: btoa('secret-token'),
  })
  expect(fetchApple).toHaveBeenCalledTimes(1)
})

it('keeps the upstream deadline active while the response body is read', async () => {
  vi.useFakeTimers()
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => new Response(
    new ReadableStream({
      start(controller) {
        init.signal?.addEventListener('abort', () => controller.error(new Error('secret-token')))
      },
    })
  )))
  const pending = handleAppleProxy(request(), env)
  await vi.advanceTimersByTimeAsync(8000)
  const response = await pending
  expect(response.status).toBe(504)
  expect(await response.json()).toEqual({ code: 'timeout', error: 'Upstream request timed out' })
})

it('never hands an Apple set-cookie back to the browser and drops credential headers', async () => {
  const fetchApple = vi.fn(async (_url: string, init: RequestInit) => {
    const sent = new Headers(init.headers as HeadersInit)
    // A page-supplied Authorization must not reach Apple: only the Worker's own
    // SAP signature is ever attached.
    expect(sent.has('authorization')).toBe(false)
    expect(sent.has('cookie')).toBe(false)
    return new Response('ok', {
      status: 200,
      headers: { 'set-cookie': 'session=abc; Path=/', 'x-apple-store-front': '143441' },
    })
  })
  vi.stubGlobal('fetch', fetchApple)
  const req = new Request('https://worker.example.com/apple/proxy', {
    method: 'POST',
    body: JSON.stringify({
      url: 'https://init.itunes.apple.com/bag.xml',
      method: 'GET',
      headers: { Authorization: 'Bearer leaked', Cookie: 'sid=admin', 'X-Apple-Store-Front': '143441' },
    }),
  })
  const response = await handleAppleProxy(req, env)
  const payload = await response.json() as { headers: Record<string, string> }
  expect(Object.keys(payload.headers).map(k => k.toLowerCase())).not.toContain('set-cookie')
  expect(payload.headers['x-apple-store-front']).toBe('143441')
})

it('rejects an oversized upstream body instead of buffering it', async () => {
  const big = 'x'.repeat(5 * 1024 * 1024)
  vi.stubGlobal('fetch', vi.fn(async () => new Response(big, { status: 200 })))
  const response = await handleAppleProxy(request('GET'), env)
  expect(response.status).toBe(413)
})

it('caps a chunked body that declares no content-length', async () => {
  const chunk = new Uint8Array(1024 * 1024)
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      // No content-length: the cap has to be enforced while reading.
      for (let i = 0; i < 6; i++) controller.enqueue(chunk)
      controller.close()
    },
  })
  vi.stubGlobal('fetch', vi.fn(async () => new Response(body, { status: 200 })))
  const response = await handleAppleProxy(request('GET'), env)
  expect(response.status).toBe(413)
})

it('preserves authenticated Store POSTs across buy pods and stops before other Apple hosts', async () => {
  const first = 'https://p25-buy.itunes.apple.com/WebObjects/MZFinance.woa/wa/buyProduct'
  const second = first.replace('p25-', 'p28-')
  const fetchApple = vi.fn(async (url: string, init: RequestInit) => {
    expect(init.method).toBe('POST')
    expect(new Headers(init.headers).get('X-Token')).toBe('mock-token')
    expect(new TextDecoder().decode(init.body as ArrayBuffer)).toBe('request bytes')
    return new Response(null, {
      status: 302,
      headers: { Location: url === first ? second : 'https://init.itunes.apple.com/bag.xml' },
    })
  })
  vi.stubGlobal('fetch', fetchApple)
  const response = await handleAppleProxy(new Request('https://worker.example.com/apple/proxy', {
    method: 'POST',
    body: JSON.stringify({
      url: first,
      method: 'POST',
      headers: { 'X-Token': 'mock-token' },
      body: btoa('request bytes'),
    }),
  }), { APPLE_HOST_ALLOWLIST: 'p25-buy.itunes.apple.com,p28-buy.itunes.apple.com,init.itunes.apple.com' } as Env)
  expect(fetchApple.mock.calls.map(([url]) => url)).toEqual([first, second])
  expect(await response.json()).toMatchObject({ status: 302, finalUrl: second })
})
