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
  it('prefers CF-Connecting-IP and falls back to the first forwarded hop', () => {
    expect(
      clientIdentity(
        new Request('https://w/', { headers: { 'cf-connecting-ip': '9.9.9.9', 'x-forwarded-for': '1.1.1.1' } })
      )
    ).toBe('9.9.9.9')
    expect(clientIdentity(new Request('https://w/', { headers: { 'x-forwarded-for': '2.2.2.2, 3.3.3.3' } }))).toBe(
      '2.2.2.2'
    )
    expect(clientIdentity(new Request('https://w/'))).toBe('unknown')
  })
})
