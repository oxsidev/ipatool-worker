import { DOMParser } from '@xmldom/xmldom'
import { afterEach, describe, expect, it, vi } from 'vitest'
import worker from '../src/index'
import { handleWebDav } from '../src/webdav'
import {
  accountFilename, backupAccounts, decryptAccount, encryptAccount, importAccounts, listBackups,
  parseBackup, previewRestore,
} from '../../frontend/utils/accountBackup.js'
import { createDav, davDefaults } from '../../frontend/utils/webdav.js'

vi.mock('../src/wisp', () => ({ handleWisp: vi.fn() }))

afterEach(() => vi.unstubAllGlobals())

const proxyUrl = 'https://worker.example.com/api/webdav'
const destination = 'https://dav.example.com/dav'
const auth = 'Basic ' + btoa('alone:test-password')
const master = 'test master password'
const first = { email: 'a@example.com', password: 'apple-a', region: 'US' }
const second = { email: 'b@example.com', password: 'apple-b', region: 'CN' }
const max = 256 * 1024

function proxyRequest(url, method = 'GET', body) {
  return new Request(proxyUrl, {
    method: 'POST',
    headers: { 'x-dav-url': url, 'x-dav-method': method, 'x-dav-authorization': auth },
    body,
    ...(body instanceof ReadableStream ? { duplex: 'half' } : {}),
  })
}

function mkcolParent(path) {
  const parts = path.replace(/\/$/, '').split('/')
  parts.pop()
  return parts.join('/') + '/'
}

function stream(...lengths) {
  return new ReadableStream({
    start(controller) {
      for (const length of lengths) controller.enqueue(new Uint8Array(length))
      controller.close()
    },
  })
}

describe('account backup format', () => {
  it('round trips only credentials, with independently randomized salt and IV', async () => {
    const file = await encryptAccount({ ...first, dsPersonId: 'private-id', passwordToken: 'private-token' }, master)
    const other = await encryptAccount(first, master)
    expect(file.salt).not.toBe(other.salt)
    expect(file.iv).not.toBe(other.iv)
    expect(JSON.stringify(file)).not.toContain(first.password)
    expect(await decryptAccount(parseBackup(JSON.stringify(file)), master)).toEqual(first)
    await expect(decryptAccount(file, 'wrong password')).rejects.toThrow('主密码错误')
    await expect(decryptAccount({ ...file, region: 'JP' }, master)).rejects.toThrow('备份文件损坏')
  })

  it('rejects malformed or unknown formats', async () => {
    const file = await encryptAccount(first, master)
    expect(() => parseBackup('{')).toThrow('备份文件损坏')
    expect(() => parseBackup(JSON.stringify({ ...file, iv: 'bad' }))).toThrow('备份文件损坏')
    expect(() => parseBackup(JSON.stringify({ ...file, version: 2 }))).toThrow('不支持此备份版本')
  })

  it.each([
    ['..a+tag%/x@example.com', ' cn ', 'CN-a-tag-x.json'],
    ['@example.com', '../../US', 'ZZ-account.json'],
    ['...@example.com', undefined, 'ZZ-account.json'],
    ['CON@example.com', 'hk', 'HK-CON.json'],
  ])('sanitizes %s in region %s', (email, region, expected) => {
    expect(accountFilename(email, region)).toBe(expected)
  })

  it('assigns collision suffixes and reuses an existing suffixed backup', async () => {
    const other = { ...first, email: 'a@other.example' }
    const files = new Map([['US-a-2.json', '{"unrelated":true}']])
    const dav = {
      ensureDirectory: vi.fn(),
      list: async () => [...files.keys()],
      get: async name => files.get(name),
      put: vi.fn(async (name, file) => { files.set(name, JSON.stringify(file)) }),
    }
    const load = email => email === first.email ? first : other
    const results = await backupAccounts([first.email, other.email], load, dav, master)
    expect(results.map(result => result.name)).toEqual(['US-a.json', 'US-a-3.json'])
    const original = files.get('US-a.json')
    const previous = files.get('US-a-3.json')
    files.delete('US-a-2.json')
    expect(await backupAccounts([other.email], load, dav, master)).toMatchObject([
      { ok: true, name: 'US-a-3.json' },
    ])
    expect(files.get('US-a.json')).toBe(original)
    expect(files.get('US-a-3.json')).not.toBe(previous)
    expect(files.size).toBe(2)
  })

  it.each([
    [[], 'US-a-10.json'],
    [['US-a.json', 'US-a-2.json'], 'US-a-12.json'],
  ])('stops after ten rejected conditional creates with occupied names %j', async (names, lastName) => {
    const put = vi.fn(async (_name, _file, { createOnly }) => {
      expect(createOnly).toBe(true)
      return false
    })
    const dav = {
      ensureDirectory: vi.fn(),
      list: async () => names,
      get: async () => '{"unrelated":true}',
      put,
    }

    expect(await backupAccounts([first.email], () => first, dav, master)).toEqual([
      { email: first.email, ok: false, message: 'WebDAV 连续 10 次拒绝创建备份文件（HTTP 412）' },
    ])
    expect(put).toHaveBeenCalledTimes(10)
    expect(put.mock.lastCall[0]).toBe(lastName)
  })

  it('continues past missing passwords and failed writes', async () => {
    const put = vi.fn().mockRejectedValueOnce(new Error('PUT failed'))
    const missing = 'missing@example.com'
    const result = await backupAccounts([first.email, missing, second.email],
      async email => [first, second].find(account => account.email === email),
      { ensureDirectory: vi.fn(), list: async () => [], put }, master)
    expect(result.map(item => item.ok)).toEqual([false, false, true])
    expect(result[1].message).toContain('缺少密码')
    expect(put).toHaveBeenCalledTimes(2)
    expect(put.mock.calls[0][0]).toBe('US-a.json')
    expect(put.mock.calls[1][0]).toBe(accountFilename(second.email, second.region))
  })
})

