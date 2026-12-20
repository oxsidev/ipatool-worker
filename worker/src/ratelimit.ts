// Fixed-window rate limiting on KV.
//
// Used for the login endpoint (per client IP) and for brute-force attempts
// against public /i/, /m/, /d/ links (per client IP). KV is eventually
// consistent, so the counter can undercount across colocations; that is
// acceptable for slowing enumeration down, not for correctness. The window is
// short so a stale counter expires quickly.

import type { Env } from './types'

export interface RateLimitOptions {
  /** Stable scope name, e.g. 'login' or 'link-miss'. */
  scope: string
  /** Request identity, usually the client IP. */
  identity: string
  limit: number
  windowSeconds: number
  /** Injectable for tests. */
  now?: number
}

export interface RateLimitResult {
  allowed: boolean
  used: number
  limit: number
  /** Seconds until the current window resets. */
  retryAfter: number
}

function bucket(now: number, windowSeconds: number): number {
  return Math.floor(now / (windowSeconds * 1000))
}

export async function checkRateLimit(env: Env, opts: RateLimitOptions): Promise<RateLimitResult> {
  const now = opts.now ?? Date.now()
  const bucketId = bucket(now, opts.windowSeconds)
  const key = `rl:${opts.scope}:${opts.identity}:${bucketId}`
  const retryAfter = Math.max(
    1,
    Math.ceil((((bucketId + 1) * opts.windowSeconds * 1000) - now) / 1000)
  )

  try {
    const used = await env.KV.get(key)
    const next = (used ? parseInt(used, 10) || 0 : 0) + 1
    if (next > opts.limit) {
      return { allowed: false, used: next - 1, limit: opts.limit, retryAfter }
    }
    // expirationTtl keeps KV tidy without a cleanup job.
    await env.KV.put(key, String(next), { expirationTtl: Math.max(60, opts.windowSeconds * 2) })
    return { allowed: true, used: next, limit: opts.limit, retryAfter }
  } catch (err) {
    // Limiting is best-effort: a KV hiccup must not take the endpoints down.
    console.warn('rate limit unavailable:', err)
    return { allowed: true, used: 0, limit: opts.limit, retryAfter }
  }
}

/** Client identity for rate limiting. Same-origin Worker: CF-Connecting-IP. */
export function clientIdentity(req: Request): string {
  return (
    req.headers.get('cf-connecting-ip') ||
    (req.headers.get('x-forwarded-for') || '').split(',')[0]?.trim() ||
    'unknown'
  )
}
