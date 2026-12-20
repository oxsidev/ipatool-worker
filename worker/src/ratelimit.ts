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

  // A missing client IP must never collapse every caller into one counter:
  // that turns five anonymous requests into a global outage of the endpoint.
  // Without an identity there is nothing to count per client, so the window is
  // skipped for this request only (still logs, still best-effort).
  if (!opts.identity) {
    return { allowed: true, used: 0, limit: opts.limit, retryAfter }
  }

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

/**
 * Client identity for rate limiting. CF-Connecting-IP is set by the edge and
 * cannot be spoofed by the client. X-Forwarded-For is a client-supplied header
 * on a Worker, so it is only honoured when it looks like the edge already
 * rewrote it; otherwise this returns '' and the caller's window is skipped
 * rather than shared with every other caller.
 */
export function clientIdentity(req: Request): string {
  const direct = req.headers.get('cf-connecting-ip')
  if (direct) return direct.trim()
  const forwarded = (req.headers.get('x-forwarded-for') || '').split(',')[0]?.trim()
  // A real proxy appends its own view of the peer; a bare X-Forwarded-For that
  // the client typed itself is not an identity we can bucket on.
  return req.headers.get('x-real-ip') ? forwarded || '' : ''
}
