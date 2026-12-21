import { afterEach, describe, expect, it, vi } from 'vitest'

// src/index imports the Wisp relay, which needs the Workers-only
// `cloudflare:sockets` module; these routes do not exercise it.
vi.mock('cloudflare:sockets', () => ({ connect: vi.fn() }))

vi.mock('../src/sap/setup', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/sap/setup')>(),
  signForSession: vi.fn(async () => new Uint8Array([1, 2, 3])),
}))

import { signForSession } from '../src/sap/setup'
import { handleAppleProxy } from '../src/apple'
import { handleUploadComplete, handleUploadInit } from '../src/r2'
import { parseLinkSegment, verifyLink } from '../src/links'
import type { Env } from '../src/types'

const SID = 'test-session-id'

function makeEnv(overrides: Partial<Env> = {}): Env {
  const kv = new Map<string, string>()
  return {
    ASSETS: {} as Fetcher,
    R2: {} as R2Bucket,
    KV: {
      async get(key: string) {
        return kv.get(key) ?? null
      },
      async put(key: string, value: string) {
        kv.set(key, value)
      },
      async delete(key: string) {
        kv.delete(key)
      },
      async list() {
        return { keys: [], list_complete: true, cursor: undefined }
      },
    } as unknown as KVNamespace,
    USERNAME: 'owner',
    PASSWORD_BCRYPT: 'x',
    SESSION_TTL_SECONDS: '3600',
    APPLE_HOST_ALLOWLIST:
      '*.itunes.apple.com,*.apple.com,*.apple-cloudbackup.apple.com,init.itunes.apple.com',
    ...overrides,
  }
}

function proxyRequest(body: unknown): Request {
  return new Request('https://example.workers.dev/apple/proxy', {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: `sid=${SID}` },
    body: JSON.stringify(body),
  })
}

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('/apple/proxy redirects', () => {
  it('returns signed login redirects to the client for endpoint normalization', async () => {
    const location = 'https://auth.itunes.apple.com/auth/v1/native/fast'
    const fetchMock = vi.fn(async () => new Response(null, { status: 301, headers: { location } }))
    vi.stubGlobal('fetch', fetchMock)
    const url = 'https://p71-buy.itunes.apple.com/WebObjects/MZFinance.woa/wa/authenticate/'
    const res = await handleAppleProxy(
      proxyRequest({ url, method: 'POST', body: btoa('<plist/>'), sapSignature: true }),
      makeEnv(),
      SID
    )
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalledWith(url, expect.objectContaining({ method: 'POST', redirect: 'manual' }))
    expect(await res.json()).toMatchObject({ status: 301, headers: { location }, finalUrl: url })
  })

  it('reports a stalled signer as a handshake timeout without forwarding credentials', async () => {
    vi.useFakeTimers()
    vi.mocked(signForSession).mockImplementationOnce(() => new Promise(() => {}))
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const pending = handleAppleProxy(proxyRequest({
      url: 'https://auth.itunes.apple.com/auth/v1/native/fast/',
      method: 'POST',
      body: btoa('<plist/>'),
      sapSignature: true,
    }), makeEnv(), SID)
    await vi.advanceTimersByTimeAsync(65_000)
    const response = await pending
    expect(response.status).toBe(502)
    expect(await response.json()).toMatchObject({
      error: 'sap unavailable', step: 'handshake', cause: 'timeout',
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('follows a same-method redirect to an allow-listed Apple host', async () => {
    const seen: { url: string; method?: string }[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        seen.push({ url, method: init?.method })
        if (seen.length === 1) {
          // Apple hands back a bare 301 with an empty Location; the client
          // cannot do anything with that, so the Worker must follow real ones.
          return new Response('', {
            status: 302,
            headers: { location: 'https://p71-buy.itunes.apple.com/WebObjects/MZFinance.woa/wa/authenticate/' },
          })
        }
        return new Response('<plist><dict><key>failureType</key><string>-5000</string></dict></plist>', {
          status: 200,
        })
      })
    )

    const res = await handleAppleProxy(
      proxyRequest({
        url: 'https://buy.itunes.apple.com/WebObjects/MZFinance.woa/wa/authenticate',
        method: 'POST',
        body: btoa('<plist/>'),
      }),
      makeEnv(),
      SID
    )
    expect(res.status).toBe(200)
    const body = (await res.json()) as Record<string, unknown>
    // The caller sees the final answer, not a redirect it would have to guess at.
    expect(body.status).toBe(200)
    expect(String(body.finalUrl)).toContain('p71-buy.itunes.apple.com')
    expect(seen).toHaveLength(2)
    // The replay has to stay a POST: Apple rejects a GET here.
    expect(seen.every((call) => call.method === 'POST')).toBe(true)
  })

  it('does not follow a redirect that leaves Apple', async () => {
    const seen: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        seen.push(String(input))
        return new Response('', {
          status: 302,
          headers: { location: 'https://evil.example/collect' },
        })
      })
    )
    const res = await handleAppleProxy(
      proxyRequest({
        url: 'https://buy.itunes.apple.com/WebObjects/MZFinance.woa/wa/authenticate',
        method: 'POST',
        body: btoa('<plist/>'),
      }),
      makeEnv(),
      SID
    )
    const body = (await res.json()) as Record<string, unknown>
    expect(body.status).toBe(302)
    expect(seen).toHaveLength(1)
  })

  it('stops after a bounded number of hops', async () => {
    let count = 0
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        count += 1
        return new Response('', {
          status: 302,
          headers: { location: 'https://buy.itunes.apple.com/WebObjects/MZFinance.woa/wa/authenticate/' },
        })
      })
    )
    await handleAppleProxy(
      proxyRequest({
        url: 'https://buy.itunes.apple.com/WebObjects/MZFinance.woa/wa/authenticate',
        method: 'POST',
        body: btoa('<plist/>'),
      }),
      makeEnv(),
      SID
    )
    // One initial request plus at most four followed redirects.
    expect(count).toBeLessThanOrEqual(5)
  })
})

