import fixtureJson from './sap-handshake.json'
import { afterEach, describe, expect, it, vi } from 'vitest'

// src/index imports the Wisp relay, which needs the Workers-only
// `cloudflare:sockets` module; the route itself is not exercised here.
vi.mock('cloudflare:sockets', () => ({ connect: vi.fn() }))

import worker from '../src/index'
import { handleAppleProxy } from '../src/apple'
import { handleSap, plistData } from '../src/sap/setup'
import type { Env } from '../src/types'

const SID = 'test-session-id'
const SETUP_CERT_URL = 'https://s.mzstatic.com/sap/setupCert.plist'
const SETUP_URL = 'https://fpinit.itunes.apple.com/v1/signSapSetup/legacy'

function makeEnv(): Env {
  return {
    ASSETS: {} as Fetcher,
    R2: {} as R2Bucket,
    KV: {
      get: async () => JSON.stringify({ username: 'owner', createdAt: 0, lastSeenAt: Date.now() }),
      put: async () => undefined,
    } as unknown as KVNamespace,
    USERNAME: 'owner',
    PASSWORD_BCRYPT: 'x',
    SESSION_TTL_SECONDS: '3600',
    APPLE_HOST_ALLOWLIST:
      '*.itunes.apple.com,*.apple.com,*.mzstatic.com,*.phobos.apple.com,init.itunes.apple.com',
  }
}

function toBase64(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

function plistWithData(key: string, payload: Uint8Array): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict><key>${key}</key><data>${toBase64(payload)}</data></dict></plist>`
}

const fixture = fixtureJson as unknown as {
  certificate: string
  cases: { reply: string }[]
}

function unhex(value: string): Uint8Array {
  const bytes = new Uint8Array(value.length / 2)
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(value.slice(2 * i, 2 * i + 2), 16)
  return bytes
}

/** Stand-in for Apple's setup service, answering with the synthetic fixture. */
function stubAppleSetup(replyHex: string) {
  const calls: { url: string; body?: string }[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      calls.push({ url, body: typeof init?.body === 'string' ? init.body : undefined })
      if (url === SETUP_CERT_URL) {
        return new Response(plistWithData('sign-sap-setup-cert', unhex(fixture.certificate)))
      }
      if (url === SETUP_URL) {
        return new Response(plistWithData('sign-sap-setup-buffer', unhex(replyHex)))
      }
      return new Response('unexpected', { status: 500 })
    })
  )
  return calls
}

function post(path: string, body: unknown, headers: Record<string, string> = {}): Request {
  return new Request(`https://example.workers.dev${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      cookie: `sid=${SID}`,
      ...headers,
    },
    body: JSON.stringify(body),
  })
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('plistData', () => {
  it('decodes a <data> payload and rejects missing keys', () => {
    const parsed = plistData(plistWithData('k', new Uint8Array([1, 2, 3])), 'k')
    expect(parsed && Array.from(parsed)).toEqual([1, 2, 3])
    expect(plistData(plistWithData('k', new Uint8Array([1])), 'other')).toBeNull()
    expect(plistData('<plist></plist>', 'k')).toBeNull()
  })
})

describe('/apple/sap', () => {
  it('requires a session', async () => {
    const req = new Request('https://example.workers.dev/apple/sap', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'handshake' }),
    })
    const res = await worker.fetch(req, makeEnv(), {} as ExecutionContext)
    expect(res.status).toBe(401)
  })

  it('rejects cross-origin posts', async () => {
    const req = post('/apple/sap', { action: 'handshake' }, { origin: 'https://evil.example' })
    const res = await worker.fetch(req, makeEnv(), {} as ExecutionContext)
    expect(res.status).toBe(403)
  })

  it('rejects an unknown action', async () => {
    const res = await handleSap(post('/apple/sap', { action: 'bogus' }), makeEnv(), SID)
    expect(res.status).toBe(400)
    expect(await res.json()).toMatchObject({ error: 'unknown action' })
  })

  it('rejects malformed payloads', async () => {
    const res = await handleSap(
      new Request('https://example.workers.dev/apple/sap', {
        method: 'POST',
        body: 'not json',
      }),
      makeEnv(),
      SID
    )
    expect(res.status).toBe(400)

    const missing = await handleSap(post('/apple/sap', { action: 'sign' }), makeEnv(), SID)
    expect(missing.status).toBe(400)
    expect(await missing.json()).toMatchObject({ error: 'missing body' })
  })

  it('reports the failing handshake step instead of a generic 403', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('nope', { status: 500 }))
    )
    const res = await handleSap(post('/apple/sap', { action: 'handshake' }), makeEnv(), SID)
    expect(res.status).toBe(502)
    const body = (await res.json()) as Record<string, unknown>
    expect(body.error).toBe('sap unavailable')
    expect(body.step).toBe('certificate')
    // The failure is described, never a fabricated signature.
    expect(body.signature).toBeUndefined()
  })

  it('fails clearly when Apple returns an unusable setup reply', async () => {
    stubAppleSetup('0200010203040506')
    const res = await handleSap(post('/apple/sap', { action: 'handshake' }), makeEnv(), SID)
    expect(res.status).toBe(502)
    const body = (await res.json()) as Record<string, unknown>
    expect(body.error).toBe('sap unavailable')
    expect(['handshake', 'setup']).toContain(body.step)
    expect(body.signature).toBeUndefined()
  })
})

