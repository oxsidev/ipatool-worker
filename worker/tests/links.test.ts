import { describe, expect, it } from 'vitest'
import type { Env } from '../src/types'
import {
  ASSET_ID_BYTES,
  DEFAULT_LINK_TTL_SECONDS,
  MAX_LINK_TTL_SECONDS,
  buildLinkSegment,
  generateAssetId,
  linkSigningEnabled,
  linkTtlSeconds,
  parseLinkSegment,
  signLink,
  subKeySuffix,
  timingSafeEqual,
  verifyLink,
} from '../src/links'

const SECRET = 'unit-test-secret-at-least-16-chars'

function env(overrides: Partial<Env> = {}): Env {
  return {
    USERNAME: 'owner',
    APPLE_HOST_ALLOWLIST: '',
    SESSION_TTL_SECONDS: '60',
    PASSWORD_BCRYPT: '',
    INSTALL_TOKEN_SECRET: SECRET,
    KV: {} as any,
    R2: {} as any,
    ASSETS: {} as any,
    ...overrides,
  } as Env
}

describe('asset id generation', () => {
  it('carries 256 bits of randomness in 43 base64url chars', () => {
    const id = generateAssetId()
    expect(ASSET_ID_BYTES).toBe(32)
    expect(id).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(Math.ceil((id.length * 6) / 8)).toBeGreaterThanOrEqual(32)
  })

  it('does not repeat across many draws', () => {
    const ids = new Set(Array.from({ length: 2000 }, () => generateAssetId()))
    expect(ids.size).toBe(2000)
  })

  it('encodes 256 random bits, more than twice a UUIDv4', () => {
    // A UUIDv4 carries 122 random bits in 36 chars (hyphens plus fixed version
    // and variant nibbles are not random). This id is 32 random bytes in 43.
    const id = generateAssetId()
    const bits = ASSET_ID_BYTES * 8
    expect(bits).toBe(256)
    expect(bits).toBeGreaterThan(122)
    expect(id.length).toBe(43)
    // No fixed structure: every character position varies across samples.
    const samples = Array.from({ length: 64 }, () => generateAssetId())
    for (let i = 0; i < id.length; i++) {
      expect(new Set(samples.map((s) => s[i])).size).toBeGreaterThan(1)
    }
  })
})

describe('link parsing', () => {
  it('round-trips a signed segment', async () => {
    const e = env()
    const id = generateAssetId()
    const segment = await buildLinkSegment(e, id, 1_700_000_000_000)
    const parsed = parseLinkSegment(segment)
    expect(parsed).not.toBeNull()
    expect(parsed!.assetId).toBe(id)
    expect(parsed!.expiresAt).toBe(1_700_000_000 + DEFAULT_LINK_TTL_SECONDS)
    expect(parsed!.signature).toHaveLength(22)
  })

  it('accepts a legacy bare UUID but nothing with a dot in it', () => {
    const legacy = '3f2a6c1e-8b4d-4a9f-9c2e-1d7b5a6f0c33'
    expect(parseLinkSegment(legacy)?.expiresAt).toBeNull()
    expect(parseLinkSegment('short')).toBeNull()
    expect(parseLinkSegment(`${legacy}.extra`)).toBeNull()
    expect(parseLinkSegment('../etc/passwd')).toBeNull()
    expect(parseLinkSegment(`${legacy}.x.y`)).toBeNull()
    expect(parseLinkSegment(`${legacy}.123.AAAA`)).toBeNull()
  })

  it('rejects an over-long or non-numeric expiry', () => {
    const legacy = '3f2a6c1e-8b4d-4a9f-9c2e-1d7b5a6f0c33'
    expect(parseLinkSegment(`${legacy}.9999999999999.${'a'.repeat(22)}`)).toBeNull()
    expect(parseLinkSegment(`${legacy}.abc.${'a'.repeat(22)}`)).toBeNull()
  })

  it('extracts the asset id from a composite path segment', () => {
    expect(subKeySuffix('abc.123.sig')).toBe('abc')
    expect(subKeySuffix('abc')).toBe('abc')
  })
})

