import { describe, expect, it } from 'vitest'
import type { Env } from '../src/types'
import { checkRateLimit, clientIdentity } from '../src/ratelimit'

function envWithKv(): { env: Env; kv: Map<string, string> } {
  const kv = new Map<string, string>()
  return {
    kv,
    env: {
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
      } as any,
      R2: {} as any,
      ASSETS: {} as any,
    } as unknown as Env,
  }
}

describe('checkRateLimit', () => {
  it('counts within a window and blocks past the limit', async () => {
    const { env } = envWithKv()
    const opts = { scope: 'link-miss', identity: '1.2.3.4', limit: 2, windowSeconds: 60, now: 1_700_000_000_000 }
    expect((await checkRateLimit(env, opts)).allowed).toBe(true)
    expect((await checkRateLimit(env, opts)).allowed).toBe(true)
    const third = await checkRateLimit(env, opts)
    expect(third.allowed).toBe(false)
    expect(third.retryAfter).toBeGreaterThan(0)
    expect(third.retryAfter).toBeLessThanOrEqual(60)
  })

  it('isolates identities and scopes', async () => {
    const { env } = envWithKv()
    const base = { limit: 1, windowSeconds: 60, now: 1_700_000_000_000 }
    expect((await checkRateLimit(env, { ...base, scope: 'link-miss', identity: 'a' })).allowed).toBe(true)
    expect((await checkRateLimit(env, { ...base, scope: 'link-miss', identity: 'b' })).allowed).toBe(true)
    expect((await checkRateLimit(env, { ...base, scope: 'login', identity: 'a' })).allowed).toBe(true)
    expect((await checkRateLimit(env, { ...base, scope: 'link-miss', identity: 'a' })).allowed).toBe(false)
  })

  it('fails open when KV is unavailable, so a KV blip cannot take the site down', async () => {
    const env = {
      KV: {
        async get() {
          throw new Error('kv down')
        },
      },
    } as unknown as Env
    const result = await checkRateLimit(env, {
      scope: 'link-miss',
      identity: 'x',
      limit: 1,
      windowSeconds: 60,
    })
    expect(result.allowed).toBe(true)
  })
})

describe('clientIdentity', () => {
  it('prefers CF-Connecting-IP and only trusts a forwarded hop behind a real proxy', () => {
    expect(
      clientIdentity(
        new Request('https://w/', { headers: { 'cf-connecting-ip': '9.9.9.9', 'x-forwarded-for': '1.1.1.1' } })
      )
    ).toBe('9.9.9.9')
    // A client can type X-Forwarded-For itself, so it is only an identity when
    // the edge also stamped X-Real-IP.
    expect(clientIdentity(new Request('https://w/', { headers: { 'x-forwarded-for': '2.2.2.2, 3.3.3.3' } }))).toBe('')
    expect(
      clientIdentity(
        new Request('https://w/', { headers: { 'x-real-ip': '2.2.2.2', 'x-forwarded-for': '2.2.2.2, 3.3.3.3' } })
      )
    ).toBe('2.2.2.2')
  })

  it('reports no identity instead of a shared "unknown" bucket', () => {
    // Regression: every caller without an IP used to collapse into one
    // `rl:login:unknown` counter, so five anonymous requests locked the admin
    // out of the whole site for the rest of the window.
    expect(clientIdentity(new Request('https://w/'))).toBe('')
    expect(clientIdentity(new Request('https://w/', { headers: { 'cf-connecting-ip': '7.7.7.7' } }))).toBe('7.7.7.7')
  })
})
