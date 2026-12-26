import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ensureInitialized, saveAppleAccount } from '../utils/credentials.js'

// openDb() caches its connection for the whole module lifetime, so the failure
// paths below need a fresh module instance — hence a separate test file.
test('saveAppleAccount rejects instead of hanging when the write fails', async () => {
  const prior = globalThis.indexedDB
  const stores = {
    meta: new Map([['master', { id: 'master', exportedKey: new Uint8Array(16).fill(7) }]]),
    apple: new Map(),
  }
  let failMode = 'request'

  globalThis.indexedDB = {
    open() {
      const request = { result: { transaction } }
      queueMicrotask(() => request.onsuccess())
      return request
    },
  }

  function transaction(name) {
    const names = Array.isArray(name) ? name : [name]
    const tx = {
      oncomplete: () => {},
      onabort: () => {},
      objectStore: (storeName = names[0]) => ({
        get(key) {
          const request = { result: stores[storeName].get(key) }
          queueMicrotask(() => request.onsuccess())
          return request
        },
        getAll() {
          const request = { result: [...stores[storeName].values()] }
          queueMicrotask(() => request.onsuccess())
          return request
        },
        put() {
          const request = {}
          queueMicrotask(() => {
            // A quota failure lands on the request and, depending on the
            // browser, may never abort the transaction. Neither path may leave
            // the caller waiting forever.
            request.error = new DOMException('quota exceeded', 'QuotaExceededError')
            request.onerror({ target: request })
            if (failMode === 'abort') tx.onabort()
          })
          return request
        },
      }),
    }
    return tx
  }

  try {
    // The legacy-key migration write fails with the same quota error; init
    // must fall back to the old key instead of hanging or losing the meta.
    await ensureInitialized()
    assert.ok(stores.meta.get('master').exportedKey)
    for (const failure of ['request', 'abort']) {
      failMode = failure
      await assert.rejects(
        saveAppleAccount({ email: 'mock@example.com', password: 'synthetic', region: 'US' }),
        /quota exceeded/,
      )
    }
  } finally {
    if (prior === undefined) delete globalThis.indexedDB
    else globalThis.indexedDB = prior
  }
})