describe('link verification', () => {
  it('accepts a fresh signature and rejects a forged one', async () => {
    const e = env()
    const id = generateAssetId()
    const segment = await buildLinkSegment(e, id, Date.now())
    const parsed = parseLinkSegment(segment)!
    expect((await verifyLink(e, parsed, Date.now())).ok).toBe(true)

    const forged = { ...parsed, signature: 'A'.repeat(22) }
    expect(await verifyLink(e, forged, Date.now())).toEqual({ ok: false, status: 404 })
  })

  it('rejects an expired link even with a valid signature', async () => {
    const e = env()
    const id = generateAssetId()
    const exp = Math.floor(Date.now() / 1000) - 1
    const parsed = { assetId: id, expiresAt: exp, signature: await signLink(e, id, exp) }
    expect(await verifyLink(e, parsed, Date.now())).toEqual({ ok: false, status: 404 })
  })

  it('rejects a link whose expiry was moved later', async () => {
    const e = env()
    const id = generateAssetId()
    const segment = await buildLinkSegment(e, id, Date.now())
    const parsed = parseLinkSegment(segment)!
    const extended = { ...parsed, expiresAt: parsed.expiresAt! + 3600 }
    expect(await verifyLink(e, extended, Date.now())).toEqual({ ok: false, status: 404 })
  })

  it('does not verify a signed link under a different secret', async () => {
    const id = generateAssetId()
    const segment = await buildLinkSegment(env(), id, Date.now())
    const parsed = parseLinkSegment(segment)!
    const other = env({ INSTALL_TOKEN_SECRET: 'a-completely-different-secret' })
    expect(await verifyLink(other, parsed, Date.now())).toEqual({ ok: false, status: 404 })
  })

  it('refuses signed links when no secret is configured', async () => {
    const id = generateAssetId()
    const segment = await buildLinkSegment(env(), id, Date.now())
    const parsed = parseLinkSegment(segment)!
    const unsignable = env({ INSTALL_TOKEN_SECRET: undefined })
    expect(await verifyLink(unsignable, parsed, Date.now())).toEqual({ ok: false, status: 404 })
  })

  it('treats a short secret as unset so weak keys are not silently used', () => {
    expect(linkSigningEnabled(env({ INSTALL_TOKEN_SECRET: 'short' }))).toBe(false)
    expect(linkSigningEnabled(env())).toBe(true)
  })
})

describe('link ttl', () => {
  it('defaults to 24h and clamps to 7 days', () => {
    expect(linkTtlSeconds(env())).toBe(DEFAULT_LINK_TTL_SECONDS)
    expect(linkTtlSeconds(env({ INSTALL_LINK_TTL_SECONDS: '3600' }))).toBe(3600)
    expect(linkTtlSeconds(env({ INSTALL_LINK_TTL_SECONDS: '999999999' }))).toBe(MAX_LINK_TTL_SECONDS)
    expect(linkTtlSeconds(env({ INSTALL_LINK_TTL_SECONDS: 'nope' }))).toBe(DEFAULT_LINK_TTL_SECONDS)
    expect(linkTtlSeconds(env({ INSTALL_LINK_TTL_SECONDS: '-5' }))).toBe(DEFAULT_LINK_TTL_SECONDS)
  })

  it('minted links never outlive the cap', async () => {
    const e = env({ INSTALL_LINK_TTL_SECONDS: '999999999' })
    const now = Date.now()
    const max = Math.floor(now / 1000) + MAX_LINK_TTL_SECONDS
    const parsed = parseLinkSegment(await buildLinkSegment(e, generateAssetId(), now))!
    expect(parsed.expiresAt).toBeLessThanOrEqual(max)
  })
})

describe('timingSafeEqual', () => {
  it('compares equal strings and rejects differing or differing-length ones', () => {
    expect(timingSafeEqual('abcdef', 'abcdef')).toBe(true)
    expect(timingSafeEqual('abcdef', 'abcdeg')).toBe(false)
    expect(timingSafeEqual('abcdef', 'abcde')).toBe(false)
  })
})
