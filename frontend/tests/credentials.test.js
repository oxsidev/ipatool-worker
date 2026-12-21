import assert from 'node:assert/strict'
import { test } from 'node:test'
import { backupAccounts } from '../utils/accountBackup.js'
import { ensureInitialized, isUnlocked, loadAppleAccount, lockMasterPin, saveAppleAccount } from '../utils/credentials.js'

test('credential initialization shares a committed key and preserves legacy or corrupt records', async () => {
  const prior = globalThis.indexedDB
  const stores = { meta: new Map(), apple: new Map() }
  let adds = 0
  globalThis.indexedDB = {
    open() {
      const request = { result: { transaction } }
      queueMicrotask(() => request.onsuccess())
      return request
    },
  }

  function transaction(name) {
    const entries = stores[name]
    const tx = {
      oncomplete: () => {},
      onabort: () => {},
      objectStore: () => ({
        get(key) {
          const request = { result: entries.get(key) }
          queueMicrotask(() => request.onsuccess())
          return request
        },
        add(record) {
          adds++
          const request = {}
          queueMicrotask(() => {
            if (entries.has(record.id)) {
              request.error = new DOMException('already present', 'ConstraintError')
              tx.onabort()
            } else {
              entries.set(record.id, record)
              tx.oncomplete()
            }
          })
          return request
        },
        put(record) {
          const request = {}
          queueMicrotask(() => {
            entries.set(record.email, record)
            tx.oncomplete()
          })
          return request
        },
      }),
    }
    return tx
  }

  try {
    await Promise.all([ensureInitialized(), ensureInitialized()])
    assert.equal(adds, 1)
    const account = { email: 'mock@example.com', password: 'synthetic', region: 'US' }
    await saveAppleAccount(account)
    const { iv, ct } = stores.apple.get(account.email)
    const rawKey = stores.meta.get('master').exportedKey
    const key = await crypto.subtle.importKey('raw', rawKey, 'AES-GCM', false, ['decrypt'])
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ct)
    assert.deepEqual(JSON.parse(new TextDecoder().decode(plain)), { password: 'synthetic', region: 'US' })
    lockMasterPin()
    await ensureInitialized()
    assert.deepEqual(await loadAppleAccount(account.email), account)
    const files = new Map()
    const dav = {
      async ensureDirectory() {},
      async list() { return [...files.keys()] },
      async put(name, file) { files.set(name, file) },
    }
    const backups = await backupAccounts([account.email], loadAppleAccount, dav, 'synthetic-master')
    assert.equal(backups[0].ok, true)
    assert.equal(files.size, 1)
    assert.equal(adds, 1)

    for (const meta of [{ id: 'master' }, { id: 'master', exportedKey: new Uint8Array(1) }]) {
      stores.meta.set('master', meta)
      lockMasterPin()
      await assert.rejects(ensureInitialized())
      assert.equal(isUnlocked(), false)
      assert.equal(stores.meta.get('master'), meta)
      assert.equal(stores.apple.has(account.email), true)
      assert.equal(adds, 1)
    }
  } finally {
    if (prior === undefined) delete globalThis.indexedDB
    else globalThis.indexedDB = prior
  }
})
