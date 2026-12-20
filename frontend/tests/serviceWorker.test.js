import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'

test('the CSP-compatible app entry registers the service worker and the shell stays current online', async () => {
  const [html, entry, serviceWorker] = await Promise.all(
    ['index.html', 'main.js', 'public/service-worker.js'].map(file => readFile(new URL('../' + file, import.meta.url), 'utf8')),
  )
  assert.doesNotMatch(html, /<script\b(?![^>]*\bsrc=)[^>]*>/i)
  assert.match(entry, /navigator\.serviceWorker\.register\('\/service-worker\.js'\)/)
  const handlers = {}
  const origin = 'https://worker.example.com'
  const networkShell = { ok: true, type: 'basic', clone() { return this } }
  const offlineShell = {}
  let online = true
  const saved = new Map()
  runInNewContext(serviceWorker, {
    URL, Response, location: { origin },
    self: { addEventListener(name, callback) { handlers[name] = callback } },
    fetch: async () => {
      if (!online) throw new Error('offline')
      return networkShell
    },
    caches: {
      open: async () => ({ put: async (key, response) => saved.set(key, response) }),
      match: async path => path === '/' ? offlineShell : undefined,
    },
  })
  function intercepted(path, mode = 'navigate') {
    let result
    handlers.fetch({
      request: { url: origin + path, method: 'GET', mode },
      respondWith(response) { result = response },
    })
    return result
  }
  assert.equal(await intercepted('/'), networkShell)
  assert.equal(saved.get('/'), networkShell)
  online = false
  assert.equal(await intercepted('/'), offlineShell)
  for (const path of ['/healthz', '/api/webdav', '/auth/whoami', '/i/asset', '/m/asset.plist', '/d/asset.ipa']) {
    assert.equal(intercepted(path), undefined)
  }
})
