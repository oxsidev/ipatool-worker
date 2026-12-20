import bcrypt from 'bcryptjs'
import type { Env, SessionData } from './types'
import { methodNotAllowed } from './http'
import { clientIdentity } from './ratelimit'

const SESSION_COOKIE = 'sid'
const RATELIMIT_WINDOW_SECONDS = 15 * 60
const RATELIMIT_MAX = 5
const SESSION_EPOCH_KEY = 'sess:epoch'
/**
 * A bcrypt digest of a throwaway string, cost 12 — the same cost as the real
 * secret. Compared against when the submitted username does not match, so a
 * wrong username costs exactly as much as a wrong password.
 */
const DUMMY_BCRYPT = '$2a$12$lhGXcusDUl6QjTshodOeguEaQG/aO5PIsFy8uuyg8a8KEv/Ai36Di'

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    ...init,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...init.headers,
    },
  })
}

function sessionTtl(env: Env): number {
  const v = parseInt(env.SESSION_TTL_SECONDS || '2592000', 10)
  return isFinite(v) && v > 0 ? Math.max(60, v) : 2592000
}

function randomToken(): string {
  // 64 hexadecimal characters
  const a = crypto.randomUUID().replace(/-/g, '')
  const b = crypto.randomUUID().replace(/-/g, '')
  return a + b
}

function parseCookie(header: string | null, name: string): string | null {
  if (!header) return null
  for (const part of header.split(';')) {
    const idx = part.indexOf('=')
    if (idx < 0) continue
    const key = part.slice(0, idx).trim()
    if (key === name) {
      try {
        return decodeURIComponent(part.slice(idx + 1).trim())
      } catch {
        return null
      }
    }
  }
  return null
}

export function getSessionId(req: Request): string | null {
  return parseCookie(req.headers.get('cookie'), SESSION_COOKIE)
}

async function sessionEpoch(env: Env): Promise<number> {
  const raw = await env.KV.get(SESSION_EPOCH_KEY)
  const epoch = Number(raw)
  return Number.isFinite(epoch) && epoch > 0 ? epoch : 0
}

export async function getSession(env: Env, req: Request): Promise<SessionData | null> {
  const sid = getSessionId(req)
  if (!sid) return null
  const raw = await env.KV.get(`sess:${sid}`)
  if (!raw) return null
  try {
    const data = JSON.parse(raw) as SessionData
    // The browser cookie has a fixed lifetime. A read must not rewrite a
    // session concurrently deleted by logout.
    if (!data || data.username !== env.USERNAME || !Number.isFinite(data.createdAt) ||
      Date.now() - data.createdAt >= sessionTtl(env) * 1000) return null
    // Logout cannot enumerate every sid a user ever held, so it advances a
    // global epoch instead; any session minted before it is dead. Same-user,
    // same-browser semantics: logging out logs out everywhere.
    const issued = Number(data.epoch)
    if ((Number.isFinite(issued) ? issued : 0) < await sessionEpoch(env)) return null
    return data
  } catch {
    return null
  }
}

function checkOrigin(req: Request): Response | null {
  const origin = req.headers.get('origin')
  if (!origin) return null
  return origin === new URL(req.url).origin
    ? null
    : jsonResponse({ error: 'cross-origin denied' }, { status: 403 })
}

export async function requireSession(env: Env, req: Request): Promise<SessionData | Response> {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    const denied = checkOrigin(req)
    if (denied) return denied
  }
  return (await getSession(env, req)) ?? jsonResponse({ error: 'unauthorized' }, { status: 401 })
}

async function checkRateLimit(env: Env, ip: string): Promise<{ allowed: boolean; retryAfter: number }> {
  const key = `login:${ip}`
  const now = Math.floor(Date.now() / 1000)
  const raw = await env.KV.get(`rl:${key}`)
  let entries: number[] = []
  if (raw) {
    try {
      const parsed: unknown = JSON.parse(raw)
      if (Array.isArray(parsed)) entries = parsed.filter(Number.isFinite)
    } catch {
      entries = []
    }
  }
  // Drop entries outside the rolling window.
  entries = entries.filter((t) => t <= now && now - t < RATELIMIT_WINDOW_SECONDS).sort((a, b) => a - b)
  if (entries.length >= RATELIMIT_MAX) {
    const oldest = entries[0]!
    const retryAfter = RATELIMIT_WINDOW_SECONDS - (now - oldest)
    return { allowed: false, retryAfter }
  }
  entries.push(now)
  await env.KV.put(`rl:${key}`, JSON.stringify(entries), {
    expirationTtl: RATELIMIT_WINDOW_SECONDS,
  })
  return { allowed: true, retryAfter: 0 }
}

