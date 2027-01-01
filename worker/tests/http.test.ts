import { describe, expect, it, vi } from 'vitest'
import type { Env } from '../src/types'
import worker from '../src/index'
// wisp.ts imports cloudflare:sockets, which plain node vitest cannot resolve.
vi.mock('../src/wisp', () => ({ handleWisp: vi.fn() }))

import {
  SECURITY_HEADERS,
  applyInstallPageHeaders,
  applySecurityHeaders,
  handleHealthz,
  healthPayload,
  methodNotAllowed,
  notFound,
} from '../src/http'

function env(overrides: Partial<Env> = {}): Env {
  const kv = new Map<string, string>()
  return {
    USERNAME: 'owner',
    APPLE_HOST_ALLOWLIST: '',
    SESSION_TTL_SECONDS: '60',
    PASSWORD_BCRYPT: '',
    KV: {
      async get(k: string) {
        return kv.get(k) ?? null
      },
      async put(k: string, v: string) {
        kv.set(k, v)
      },
      async delete(k: string) {
        kv.delete(k)
      },
      async list() {
        return { keys: [], list_complete: true, cursor: undefined }
      },
    } as any,
    R2: { async get() { return null }, async list() { return { objects: [], truncated: false } } } as any,
    ASSETS: { async fetch() { return new Response('<html>spa</html>', { headers: { 'content-type': 'text/html' } }) } } as any,
    ...overrides,
  } as unknown as Env
}

const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext

