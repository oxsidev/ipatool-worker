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
