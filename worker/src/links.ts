// Public install-link capabilities for /i/, /m/ and /d/.
//
// A link is `https://<origin>/i/<assetId>.<expEpoch>.<sig>` where `sig` is an
// HMAC-SHA256 over `assetId|exp` truncated to 16 bytes (128 bits). The nonce
// alone already carries 128 bits of entropy, so the signature is not what makes
// the URL unguessable; it makes the expiry tamper-proof without a server-side
// lookup, which matters because /m/ and /d/ are hit by iOS installd that has no
// cookie and cannot reach anything else.
//
// Legacy links (`/i/<assetId>` with no signature) keep working: cutting them off
// would break already distributed install pages. They are only accepted while
// INSTALL_TOKEN_SECRET is unset or INSTALL_LEGACY_LINKS is not 'off', and always
// unused when the asset itself is gone. See REPORT-P1SEC.md for the trade-off.

import type { Env } from './types'

/** Signature covers assetId + expiry; bump when the covered fields change. */
const SIG_CONTEXT = 'ipatool-link-v1'
export const SIG_BYTES = 16
/** Random bytes behind a fresh asset id (base64url → 32 chars). */
export const ASSET_ID_BYTES = 32
/** Hard ceiling so a forged link cannot outlive the cleanup window forever. */
export const MAX_LINK_TTL_SECONDS = 7 * 24 * 3600
export const DEFAULT_LINK_TTL_SECONDS = 24 * 3600

// A fresh asset id: 256 random bits, base64url (no padding, no separators).
const ASSET_ID_RE = /^[A-Za-z0-9_-]{43}$/
// Legacy asset id: UUIDv4 as emitted by the previous crypto.randomUUID() path,
// plus the characters clients may still have lower/upper-cased. Deliberately
// strict so nothing containing '.' can ever be read as a signed id.
const LEGACY_ASSET_ID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/
const SIG_RE = /^[A-Za-z0-9_-]{22}$/

export interface ParsedLink {
  assetId: string
  /** null for legacy, unsigned links. */
  expiresAt: number | null
  signature: string | null
}

const encoder = new TextEncoder()

function bytesToBase64Url(bytes: Uint8Array): string {
  let bin = ''
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!)
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function base64UrlToBytes(s: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) return null
  const pad = s.length % 4 === 0 ? '' : '='.repeat(4 - (s.length % 4))
  try {
    const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + pad)
    const out = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
    return out
  } catch {
    return null
  }
}

/** 256-bit object id. Not a UUID so the whole 32-char string is entropy. */
export function generateAssetId(): string {
  return bytesToBase64Url(crypto.getRandomValues(new Uint8Array(ASSET_ID_BYTES)))
}

export function isWellFormedAssetId(id: string): boolean {
  return ASSET_ID_RE.test(id) || LEGACY_ASSET_ID_RE.test(id)
}

/** Constant-time compare; length mismatch is not secret here (fixed size). */
export function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

function linkSecret(env: Env): string | null {
  const secret = env.INSTALL_TOKEN_SECRET
  return secret && secret.length >= 16 ? secret : null
}

export function linkSigningEnabled(env: Env): boolean {
  return linkSecret(env) !== null
}

/** Link TTL from env, clamped. `INSTALL_LINK_TTL_SECONDS` is optional. */
export function linkTtlSeconds(env: Env): number {
  const raw = parseInt(env.INSTALL_LINK_TTL_SECONDS || '', 10)
  if (!isFinite(raw) || raw <= 0) return DEFAULT_LINK_TTL_SECONDS
  return Math.min(raw, MAX_LINK_TTL_SECONDS)
}

async function hmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign',
  ])
}

export async function signLink(env: Env, assetId: string, exp: number): Promise<string | null> {
  const secret = linkSecret(env)
  if (!secret) return null
  const key = await hmacKey(secret)
  const msg = `${SIG_CONTEXT}|${assetId}|${exp}`
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(msg)))
  return bytesToBase64Url(mac.slice(0, SIG_BYTES))
}

/**
 * Split a public path segment into asset id / expiry / signature.
 * Returns null for anything malformed — callers must answer that exactly like
 * an unknown asset so probing cannot distinguish "bad syntax" from "not found".
 */
export function parseLinkSegment(segment: string): ParsedLink | null {
  const parts = segment.split('.')
  if (parts.length === 1) {
    const assetId = parts[0]!
    return isWellFormedAssetId(assetId) ? { assetId, expiresAt: null, signature: null } : null
  }
  if (parts.length !== 3) return null
  const [assetId, expRaw, sig] = parts as [string, string, string]
  if (!isWellFormedAssetId(assetId)) return null
  if (!/^\d{1,12}$/.test(expRaw) || !SIG_RE.test(sig)) return null
  return { assetId, expiresAt: parseInt(expRaw, 10), signature: sig }
}

export type LinkCheck =
  | { ok: true; link: ParsedLink }
  /** 404: unknown/malformed/expired — all identical on the wire. */
  | { ok: false; status: 404 }

/**
 * Validate a parsed link: signature (when signed), then expiry.
 * A signed link is always rejected once expired, regardless of legacy settings,
 * because we minted it ourselves and know when it should die.
 */
export async function verifyLink(env: Env, link: ParsedLink, nowMs: number): Promise<LinkCheck> {
  if (link.expiresAt === null) {
    if (!legacyLinksEnabled(env)) return { ok: false, status: 404 }
    return { ok: true, link }
  }
  if (link.expiresAt * 1000 <= nowMs) return { ok: false, status: 404 }
  const expected = await signLink(env, link.assetId, link.expiresAt)
  if (!expected || !link.signature) {
    // Signed link but no secret to verify with: the deployment no longer trusts
    // its own links. Refuse rather than downgrade to public-by-knowledge.
    return { ok: false, status: 404 }
  }
  if (!timingSafeEqual(expected, link.signature)) return { ok: false, status: 404 }
  return { ok: true, link }
}

export function legacyLinksEnabled(env: Env): boolean {
  return (env.INSTALL_LEGACY_LINKS || '').toLowerCase() !== 'off'
}

/** `<assetId>.<exp>.<sig>`, or the bare asset id when signing is unavailable. */
export async function buildLinkSegment(env: Env, assetId: string, nowMs: number): Promise<string> {
  const exp = Math.floor(nowMs / 1000) + linkTtlSeconds(env)
  const sig = await signLink(env, assetId, exp)
  return sig ? `${assetId}.${exp}.${sig}` : assetId
}

/** `assetId` part of a KV key that may already carry a `.` suffix. */
export function subKeySuffix(segment: string): string {
  const dot = segment.indexOf('.')
  return dot < 0 ? segment : segment.slice(0, dot)
}
