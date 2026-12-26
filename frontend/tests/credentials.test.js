import assert from 'node:assert/strict'
import { test } from 'node:test'
import { useAppleAccountManager } from '../composables/useAppleAccountManager.js'
import { backupAccounts } from '../utils/accountBackup.js'
import { ensureInitialized, isUnlocked, listAppleAccounts, loadAppleAccount, lockMasterPin, saveAppleAccount, setMasterPin } from '../utils/credentials.js'

test('credential initialization shares a committed key and preserves legacy or corrupt records', async () => {
  const prior = globalThis.indexedDB
  const stores = { meta: new Map(), apple: new Map() }
  let adds = 0
  let failList = false
  let hideListedKeys = false
  let hideReadBack = false
  globalThis.indexedDB = {
    open() {
      const request = { result: { transaction } }
      queueMicrotask(() => request.onsuccess())
      return request
    },
  }

  function transaction(name, mode) {
    const names = Array.isArray(name) ? name : [name]
    const copies = Object.fromEntries(names.map(storeName => [storeName, new Map(stores[storeName])]))
    let aborted = false
    const tx = {
      abort() {
        aborted = true
        queueMicrotask(() => tx.onabort?.())
      },
      objectStore: (storeName = names[0]) => {
        const entries = copies[storeName]
        return {
          getAllKeys() {
            return request(() => hideListedKeys ? [] : [...entries.keys()], failList)
          },
          getAll() {
            return request(() => [...entries.values()])
          },
          count() {
            return request(() => entries.size)
          },
          get(key) {
            return request(() => hideReadBack && mode === 'readwrite' ? undefined : entries.get(key))
          },
          add(record) {
            adds++
            if (entries.has(record.id)) {
              tx.error = new DOMException('already present', 'ConstraintError')
              tx.abort()
              return {}
            }
            return request(() => entries.set(record.id, record))
          },
          put(record) {
            return request(() => entries.set(record.id ?? record.email, record))
          },
        }
      },
    }
    function request(read, fail) {
      const result = {}
      queueMicrotask(() => {
        if (aborted) return
        if (fail) {
          result.error = new Error('test read failure')
          result.onerror()
          tx.abort()
        } else {
          result.result = read()
          result.onsuccess?.()
        }
      })
      return result
    }
    setImmediate(() => {
      if (aborted) return
      if (mode === 'readwrite') for (const storeName of names) stores[storeName] = copies[storeName]
      tx.oncomplete?.()
    })
    return tx
  }

  try {
    await Promise.all([ensureInitialized(), ensureInitialized()])
    assert.equal(adds, 1)
    const account = { email: 'mock@example.com', password: 'synthetic', region: 'US' }
    await saveAppleAccount(account)
    hideReadBack = true
    try {
      await assert.rejects(saveAppleAccount({ ...account, password: 'replacement' }), /无法读回/)
    } finally {
      hideReadBack = false
    }
    assert.deepEqual(await loadAppleAccount(account.email), account)
    await assert.rejects(saveAppleAccount({ ...account, password: 'replacement' }, { createOnly: true }), /已在其他操作中变更/)
    await setMasterPin('1234')
    const { iv, ct } = stores.apple.get(account.email)
    const meta = stores.meta.get('master')
    // v3: no raw key bytes beside the ciphertext, and the stored CryptoKey
    // cannot be exported back out of IndexedDB.
    assert.equal(meta.exportedKey, undefined)
    assert.equal(meta.cryptoKey.extractable, false)
    await assert.rejects(crypto.subtle.exportKey('raw', meta.cryptoKey))
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, meta.cryptoKey, ct)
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

    const corrupt = { email: 'corrupt@example.com', iv, ct: new Uint8Array(16) }
    stores.apple.set(corrupt.email, corrupt)
    await assert.rejects(loadAppleAccount(corrupt.email))
    assert.equal(stores.apple.get(corrupt.email), corrupt)
    assert.deepEqual(await loadAppleAccount(account.email), account)

    const manager = useAppleAccountManager()
    await manager.refreshState()
    assert.deepEqual(manager.accounts.value, [account.email, corrupt.email])
    const initialAccount = await manager.getAccountCredentials(account.email)
    const refreshed = await manager.updateAccountCredentials(account.email, { passwordToken: 'mock-token' }, { account: initialAccount })
    assert.deepEqual(await loadAppleAccount(account.email), refreshed)
    await assert.rejects(manager.updateAccountCredentials(account.email, { passwordToken: 'stale' }, { account: initialAccount }),
      /已在其他操作中变更/)
    assert.equal((await loadAppleAccount(account.email)).passwordToken, 'mock-token')
    stores.apple.delete(account.email)
    await assert.rejects(manager.updateAccountCredentials(account.email, { passwordToken: 'stale' }, { account: refreshed }),
      /已在其他操作中变更/)
    assert.equal(stores.apple.has(account.email), false)
    await saveAppleAccount(account)

    hideListedKeys = true
    await assert.rejects(listAppleAccounts(), /记录与列表不一致/)
    hideListedKeys = false
    failList = true
    await assert.rejects(manager.refreshAccounts())
    assert.match(manager.readError.value, /无法读取本地账号列表/)
    assert.deepEqual(manager.accounts.value, [account.email, corrupt.email])
    await assert.rejects(manager.getAccountCredentials(corrupt.email), /无法读取或解密/)
    failList = false
    await manager.refreshAccounts()
    assert.equal(manager.readError.value, '')

    stores.meta.delete('master')
    lockMasterPin()
    await assert.rejects(ensureInitialized())
    assert.equal(stores.meta.has('master'), false)
    assert.equal(stores.apple.has(account.email), true)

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

test('persistent storage permission failures are harmless and requested once per page', async () => {
  const { requestCredentialPersistence } = await import('../utils/credentials.js?persistence')
  const previousNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  let persistCalls = 0
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { storage: { async persist() {
      persistCalls++
      throw new Error('permission denied')
    } } },
  })
  try {
    await requestCredentialPersistence()
    await requestCredentialPersistence()
    assert.equal(persistCalls, 1)
  } finally {
    if (previousNavigator) Object.defineProperty(globalThis, 'navigator', previousNavigator)
    else delete globalThis.navigator
  }
})