describe('WebDAV proxy', () => {
  it('requires an administrator session', async () => {
    const response = await worker.fetch(proxyRequest(destination), {}, {})
    expect(response.status).toBe(401)
  })

  it.each([
    'http://dav.example.com/dav', 'https://127.0.0.1/', 'https://10.1.1.1/',
    'https://192.168.3.4/', 'https://169.254.169.254/', 'https://0x7f000001/',
    'https://[::1]/', 'https://[fe80::1]/', 'https://[::ffff:10.1.1.1]/',
    'https://198.51.100.1/', 'https://dav.example.com/path?', 'https://dav.example.com/path#',
    'https://user:pass@dav.example.com/',
  ])('rejects %s before fetching', async url => {
    const fetch = vi.fn()
    expect((await handleWebDav(proxyRequest(url), fetch)).status).toBe(400)
    expect(fetch).not.toHaveBeenCalled()
  })

  it('refuses redirects and does not expose upstream headers or error bodies', async () => {
    const fetch = vi.fn(async () => new Response('sensitive', {
      status: 302, headers: { location: 'https://other.example.com/', 'set-cookie': 'upstream=1' },
    }))
    const response = await handleWebDav(proxyRequest(destination), fetch)
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(fetch.mock.calls[0][1].redirect).toBe('manual')
    expect(response.status).toBe(502)
    expect(response.headers.has('location')).toBe(false)
    expect(response.headers.has('set-cookie')).toBe(false)
    expect(await response.text()).not.toContain('sensitive')
  })

  it('passes through only the upstream statuses the client interprets', async () => {
    const fetch = vi.fn(async () => new Response('ok', { status: 203 }))
    expect((await handleWebDav(proxyRequest(destination), fetch)).status).toBe(502)
  })

  it('enforces the maximum on streamed requests and responses', async () => {
    const fetch = vi.fn(async () => new Response(stream(max, 1)))
    expect((await handleWebDav(proxyRequest(destination, 'PUT', stream(max, 1)), fetch)).status).toBe(413)
    expect(fetch).not.toHaveBeenCalled()
    expect((await handleWebDav(proxyRequest(destination), fetch)).status).toBe(413)

    const atLimit = vi.fn(async () => new Response(stream(max)))
    const ok = await handleWebDav(proxyRequest(destination, 'PUT', stream(max)), atLimit)
    expect(ok.status).toBe(200)
    expect((await ok.arrayBuffer()).byteLength).toBe(max)
  })
})

