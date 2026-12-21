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
    const entries = new Map(stores[name])
    let aborted = false
    const tx = {
      abort() {
        aborted = true
        queueMicrotask(() => tx.onabort?.())
      },
      objectStore: () => ({
        getAllKeys() {
          return request(() => hideListedKeys ? [] : [...entries.keys()], failList)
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
          return request(() => entries.set(record.email, record))
        },
      }),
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
      if (mode === 'readwrite') stores[name] = entries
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