// Minimal multi-store fake IndexedDB for the v2 → v3 key migration tests.
// Each test imports a fresh credentials module (query suffix) because the
// module caches its connection and key for the page lifetime.
function installFakeIndexedDb(stores) {
  const prior = globalThis.indexedDB
  globalThis.indexedDB = {
    open() {
      const request = { result: { transaction } }
      queueMicrotask(() => request.onsuccess())
      return request
    },
  }
  function transaction(name, mode) {
    const names = Array.isArray(name) ? name : [name]
    const copies = Object.fromEntries(names.map(storeName => [storeName, new Map(stores[storeName])]))
    let aborted = false
    const tx = {
      abort() {
        aborted = true
        queueMicrotask(() => tx.onabort?.())
      },
      objectStore: (storeName = names[0]) => {
        const entries = copies[storeName]
        const request = (read) => {
          const result = {}
          queueMicrotask(() => {
            if (aborted) return
            result.result = read()
            result.onsuccess?.()
          })
          return result
        }
        return {
          get: key => request(() => entries.get(key)),
          getAll: () => request(() => [...entries.values()]),
          getAllKeys: () => request(() => [...entries.keys()]),
          count: () => request(() => entries.size),
          add: record => request(() => entries.set(record.id, record)),
          put: record => request(() => entries.set(record.id ?? record.email, record)),
          delete: key => request(() => entries.delete(key)),
        }
      },
    }
    setImmediate(() => {
      if (aborted) return
      if (mode === 'readwrite') for (const storeName of names) stores[storeName] = copies[storeName]
      tx.oncomplete?.()
    })
    return tx
  }
  return () => {
    if (prior === undefined) delete globalThis.indexedDB
    else globalThis.indexedDB = prior
  }
}