it('backs up and selectively restores through a Folder-style DAV class 1 mock', async () => {
  const directories = new Set(['/dav/', '/dav/ipatool/'])
  const files = new Map()
  const upstream = vi.fn(async (url, init) => {
    expect([...init.headers.keys()].every(name => ['authorization', 'depth', 'content-type', 'if-none-match'].includes(name))).toBe(true)
    if (init.headers.get('authorization') !== auth) return new Response('private error', { status: 401 })
    const path = url.pathname
    if (init.method === 'MKCOL') {
      // RFC 4918: 405 for an existing collection, and also for a missing parent.
      if (directories.has(path) || !directories.has(mkcolParent(path))) return new Response(null, { status: 405 })
      directories.add(path)
      return new Response(null, { status: 201 })
    }
    if (init.method === 'PROPFIND') {
      if (!directories.has(path)) return new Response(null, { status: 404 })
      const hrefs = [path]
      if (init.headers.get('depth') === '1') {
        hrefs.push(...[...files.keys()].map((file, i) => i % 2
          ? new URL(destination).origin + file
          : file.replace('acct-', '%61cct-')))
      }
      return new Response(`<?xml version="1.0"?><D:multistatus xmlns:D="DAV:">${hrefs.map(href =>
        `<D:response><D:href>${href}</D:href><D:propstat><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`,
      ).join('')}</D:multistatus>`, { status: 207, headers: { dav: '1' } })
    }
    if (init.method === 'PUT') {
      if (!directories.has(path.slice(0, path.lastIndexOf('/') + 1))) return new Response(null, { status: 409 })
      if (files.has(path) && init.headers.get('if-none-match') === '*') return new Response(null, { status: 412 })
      files.set(path, new TextDecoder().decode(init.body))
      return new Response(null, { status: 201 })
    }
    if (init.method === 'GET') return new Response(files.get(path) || null, { status: files.has(path) ? 200 : 404 })
    return new Response(null, { status: 405 })
  })
  vi.stubGlobal('fetch', upstream)
  const session = { username: 'owner', createdAt: Date.now(), lastSeenAt: Date.now() }
  const env = { USERNAME: 'owner', KV: { get: async key => key === 'sess:test-admin' ? JSON.stringify(session) : null } }
  const request = (path, init) => worker.fetch(new Request(new URL(path, proxyUrl), {
    ...init, headers: { ...init.headers, cookie: 'sid=test-admin' },
  }), env, {})
  const config = { url: destination, username: 'alone', password: 'test-password', directory: 'ipatool/账 户' }
  const dav = createDav(config, request, DOMParser)
  await expect(createDav({ ...config, password: 'incorrect' }, request, DOMParser).test()).rejects.toThrow('鉴权失败')
  expect((await dav.test()).pathname).toBe('/dav/ipatool/')
  await expect(dav.list()).rejects.toThrow('WebDAV 备份目录不存在')
  const expired = createDav(config, (path, init) => worker.fetch(new Request(new URL(path, proxyUrl), init), env, {}), DOMParser)
  await expect(expired.test()).rejects.toThrow('管理员会话已过期')
  const accounts = new Map([[first.email, first], [second.email, second]])
  const results = await backupAccounts([...accounts.keys()], email => accounts.get(email), dav, master)
  expect(results.every(result => result.ok)).toBe(true)
  expect(files.size).toBe(2)

  const folder = '/dav/ipatool/' + encodeURIComponent('账 户') + '/'
  expect(await dav.put('US-a.json', {}, { createOnly: true })).toBe(false)
  const legacy = 'acct-08168cd80dfd534ab0f10af10f1303fe00af2d43ab5c1432360d137f8197e17a.json'
  files.set(folder + legacy, JSON.stringify(await encryptAccount(first, master)))
  files.set(folder + 'US-unrelated.json', '{}')
  files.set(folder + 'US-other.txt', files.get(folder + legacy))
  files.set(folder + 'notes.json', files.get(folder + legacy))

  const records = await listBackups(dav)
  expect(records.map(record => [record.file.email, record.file.region])).toEqual([[first.email, 'US'], [second.email, 'CN'], [first.email, 'US']])
  const legacyPreview = await previewRestore(records, new Set([legacy]), master)
  expect(legacyPreview).toEqual({ entries: [first], failures: [] })
  expect(records.every(record => Number.isFinite(Date.parse(record.file.updatedAt)))).toBe(true)
  const selected = new Set([accountFilename(second.email, second.region)])
  const wrong = await previewRestore(records, selected, 'wrong password')
  expect(wrong.entries).toEqual([])
  expect(wrong.failures.map(result => result.email)).toEqual([second.email])
  const preview = await previewRestore(records, selected, master)
  expect(preview.failures).toEqual([])
  const local = new Map([[first.email, { password: 'keep existing' }]])
  const save = vi.fn(async account => local.set(account.email, account))
  expect(await importAccounts(preview.entries, save)).toMatchObject([{ email: second.email, ok: true }])
  expect(save).toHaveBeenCalledTimes(1)
  expect(local.get(first.email)).toEqual({ password: 'keep existing' })
  expect(local.get(second.email)).toEqual(second)
})