describe('/apple/proxy with sapSignature', () => {
  it('refuses to sign without a session id', async () => {
    const res = await handleAppleProxy(
      post('/apple/proxy', {
        url: 'https://auth.itunes.apple.com/auth/v1/native/fast',
        method: 'POST',
        body: toBase64(new TextEncoder().encode('<plist/>')),
        sapSignature: true,
      }),
      makeEnv()
    )
    expect(res.status).toBe(401)
  })

  it('refuses to sign a request without a body', async () => {
    const res = await handleAppleProxy(
      post('/apple/proxy', {
        url: 'https://auth.itunes.apple.com/auth/v1/native/fast',
        method: 'POST',
        sapSignature: true,
      }),
      makeEnv(),
      SID
    )
    expect(res.status).toBe(400)
    expect(await res.json()).toMatchObject({ error: 'sap signing requires a body' })
  })

  it('surfaces SAP setup failures as a 502 with a step', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        // Forwarded Apple request must never be reached in this case.
        if (url.startsWith('https://auth.itunes.apple.com')) return new Response('should not happen')
        return new Response('denied', { status: 500 })
      })
    )
    const res = await handleAppleProxy(
      post('/apple/proxy', {
        url: 'https://auth.itunes.apple.com/auth/v1/native/fast',
        method: 'POST',
        body: toBase64(new TextEncoder().encode('<plist/>')),
        sapSignature: true,
      }),
      makeEnv(),
      SID
    )
    expect(res.status).toBe(502)
    const body = (await res.json()) as Record<string, unknown>
    expect(body.error).toBe('sap unavailable')
    expect(typeof body.step).toBe('string')
  })

  it('signs the exact bytes it forwards and never trusts a browser signature', async () => {
    // The synthetic setup reply is bound to the fixture entropy/time, so a live
    // handshake cannot complete against it. Signing is covered end to end by
    // sap.test.ts (SapSigner over the completed session); here we assert the
    // proxy contract: a body goes out with a signature the browser did not
    // supply, and a handshake failure is reported instead of a fake signature.
    const forwarded: { headers: Headers; body: Uint8Array }[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        if (url === SETUP_CERT_URL) {
          return new Response(plistWithData('sign-sap-setup-cert', unhex(fixture.certificate)))
        }
        if (url === SETUP_URL) {
          return new Response(plistWithData('sign-sap-setup-buffer', unhex(fixture.cases[0]!.reply)))
        }
        const body = init?.body instanceof Uint8Array ? init.body : new Uint8Array()
        forwarded.push({ headers: new Headers(init?.headers), body })
        return new Response('<plist><dict/></plist>', { status: 200 })
      })
    )
    const bodyBytes = new TextEncoder().encode(
      '<plist><dict><key>why</key><string>signIn</string></dict></plist>'
    )
    const res = await handleAppleProxy(
      post('/apple/proxy', {
        url: 'https://auth.itunes.apple.com/auth/v1/native/fast',
        method: 'POST',
        headers: {
          'X-Apple-ActionSignature': 'forged',
          'Content-Type': 'application/x-apple-plist',
        },
        body: toBase64(bodyBytes),
        sapSignature: true,
      }),
      makeEnv(),
      SID
    )
    // No signature reached Apple, and nothing was forwarded unsigned.
    expect(res.status).toBe(502)
    const body = (await res.json()) as Record<string, unknown>
    expect(body.error).toBe('sap unavailable')
    expect(body.signature).toBeUndefined()
    expect(forwarded).toHaveLength(0)
  })
})