describe('upload-complete mints an installable link', () => {
  function uploadEnv(secret: string) {
    const kv = new Map<string, string>()
    const env = {
      USERNAME: 'owner',
      APPLE_HOST_ALLOWLIST: '',
      SESSION_TTL_SECONDS: '3600',
      PASSWORD_BCRYPT: 'x',
      INSTALL_TOKEN_SECRET: secret,
      KV: {
        async get(key: string) {
          return kv.get(key) ?? null
        },
        async put(key: string, value: string) {
          kv.set(key, value)
        },
        async delete(key: string) {
          kv.delete(key)
        },
        async list() {
          return { keys: [], list_complete: true, cursor: undefined }
        },
      },
      R2: {
        async createMultipartUpload(key: string) {
          return { uploadId: 'mp-1', key }
        },
        resumeMultipartUpload(key: string) {
          return {
            async complete() {
              return { size: 1000 }
            },
            async abort() {},
          }
        },
        async delete() {},
        async list() {
          return { objects: [], truncated: false }
        },
      },
      ASSETS: {} as never,
    } as unknown as Env
    return env
  }

  const ctx = { waitUntil: () => {} } as unknown as ExecutionContext

  it('returns a signed segment the browser can put straight into /m/ and /i/', async () => {
    const env = uploadEnv('test-install-token-secret-0123456789')
    const init = await handleUploadInit(
      new Request('https://w/r2/upload-init', {
        method: 'POST',
        body: JSON.stringify({ bundleId: 'com.test.app', version: '1.0.0', title: 'App', size: 1000 }),
      }),
      env
    )
    const initBody = (await init.json()) as { uploadId: string; key: string; assetId: string }

    const complete = await handleUploadComplete(
      new Request('https://w/r2/upload-complete', {
        method: 'POST',
        body: JSON.stringify({
          uploadId: initBody.uploadId,
          key: initBody.key,
          parts: [{ partNumber: 1, etag: 'etag-1', size: 1000 }],
          bundleId: 'com.test.app',
          version: '1.0.0',
          title: 'App',
          size: 1000,
        }),
      }),
      env,
      ctx
    )
    const body = (await complete.json()) as { assetId: string; segment?: string; size: number }
    expect(body.assetId).toBe(initBody.assetId)
    // The client used to build `/m/<assetId>`, which is an unsigned legacy link.
    expect(body.segment).toBeTruthy()
    expect(body.segment).not.toBe(body.assetId)

    const parsed = parseLinkSegment(body.segment!)
    expect(parsed).not.toBeNull()
    expect(parsed!.assetId).toBe(body.assetId)
    expect(parsed!.expiresAt).toBeGreaterThan(Date.now() / 1000)
    // And the Worker accepts the link it just minted.
    const check = await verifyLink(env, parsed!, Date.now())
    expect(check.ok).toBe(true)
  })
})
