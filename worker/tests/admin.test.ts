import bcrypt from 'bcryptjs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import worker from '../src/index'
import type { Env } from '../src/types'

vi.mock('../src/wisp', () => ({ handleWisp: vi.fn() }))

const site = 'https://worker.example.com'
const ctx = { waitUntil: vi.fn() } as unknown as ExecutionContext

function fixture() {
  const values = new Map<string, string>()
  const objects = new Map<string, number>()
  const kv = {
    get: vi.fn(async (key: string) => values.get(key) ?? null),
    put: vi.fn(async (key: string, value: string) => { values.set(key, value) }),
    delete: vi.fn(async (key: string) => { values.delete(key) }),
    list: vi.fn(async ({ prefix }: { prefix: string }) => ({
      keys: [...values.keys()].filter(key => key.startsWith(prefix)).map(name => ({ name })),
      list_complete: true,
    })),
  }
  const r2 = {
    list: vi.fn(async () => ({ objects: [...objects.values()].map(size => ({ size })), truncated: false })),
    delete: vi.fn(async (key: string) => { objects.delete(key) }),
    get: vi.fn(async (key: string) => objects.has(key)
      ? { size: objects.get(key), body: new Response('ipa').body }
      : null),
  }
  const env = {
    USERNAME: 'owner',
    PASSWORD_BCRYPT: bcrypt.hashSync('local password', 4),
    SESSION_TTL_SECONDS: '3600',
    INSTALL_TOKEN_SECRET: 'local mock secret for signing',
    INSTALL_LEGACY_LINKS: 'off',
    KV: kv,
    R2: r2,
  } as unknown as Env
  const request = (path: string, init?: RequestInit) => worker.fetch(new Request(site + path, init), env, ctx)
  const login = (password: unknown = 'local password', origin = site) => request('/auth/login', {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'owner', password }),
  })
  const authenticate = async () => ({ cookie: (await login()).headers.get('set-cookie')!.split(';')[0]! })
  return { request, login, authenticate, values, objects, kv, r2 }
}

afterEach(() => vi.useRealTimers())

describe('administrator routes', () => {
  it('rejects malformed credentials and cookies without an internal error', async () => {
    const { request, login, kv } = fixture()
    expect((await login({})).status).toBe(400)
    expect((await request('/auth/login', { method: 'POST', body: 'null' })).status).toBe(400)
    expect((await request('/auth/whoami', { headers: { cookie: 'sid=%' } })).status).toBe(401)
    expect(kv.put).not.toHaveBeenCalled()
  })

  it('recovers once the rolling rate limit expires', async () => {
    vi.useFakeTimers()
    const { login, values } = fixture()
    values.set('rl:login:unknown', 'null')
    for (let attempt = 0; attempt < 5; attempt++) expect((await login('wrong')).status).toBe(401)
    const limited = await login()
    expect(limited.status).toBe(429)
    expect(limited.headers.get('retry-after')).toBe('900')
    await vi.advanceTimersByTimeAsync(899_000)
    expect((await login()).headers.get('retry-after')).toBe('1')
    await vi.advanceTimersByTimeAsync(1000)
    expect((await login()).status).toBe(200)
  })

  it('checks origin, expires sessions and revokes them on logout', async () => {
    vi.useFakeTimers()
    const { request, login, authenticate, kv } = fixture()
    expect((await login('local password', site.replace('https', 'http'))).status).toBe(403)
    const headers = await authenticate()
    await vi.advanceTimersByTimeAsync(301_000)
    kv.put.mockClear()
    const identity = await request('/auth/whoami', { headers })
    expect(await identity.json()).toMatchObject({ authenticated: true, username: 'owner' })
    expect(identity.headers.get('cache-control')).toBe('no-store')
    expect(kv.put).not.toHaveBeenCalled()

    expect((await request('/auth/logout', {
      method: 'POST', headers: { ...headers, origin: 'https://other.example.com' },
    })).status).toBe(403)
    const logout = await request('/auth/logout', { method: 'POST', headers })
    expect(logout.headers.get('set-cookie')).toContain('Max-Age=0')
    expect((await request('/auth/whoami', { headers })).status).toBe(401)

    const expiring = await authenticate()
    await vi.advanceTimersByTimeAsync(3_600_000)
    expect((await request('/auth/whoami', { headers: expiring })).status).toBe(401)
  })
})

it('lists a legacy asset with a signed install link, serves OTA, and keeps failed deletions retryable', async () => {
  const { request, authenticate, values, objects, r2 } = fixture()
  const assetId = '12345678-1234-1234-1234-123456789abc'
  const r2Key = 'app/example.ipa'
  objects.set(r2Key, 3)
  values.set(`asset:${assetId}`, JSON.stringify({
    r2Key, title: 'A & B', version: '1', bundleId: 'com.example', size: 3,
    contentType: 'application/octet-stream', uploadedAt: Date.now(),
  }))
  const headers = await authenticate()
  const list = () => request('/r2/list', { headers })
  const data = await (await list()).json() as { assets: Array<{ linkSegment: string }> }
  const segment = data.assets[0]!.linkSegment
  expect(segment).toMatch(new RegExp(`^${assetId}\\.\\d+\\.`))
  const landing = await request(`/i/${segment}`)
  expect(landing.headers.get('content-security-policy')).toContain("default-src 'none'")
  expect(await landing.text()).toContain(encodeURIComponent(`${site}/m/${segment}.plist`))
  const manifest = await request(`/m/${segment}.plist`)
  expect(manifest.headers.has('content-security-policy')).toBe(false)
  const xml = await manifest.text()
  expect(xml).toContain(`${site}/d/${segment}.ipa`)
  expect(xml).toContain('A &amp; B')
  expect(await (await request(`/d/${segment}.ipa`)).text()).toBe('ipa')

  const remove = () => request(`/r2/object/${assetId}`, {
    method: 'DELETE', headers: { ...headers, 'X-Confirm-Delete': 'true' },
  })
  r2.delete.mockRejectedValueOnce(new Error('mock R2 outage'))
  expect((await remove()).status).toBe(502)
  expect(values.has(`asset:${assetId}`)).toBe(true)
  expect((await remove()).status).toBe(200)
  expect((await request(`/d/${segment}.ipa`)).status).toBe(404)
  expect(await (await list()).json()).toMatchObject({ assets: [], storage: { usedBytes: 0 } })
})