describe('WebDAV directory creation', () => {
  const credentials = { url: destination, username: 'alone', password: 'test-password' }

  function davRequest(routes) {
    const seen = []
    const request = async (path, init) => {
      const method = init.headers['x-dav-method']
      const { pathname } = new URL(init.headers['x-dav-url'])
      seen.push(`${method} ${pathname}`)
      return routes(method, pathname)
    }
    return { seen, request }
  }

  it('fails the backup when MKCOL cannot create the folder', async () => {
    // 405 covers an existing collection and a missing parent alike, so a 405 on
    // a folder that does not exist means the configured path is unusable.
    const { seen, request } = davRequest(method => new Response(null, { status: method === 'MKCOL' ? 405 : 404 }))
    const dav = createDav({ ...davDefaults, ...credentials, directory: 'ipatool/accounts' }, request)
    await expect(dav.ensureDirectory()).rejects.toThrow('WebDAV MKCOL 失败（HTTP 405）')
    expect(seen).toEqual([
      'MKCOL /dav/ipatool/',
      'PROPFIND /dav/ipatool/',
    ])
  })

  it('accepts a folder a concurrent client created, and an existing parent', async () => {
    const { seen, request } = davRequest((method, path) => {
      if (method === 'PROPFIND') return new Response(null, { status: path.includes('ipatool') ? 207 : 404 })
      return new Response(null, { status: 405 })
    })
    const dav = createDav({ ...davDefaults, ...credentials, directory: 'ipatool/accounts' }, request)
    await expect(dav.ensureDirectory()).resolves.toBeUndefined()
    expect(seen).toEqual([
      'MKCOL /dav/ipatool/',
      'PROPFIND /dav/ipatool/',
      'MKCOL /dav/ipatool/accounts/',
      'PROPFIND /dav/ipatool/accounts/',
    ])
  })

  it('creates a fresh directory tree level by level', async () => {
    const existing = new Set(['/dav/'])
    const { request } = davRequest((method, path) => {
      if (method === 'PROPFIND') return new Response(null, { status: existing.has(path) ? 207 : 404 })
      if (method === 'MKCOL') {
        const parent = path.replace(/[^/]+\/$/, '')
        if (existing.has(path) || !existing.has(parent)) return new Response(null, { status: 405 })
        existing.add(path)
        return new Response(null, { status: 201 })
      }
      return new Response(null, { status: 405 })
    })
    const dav = createDav({ ...davDefaults, ...credentials, directory: 'ipatool/accounts' }, request)
    await expect(dav.ensureDirectory()).resolves.toBeUndefined()
    expect([...existing]).toEqual(['/dav/', '/dav/ipatool/', '/dav/ipatool/accounts/'])
  })
})

describe('local credential writes', () => {
  // Minimal IndexedDB transaction model. A write either commits (request
  // onsuccess, then transaction oncomplete) or fails (request onerror, then
  // transaction onerror/onabort) with the write rolled back.
  function fakeTransaction() {
    const state = { fail: false }
    const stores = { apple: new Map(), meta: new Map() }
    const transaction = (name = 'apple') => {
      const store = stores[name]
      const tx = {}
      const fail = state.fail
      state.fail = false
      tx.objectStore = () => ({
        put(record) {
          const req = {}
          if (fail) {
            tx.error = new Error('quota exceeded')
            queueMicrotask(() => { req.onerror?.(); tx.onerror?.(); tx.onabort?.() })
            return req
          }
          store.set(name === 'meta' ? record.id : record.email, record)
          queueMicrotask(() => {
            req.onsuccess?.()
            // A transaction only completes if the caller listens for it;
            // a bare request write settles on its own.
            if (tx.oncomplete || tx.onerror || tx.onabort) queueMicrotask(() => tx.oncomplete?.())
          })
          return req
        },
        get(id) {
          const req = { result: store.get(id) }
          queueMicrotask(() => req.onsuccess?.())
          return req
        },
      })
      return tx
    }
    const indexedDb = {
      open: () => {
        const request = { result: { transaction, objectStoreNames: { contains: name => name in stores } } }
        queueMicrotask(() => request.onsuccess?.())
        return request
      },
    }
    return { stores, state, transaction, indexedDb }
  }

  it('reports a write rolled back after its request succeeded', async () => {
    const db = fakeTransaction()
    const save = ({ email }) => {
      const tx = db.transaction('apple')
      return new Promise((resolve, reject) => {
        const req = tx.objectStore().put({ email })
        // Request-level success is not a commit: the transaction can still abort.
        req.onsuccess = () => { db.state.fail = true; queueMicrotask(() => tx.onabort()) }
        req.onerror = () => reject(req.error)
        tx.oncomplete = () => resolve()
        tx.onerror = () => reject(tx.error)
        tx.onabort = () => reject(tx.error)
      })
    }
    const results = await importAccounts([{ email: 'e@example.com', password: 'x', region: 'US' }], save)
    expect(results).toEqual([{ email: 'e@example.com', ok: false, message: '写入本地凭据失败' }])
  })
})
