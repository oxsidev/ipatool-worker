import bcrypt from 'bcryptjs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import worker, { AccountBackupWriter } from '../src/index'
import type { Env } from '../src/types'

vi.mock('../src/wisp', () => ({ handleWisp: vi.fn() }))

const site = 'https://worker.example.com'
const ctx = { waitUntil: vi.fn() } as unknown as ExecutionContext

function fixture() {
  const values = new Map<string, string>()
  const objects = new Map<string, number>()
  const metadata = new Map<string, unknown>()
  const kv = {
    get: vi.fn(async (key: string) => values.get(key) ?? null),
    put: vi.fn(async (key: string, value: string, options?: { metadata?: unknown }) => {
      values.set(key, value)
      metadata.set(key, options?.metadata)
    }),
    delete: vi.fn(async (key: string) => { values.delete(key) }),
    list: vi.fn(async ({ prefix }: { prefix: string }): Promise<{
      keys: { name: string; metadata: unknown }[]; list_complete: boolean; cursor?: string
    }> => ({
      keys: [...values.keys()].filter(key => key.startsWith(prefix)).map(name => ({ name, metadata: metadata.get(name) })),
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
  const owners = new Map<string, string>()
  const writer = new AccountBackupWriter({ storage: {
    get: async (keys: string | string[]) => typeof keys === 'string'
      ? owners.get(keys)
      : new Map(keys.filter(key => owners.has(key)).map(key => [key, owners.get(key)])),
    put: async (key: string, value: string) => { owners.set(key, value) },
    delete: async (key: string) => owners.delete(key),
  } } as unknown as DurableObjectState, env)
  env.ACCOUNT_BACKUP_WRITER = {
    idFromName: () => ({}),
    get: () => writer,
  } as unknown as DurableObjectNamespace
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

it('keeps listing when one asset record is corrupt and withholds links for unfinished uploads', async () => {
  const { request, authenticate, values, objects } = fixture()
  const goodId = '12345678-1234-1234-1234-123456789abc'
  const pendingId = '22345678-1234-1234-1234-123456789abc'
  objects.set('app/example.ipa', 3)
  values.set(`asset:${goodId}`, JSON.stringify({
    r2Key: 'app/example.ipa', title: 'A', version: '1', bundleId: 'com.example', size: 3,
    contentType: 'application/octet-stream', uploadedAt: Date.now(),
  }))
  values.set(`asset:${pendingId}`, JSON.stringify({
    r2Key: 'app/pending.ipa', title: 'B', version: '1', bundleId: 'com.example', size: 3,
    status: 'uploading', uploadedAt: Date.now(),
  }))
  values.set('asset:corrupt', '{not json')
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const headers = await authenticate()
  const res = await request('/r2/list', { headers })
  expect(res.status).toBe(200)
  const data = await res.json() as { assets: Array<{ assetId: string; linkSegment: string | null }> }
  const ids = data.assets.map(asset => asset.assetId).sort()
  expect(ids).toEqual([goodId, pendingId])
  expect(data.assets.find(asset => asset.assetId === goodId)!.linkSegment).toMatch(/^/)
  expect(data.assets.find(asset => asset.assetId === pendingId)!.linkSegment).toBeNull()
  expect(warn).toHaveBeenCalledWith('Unreadable asset records:', 1)
  warn.mockRestore()
})

describe('administrator session and export regressions', () => {
  it('exports an existing IPA as a redirect to a signed download link', async () => {
    const { request, authenticate, values, objects } = fixture()
    const assetId = '12345678-1234-1234-1234-123456789abc'
    objects.set('app/example.ipa', 3)
    values.set(`asset:${assetId}`, JSON.stringify({
      r2Key: 'app/example.ipa', title: 'A', version: '1', bundleId: 'com.example', size: 3,
      contentType: 'application/octet-stream', uploadedAt: Date.now(),
    }))
    const headers = await authenticate()
    const exported = await request(`/r2/export/${assetId}`, { headers })
    expect(exported.status).toBe(302)
    expect(exported.headers.get('location')).toMatch(new RegExp(`^${site}/d/${assetId}\\.\\d+\\.`))
    expect(exported.headers.get('cache-control')).toBe('no-store')
    // The redirect target must actually serve the IPA to a cookieless client.
    const follow = await request(new URL(exported.headers.get('location')!).pathname)
    expect(follow.status).toBe(200)
    expect(await follow.text()).toBe('ipa')
    expect((await request('/r2/export/deadbeef', { headers })).status).toBe(404)
  })

  it('revokes every session for the admin on logout, not just the presented cookie', async () => {
    const { request, authenticate } = fixture()
    const first = await authenticate()
    const second = await authenticate()
    expect(first.cookie).not.toBe(second.cookie)
    expect((await request('/auth/whoami', { headers: second })).status).toBe(200)
    const logout = await request('/auth/logout', { method: 'POST', headers: first })
    expect(logout.status).toBe(200)
    // The session that was never presented is dead too: a copied cookie must not
    // outlive the logout for the rest of its 30-day TTL.
    expect((await request('/auth/whoami', { headers: second })).status).toBe(401)
  })

  it('still issues a working session after a logout', async () => {
    const { request, authenticate } = fixture()
    const first = await authenticate()
    await request('/auth/logout', { method: 'POST', headers: first })
    const fresh = await authenticate()
    expect((await request('/auth/whoami', { headers: fresh })).status).toBe(200)
  })
})

it('limits archive requests to one page and resumes with the opaque cursor', async () => {
  const { request, authenticate, values, kv } = fixture()
  values.set('asset:one', JSON.stringify({ r2Key: 'one.ipa', size: 15 }))
  kv.list.mockResolvedValueOnce({
    keys: [], list_complete: false, ...{ cursor: 'next+page=' },
  })
  const headers = await authenticate()
  const first = await request('/r2/list', { headers })
  expect(await first.json()).toMatchObject({ assets: [], nextCursor: 'next+page=' })
  expect(kv.list).toHaveBeenLastCalledWith({ prefix: 'asset:', limit: 100, cursor: undefined })
  const second = await request('/r2/list?cursor=next%2Bpage%3D', { headers })
  expect(await second.json()).toMatchObject({ assets: [{ assetId: 'one' }], nextCursor: null })
  expect(kv.list).toHaveBeenLastCalledWith({ prefix: 'asset:', limit: 100, cursor: 'next+page=' })
})

describe('KV account backups', () => {
  const path = '/api/account-backups'
  const prefix = 'account-backup:'
  const backup = (email: string) => ({
    format: 'ipatool-account', version: 1, email, region: 'US',
    updatedAt: '2026-12-21T00:00:00.000Z',
    salt: btoa('s'.repeat(16)), iv: btoa('i'.repeat(12)), ciphertext: btoa('c'.repeat(32)),
  })

  it('requires a session for list, write, read and delete', async () => {
    const { request, kv } = fixture()
    for (const [method, target] of [
      ['GET', path], ['PUT', path], ['GET', path + '/backup'], ['DELETE', path + '/backup'],
    ]) {
      expect((await request(target, { method })).status).toBe(401)
    }
    expect(kv.list).not.toHaveBeenCalled()
    expect(kv.put).not.toHaveBeenCalled()
    expect(kv.delete).not.toHaveBeenCalled()
  })

  it('writes direct, collision-safe keys and lists metadata using the dedicated prefix', async () => {
    const { request, authenticate, values, kv } = fixture()
    const headers = { ...await authenticate(), origin: site, 'content-type': 'application/json' }
    const first = backup('a+b@example.com')
    const second = backup('a-b@another.example')
    const put = (file: unknown) => request(path, { method: 'PUT', headers, body: JSON.stringify(file) })
    values.set('unrelated-key', 'unrelated-value')

    const responses = await Promise.all([put(first), put(second)])
    const [a, b] = await Promise.all(responses.map(async response => {
      expect(response.status).toBe(201)
      return await response.json() as { name: string }
    }))
    expect(a.name).toBe('US-a-b.json')
    expect(b.name).toBe('US-a-b-2.json')
    expect(JSON.parse(values.get(prefix + a.name)!)).toEqual(first)
    expect(JSON.parse(values.get(prefix + b.name)!)).toEqual(second)
    expect(await (await put(backup('a-b@third.example'))).json()).toEqual({ name: 'US-a-b-3.json' })
    expect(await (await put(first)).json()).toEqual(a)
    expect(kv.list).not.toHaveBeenCalled()

    const page = await request(path, { headers })
    expect(page.headers.get('cache-control')).toBe('no-store')
    const { ciphertext, salt, iv, ...meta } = first
    expect(await page.json()).toMatchObject({
      records: expect.arrayContaining([{ name: a.name, file: meta }]), cursor: null,
    })
    expect(kv.list).toHaveBeenCalledTimes(1)
    expect(kv.list).toHaveBeenCalledWith({ prefix, limit: 100, cursor: undefined })

    const target = path + '/' + a.name
    expect(await (await request(target, { headers })).json()).toEqual(first)
    expect((await request(target, { method: 'DELETE', headers })).status).toBe(204)
    expect((await request(target, { headers })).status).toBe(404)
    expect(await (await put(second)).json()).toEqual(b)
    const overlap = backup('a-b-2@example.com')
    expect(await (await put(overlap)).json()).toEqual({ name: 'US-a-b-2-2.json' })
    expect(JSON.parse(values.get(prefix + b.name)!)).toEqual(second)
    expect(kv.list).toHaveBeenCalledTimes(1)
    expect(values.get('unrelated-key')).toBe('unrelated-value')
  })

  it('bounds collision lookups and preserves unregistered keys', async () => {
    const { request, authenticate, values, kv } = fixture()
    const headers = { ...await authenticate(), origin: site, 'content-type': 'application/json' }
    const keys = Array.from({ length: 32 }, (_, i) =>
      prefix + (i === 0 ? 'US-full.json' : `US-full-${i + 1}.json`))
    for (const key of keys) values.set(key, 'existing')
    const legacy = 'US-full-' + 'a'.repeat(64) + '.json'
    values.set(prefix + legacy, 'legacy')
    expect((await request(path + '/' + legacy, { method: 'DELETE', headers })).status).toBe(204)
    expect(kv.delete).not.toHaveBeenCalled()
    kv.get.mockClear()
    kv.put.mockClear()
    const response = await request(path, {
      method: 'PUT', headers, body: JSON.stringify(backup('full@example.com')),
    })
    expect(response.status).toBe(409)
    expect(kv.get.mock.calls.filter(([key]) => key.startsWith(prefix))).toEqual(keys.map(key => [key]))
    expect(kv.put).not.toHaveBeenCalled()
    expect(kv.list).not.toHaveBeenCalled()
    expect(values.get(prefix + legacy)).toBe('legacy')
    for (const key of keys) expect(values.get(key)).toBe('existing')
  })

  it('returns a cursor even when a KV page is empty', async () => {
    const { request, authenticate, kv } = fixture()
    const headers = await authenticate()
    kv.list.mockResolvedValueOnce({ keys: [], list_complete: false, cursor: 'next==' })
    expect(await (await request(path, { headers })).json()).toEqual({ records: [], cursor: 'next==' })
    expect(await (await request(path + '?cursor=next%3D%3D', { headers })).json()).toEqual({
      records: [], cursor: null,
    })
    expect(kv.list).toHaveBeenCalledTimes(2)
    expect(kv.list).toHaveBeenLastCalledWith({ prefix, limit: 100, cursor: 'next==' })
  })

  it('rejects invalid keys, unexpected fields, invalid envelopes and oversized requests', async () => {
    const { request, authenticate, kv } = fixture()
    const headers = { ...await authenticate(), origin: site, 'content-type': 'application/json' }
    kv.put.mockClear()
    for (const name of ['unrelated-key', 'nested/backup', '%2e%2e%2fsession', 'session%3aid', 'US-' + 'a'.repeat(124) + '.json']) {
      expect((await request(path + '/' + name, { method: 'DELETE', headers })).status).toBe(400)
    }
    expect(kv.delete).not.toHaveBeenCalled()
    const file = backup('test@example.com')
    for (const body of [
      'null', '[{}]', '{bad-json', JSON.stringify({ ...file, password: 'unexpected' }),
      JSON.stringify({ ...file, region: '../US' }), JSON.stringify({ ...file, email: 'invalid' }),
      JSON.stringify({ ...file, updatedAt: '2026-02-31T00:00:00.000Z' }),
      JSON.stringify({ ...file, iv: 'bad' }),
    ]) {
      expect((await request(path, { method: 'PUT', headers, body })).status).toBe(400)
    }
    const body = JSON.stringify({ ...file, ciphertext: 'x'.repeat(16 * 1024) })
    expect((await request(path, { method: 'PUT', headers, body })).status).toBe(413)
    expect(kv.put).not.toHaveBeenCalled()
  })
})