async function legacyStores(records) {
  const rawKey = crypto.getRandomValues(new Uint8Array(32))
  const key = await crypto.subtle.importKey('raw', rawKey, 'AES-GCM', false, ['encrypt', 'decrypt'])
  const encrypt = async (plaintext) => {
    const iv = crypto.getRandomValues(new Uint8Array(12))
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plaintext))
    return { iv, ct }
  }
  const verifier = await encrypt(new TextEncoder().encode('ipatool-master-verifier-v1'))
  const apple = new Map()
  for (const [email, data] of Object.entries(records)) {
    apple.set(email, { email, ...await encrypt(new TextEncoder().encode(JSON.stringify(data))) })
  }
  return {
    rawKey,
    stores: {
      meta: new Map([['master', {
        id: 'master', salt: new Uint8Array(16),
        verifierIv: verifier.iv, verifierCt: verifier.ct, exportedKey: rawKey,
      }]]),
      apple,
    },
  }
}

test('legacy raw key migrates to a non-extractable CryptoKey with re-encryption', async () => {
  const account = { password: 'synthetic', region: 'GB' }
  const { rawKey, stores } = await legacyStores({ 'mock@example.com': account })
  const restore = installFakeIndexedDb(stores)
  try {
    const creds = await import('../utils/credentials.js?legacy-migration')
    await creds.ensureInitialized()
    const meta = stores.meta.get('master')
    assert.equal(meta.exportedKey, undefined)
    assert.equal(meta.keyVersion, 3)
    assert.equal(meta.cryptoKey.extractable, false)
    await assert.rejects(crypto.subtle.exportKey('raw', meta.cryptoKey))
    assert.deepEqual(await creds.loadAppleAccount('mock@example.com'), { ...account, email: 'mock@example.com' })
    // A previously copied raw key no longer decrypts the stored record.
    const oldKey = await crypto.subtle.importKey('raw', rawKey, 'AES-GCM', false, ['decrypt'])
    const { iv, ct } = stores.apple.get('mock@example.com')
    await assert.rejects(crypto.subtle.decrypt({ name: 'AES-GCM', iv }, oldKey, ct))
    // Re-initializing from the migrated meta keeps the account readable.
    creds.lockMasterPin()
    await creds.ensureInitialized()
    assert.deepEqual(await creds.loadAppleAccount('mock@example.com'), { ...account, email: 'mock@example.com' })
  } finally {
    restore()
  }
})

test('migration aborts without touching stored data when a record is corrupt', async () => {
  const account = { password: 'synthetic', region: 'US' }
  const { stores } = await legacyStores({ 'mock@example.com': account })
  const corrupt = { email: 'corrupt@example.com', iv: new Uint8Array(12), ct: new Uint8Array(16) }
  stores.apple.set(corrupt.email, corrupt)
  const legacyMeta = stores.meta.get('master')
  const legacyRecord = stores.apple.get('mock@example.com')
  const restore = installFakeIndexedDb(stores)
  try {
    const creds = await import('../utils/credentials.js?legacy-corrupt')
    await creds.ensureInitialized()
    // Nothing was rewritten: legacy meta and records are exactly as before,
    // the good account still loads on the old key, the corrupt one is kept.
    assert.equal(stores.meta.get('master'), legacyMeta)
    assert.equal(stores.apple.get('mock@example.com'), legacyRecord)
    assert.equal(stores.apple.get(corrupt.email), corrupt)
    assert.deepEqual(await creds.loadAppleAccount('mock@example.com'), { ...account, email: 'mock@example.com' })
    await assert.rejects(creds.loadAppleAccount(corrupt.email))
  } finally {
    restore()
  }
})