export async function handleLogin(req: Request, env: Env): Promise<Response> {
  if (req.method !== 'POST') return methodNotAllowed('POST')
  const denied = checkOrigin(req)
  if (denied) return denied

  let body: { username?: unknown; password?: unknown } | null
  try {
    body = await req.json()
  } catch {
    return jsonResponse({ error: 'invalid json' }, { status: 400 })
  }

  const username = typeof body?.username === 'string' ? body.username.trim() : ''
  const password = typeof body?.password === 'string' ? body.password : ''
  if (!username || !password) {
    return jsonResponse({ error: 'missing credentials' }, { status: 400 })
  }
  if (!env.PASSWORD_BCRYPT) {
    return jsonResponse(
      { error: 'server not configured: PASSWORD_BCRYPT secret missing' },
      { status: 500 }
    )
  }
  const rl = await checkRateLimit(env, clientIdentity(req))
  if (!rl.allowed) {
    return jsonResponse(
      { error: 'rate limited', retryAfter: rl.retryAfter },
      { status: 429, headers: { 'retry-after': String(rl.retryAfter) } },
    )
  }
  if (username !== env.USERNAME) {
    // Same cost as the real check: a fast rejection here would let an attacker
    // enumerate the admin username by timing alone.
    await bcrypt.compare(password, DUMMY_BCRYPT)
    return jsonResponse({ error: 'invalid credentials' }, { status: 401 })
  }

  const ok = await bcrypt.compare(password, env.PASSWORD_BCRYPT)
  if (!ok) {
    return jsonResponse({ error: 'invalid credentials' }, { status: 401 })
  }

  const sid = randomToken()
  const session: SessionData = {
    username,
    createdAt: Date.now(),
    lastSeenAt: Date.now(),
    epoch: await sessionEpoch(env),
  }
  await env.KV.put(`sess:${sid}`, JSON.stringify(session), {
    expirationTtl: sessionTtl(env),
  })

  const cookie = [
    `${SESSION_COOKIE}=${sid}`,
    'Path=/',
    'HttpOnly',
    'Secure',
    'SameSite=Lax',
    `Max-Age=${sessionTtl(env)}`,
  ].join('; ')

  return jsonResponse(
    { ok: true, username },
    {
      headers: {
        'set-cookie': cookie,
      },
    }
  )
}

export async function handleLogout(req: Request, env: Env): Promise<Response> {
  if (req.method !== 'POST') return methodNotAllowed('POST')
  const denied = checkOrigin(req)
  if (denied) return denied
  const sid = getSessionId(req)
  if (sid) {
    await env.KV.delete(`sess:${sid}`)
    // The presented sid is gone; the epoch bump also invalidates any other
    // session for this admin (another browser, a copied cookie) instead of
    // leaving it valid for the full 30-day TTL.
    await env.KV.put(SESSION_EPOCH_KEY, String(Date.now()))
  }
  const cookie = [
    `${SESSION_COOKIE}=`,
    'Path=/',
    'HttpOnly',
    'Secure',
    'SameSite=Lax',
    'Max-Age=0',
  ].join('; ')
  return jsonResponse({ ok: true }, { headers: { 'set-cookie': cookie } })
}

export async function handleWhoami(req: Request, env: Env): Promise<Response> {
  if (req.method !== 'GET' && req.method !== 'HEAD') return methodNotAllowed('GET, HEAD')
  const session = await getSession(env, req)
  if (req.method === 'HEAD') {
    return new Response(null, { status: session ? 200 : 401, headers: { 'cache-control': 'no-store' } })
  }
  if (!session) {
    return jsonResponse({ authenticated: false }, { status: 401 })
  }
  return jsonResponse({
    authenticated: true,
    username: session.username,
    createdAt: session.createdAt,
  })
}