describe('security headers', () => {
  it('sets the baseline hardening headers on every response class', () => {
    for (const ct of ['text/html', 'application/json', 'application/octet-stream', 'application/xml']) {
      const out = applySecurityHeaders(new Response('x', { headers: { 'content-type': ct } }))
      for (const [k, v] of Object.entries(SECURITY_HEADERS)) {
        expect(`${ct}:${k}:${out.headers.get(k)}`).toBe(`${ct}:${k}:${v}`)
      }
    }
  })

  it('includes a strict CSP and framing guards for HTML', () => {
    const out = applySecurityHeaders(new Response('<html></html>', { headers: { 'content-type': 'text/html; charset=utf-8' } }))
    const csp = out.headers.get('content-security-policy') || ''
    expect(csp).toContain("default-src 'self'")
    expect(csp).toContain("frame-ancestors 'none'")
    expect(csp).toContain("object-src 'none'")
    expect(csp).toContain("base-uri 'self'")
    expect(csp).toContain("'wasm-unsafe-eval'")
    expect(out.headers.get('x-frame-options')).toBe('DENY')
    expect(out.headers.get('x-content-type-options')).toBe('nosniff')
    expect(out.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin')
    expect(out.headers.get('cross-origin-opener-policy')).toBe('same-origin')
  })

  it('keeps the app CSP away from plist and binary responses', () => {
    for (const ct of ['application/xml; charset=utf-8', 'application/octet-stream']) {
      const out = applySecurityHeaders(new Response('x', { headers: { 'content-type': ct } }))
      expect(out.headers.get('content-security-policy')).toBeNull()
      // The IPA itself must stay freely downloadable.
      expect(out.headers.get('x-content-type-options')).toBe('nosniff')
    }
  })

  it('gives the install page its own CSP that still allows itms-services navigation', () => {
    const out = applyInstallPageHeaders(
      new Response('<!doctype html><a href="itms-services://x">go</a>', {
        headers: { 'content-type': 'text/html; charset=utf-8' },
      })
    )
    const csp = out.headers.get('content-security-policy') || ''
    expect(csp).toContain("default-src 'none'")
    expect(csp).toContain("style-src 'unsafe-inline'")
    expect(csp).toContain("frame-ancestors 'none'")
    // A navigation CSP must not list itms-services in a way that blocks the tap.
    expect(csp).not.toContain('script-src')
    expect(out.headers.get('x-robots-tag')).toBe('noindex, nofollow')
    expect(out.headers.get('x-frame-options')).toBe('DENY')
  })

  it('does not mutate the original response headers object', () => {
    const original = new Response('x', { headers: { 'content-type': 'application/json' } })
    applySecurityHeaders(original)
    expect(original.headers.get('x-content-type-options')).toBeNull()
  })
})

describe('health check', () => {
  it('reports only liveness and version', async () => {
    const resp = handleHealthz(
      new Request('https://w/healthz'),
      env({ APP_VERSION: '27.01.02.1', APP_COMMIT: 'abc123', APP_DEPLOYED_AT: '2027-01-02T00:00:00.000Z' })
    )
    expect(resp.status).toBe(200)
    expect(resp.headers.get('cache-control')).toBe('no-store')
    const body = (await resp.json()) as Record<string, unknown>
    expect(body).toEqual({
      status: 'ok',
      version: '27.01.02.1',
      commit: 'abc123',
      deployedAt: '2027-01-02T00:00:00.000Z',
      upstreamVersion: '2.4.2',
    })
    expect(Object.keys(body).sort()).toEqual(
      ['commit', 'deployedAt', 'status', 'upstreamVersion', 'version']
    )
  })

  it('never leaks bindings, ids, credentials or configuration', async () => {
    const raw = await handleHealthz(
      new Request('https://w/healthz'),
      env({
        USERNAME: 'owner',
        APPLE_HOST_ALLOWLIST: '*.internal.example',
        INSTALL_TOKEN_SECRET: 'super-secret-token',
        PASSWORD_BCRYPT: '$2a$12$abcdefghijklmnop',
        R2_ACCOUNT_ID: 'acct-123',
      })
    ).text()
    for (const leak of ['owner', 'internal.example', 'super-secret-token', '$2a$12$', 'acct-123', 'KV', 'R2', 'PASSWORD_BCRYPT']) {
      expect(raw).not.toContain(leak)
    }
  })

  it('answers HEAD without a body and rejects other methods', async () => {
    const head = handleHealthz(new Request('https://w/healthz', { method: 'HEAD' }), env())
    expect(head.status).toBe(200)
    expect(await head.text()).toBe('')
    const post = handleHealthz(new Request('https://w/healthz', { method: 'POST' }), env())
    expect(post.status).toBe(405)
    expect(post.headers.get('allow')).toBe('GET, HEAD')
  })

  it('is reachable without a session through the router and stays minimal', async () => {
    const resp = await worker.fetch(new Request('https://w/healthz'), env({ APP_VERSION: '27.01.02.1' }), ctx)
    expect(resp.status).toBe(200)
    expect(await resp.json()).toMatchObject({ status: 'ok', version: '27.01.02.1' })
    expect(resp.headers.get('x-content-type-options')).toBe('nosniff')
    expect(resp.headers.get('x-frame-options')).toBe('DENY')
  })

  it('returns the documented shape for the payload helper', () => {
    expect(healthPayload(env())).toEqual({
      status: 'ok',
      version: 'dev',
      commit: 'dev',
      deployedAt: 'dev',
      upstreamVersion: '2.4.2',
    })
  })
})

describe('shared error responses', () => {
  it('uses one fixed, cache-free 404 body', async () => {
    const resp = notFound()
    expect(resp.status).toBe(404)
    expect(await resp.text()).toBe('Not Found')
    expect(resp.headers.get('cache-control')).toBe('no-store')
  })

  it('advertises allowed methods on 405', () => {
    const resp = methodNotAllowed('GET, HEAD')
    expect(resp.status).toBe(405)
    expect(resp.headers.get('allow')).toBe('GET, HEAD')
  })
})

describe('router', () => {
  it('rejects wrong methods on public routes with 405, not 404', async () => {
    const a = await worker.fetch(new Request('https://w/i/abc', { method: 'POST' }), env(), ctx)
    expect(a.status).toBe(405)
    const b = await worker.fetch(new Request('https://w/d/abc', { method: 'PUT' }), env(), ctx)
    expect(b.status).toBe(405)
  })

  it('404s unknown public links without a session', async () => {
    for (const path of ['/i/nope', '/m/nope.plist', '/d/nope.ipa']) {
      const resp = await worker.fetch(new Request(`https://w${path}`), env(), ctx)
      expect(`${path}:${resp.status}`).toBe(`${path}:404`)
      expect(await resp.text()).toBe('Not Found')
    }
  })

  it('keeps auth required on the Apple and R2 routes', async () => {
    for (const path of ['/apple/proxy', '/apple/cdn', '/apple/sap', '/r2/list', '/api/versions', '/wisp']) {
      const resp = await worker.fetch(new Request(`https://w${path}`), env(), ctx)
      expect(`${path}:${resp.status}`).toBe(`${path}:401`)
    }
  })

  it('does not echo internal error text on an unhandled failure', async () => {
    const broken = env()
    ;(broken as any).ASSETS = {
      async fetch() {
        throw new Error('internal detail: secret-path-42')
      },
    }
    const resp = await worker.fetch(new Request('https://w/some/spa/route'), broken, ctx)
    expect(resp.status).toBe(500)
    const text = await resp.text()
    expect(text).not.toContain('secret-path-42')
    expect(JSON.parse(text)).toEqual({ code: 'unknown', error: 'internal error' })
  })
})
