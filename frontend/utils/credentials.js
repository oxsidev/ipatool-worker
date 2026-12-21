// IndexedDB + Web Crypto AES-GCM with an auto-generated key.
//
// Schema:
//   db: ipatool-creds, version 2
//     stores:
//       - meta:    { id: 'master', salt: Uint8Array, verifier: Uint8Array,
//                    exportedKey: Uint8Array }  // raw AES key bytes (v2)
//       - apple:   { email, ciphertext: Uint8Array, iv: Uint8Array }
//       - sessions:{ assetId, ... opaque blobs ... }
//
// v2 change: the AES-GCM key is auto-generated and its raw bytes are stored in
// IndexedDB so the user never needs to know a PIN.

const DB_NAME = 'ipatool-creds'
const DB_VERSION = 2
const STORE_META = 'meta'
const STORE_APPLE = 'apple'
const VERIFIER_TEXT = 'ipatool-master-verifier-v1'

let _key = null
let _dbPromise = null
let initialization
const loadedRecords = new WeakMap()
let persistenceRequested = false

function openDb() {
  if (_dbPromise) return _dbPromise
  _dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION)
    req.onupgradeneeded = () => {
      const db = req.result
      if (!db.objectStoreNames.contains(STORE_META)) {
        db.createObjectStore(STORE_META, { keyPath: 'id' })
      }
      if (!db.objectStoreNames.contains(STORE_APPLE)) {
        db.createObjectStore(STORE_APPLE, { keyPath: 'email' })
      }
      // v1→v2: no structural change, we just add exportedKey to existing meta
    }
    const fail = (error) => {
      clearTimeout(timer)
      reject(error)
    }
    const timer = setTimeout(() => fail(new Error('浏览器凭据存储打开超时')), 10_000)
    req.onblocked = () => fail(new Error('浏览器凭据存储被其他页面占用'))
    req.onsuccess = () => {
      clearTimeout(timer)
      const db = req.result
      // A late open after rejection must not block a future schema upgrade.
      if (_dbPromise !== pending) {
        db.close()
        return
      }
      const invalidate = () => {
        if (_dbPromise !== pending) return
        _dbPromise = null
        _key = null
      }
      db.onversionchange = () => {
        db.close()
        invalidate()
      }
      db.onclose = invalidate
      resolve(db)
    }
    req.onerror = () => fail(req.error)
  }).catch(error => {
    _dbPromise = null
    throw error
  })
  const pending = _dbPromise
  return pending
}

function txStore(db, name, mode) {
  return db.transaction(name, mode).objectStore(name)
}

async function getMeta() {
  const db = await openDb()
  return new Promise((resolve, reject) => {
    const req = txStore(db, STORE_META, 'readonly').get('master')
    req.onsuccess = () => resolve(req.result || null)
    req.onerror = () => reject(req.error)
  })
}

async function putMeta(meta) {
  const db = await openDb()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_META, 'readwrite')
    const store = tx.objectStore(STORE_META)
    const record = { id: 'master', ...meta }
    const request = store.add(record)
    tx.oncomplete = () => resolve()
    tx.onabort = () => reject(tx.error || request.error)
  })
}

// ── Key generation & persistence ──────────────────────────────────

async function generateAesKey() {
  return crypto.subtle.generateKey(
    { name: 'AES-GCM', length: 256 },
    true, // extractable so we can export
    ['encrypt', 'decrypt']
  )
}

async function exportKey(key) {
  const raw = await crypto.subtle.exportKey('raw', key)
  return new Uint8Array(raw)
}

async function importKey(rawBytes) {
  return crypto.subtle.importKey(
    'raw',
    rawBytes,
    { name: 'AES-GCM' },
    false,
    ['encrypt', 'decrypt']
  )
}

// ── Encryption helpers ────────────────────────────────────────────

async function encryptBytes(key, plaintext) {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plaintext)
  return { iv, ct: new Uint8Array(ct) }
}

async function decryptBytes(key, ct, iv) {
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ct)
  return new Uint8Array(pt)
}

// ── Public API ────────────────────────────────────────────────────

export async function isMasterPinSet() {
  const meta = await getMeta()
  return !!meta
}

export function isUnlocked() {
  return _key !== null
}

/**
 * Auto-initialize: on first visit, generate a random AES key and store it
 * in IndexedDB. On subsequent visits, restore the key from IndexedDB.
 * The user never sees or needs to remember anything.
 *
 * Returns true if the key is ready (always, unless something is very wrong).
 */
export async function ensureInitialized() {
  if (_key) return true
  initialization ||= initializeKey().finally(() => { initialization = null })
  return initialization
}

async function restoreKey(meta) {
  if (!meta?.exportedKey) throw new Error('无法读取本地凭据密钥')
  _key = await importKey(meta.exportedKey)
}

async function initializeKey() {
  const meta = await getMeta()
  if (meta) {
    await restoreKey(meta)
    return true
  }

  if ((await listAppleAccounts()).length) {
    // The metadata may have appeared while another tab initialized and saved.
    await restoreKey(await getMeta())
    return true
  }
  const key = await generateAesKey()
  const rawKey = await exportKey(key)
  const salt = crypto.getRandomValues(new Uint8Array(16))
  const verifier = await encryptBytes(key, new TextEncoder().encode(VERIFIER_TEXT))

  try {
    await putMeta({ salt, verifierIv: verifier.iv, verifierCt: verifier.ct, exportedKey: rawKey })
    _key = key
  } catch (error) {
    if (error?.name !== 'ConstraintError') throw error
    // Another tab initialized the store after our read.
    await restoreKey(await getMeta())
  }
  return true
}

// ── Legacy API kept for compat (no-ops / thin wrappers) ───────────

export async function setMasterPin(pin) {
  // Legacy — not needed in v2 but kept to avoid import errors
  if (typeof pin !== 'string' || pin.length < 4) throw new Error('PIN 至少 4 位')
  await ensureInitialized()
}

export async function autoGeneratePin() {
  // v2: just delegate to ensureInitialized
  await ensureInitialized()
}

export async function unlockMasterPin() {
  // v2: just restore from stored key
  await ensureInitialized()
}

export function lockMasterPin() {
  _key = null
}

function ensureKey() {
  if (!_key) throw new Error('密钥未初始化，请刷新页面')
  return _key
}

function sameBytes(expected, actual) {
  return expected instanceof Uint8Array && actual instanceof Uint8Array
    && expected.length === actual.length && expected.every((byte, index) => byte === actual[index])
}

function sameRecord(expected, actual) {
  return actual?.email === expected.email
    && sameBytes(expected.iv, actual.iv) && sameBytes(expected.ct, actual.ct)
}

export async function requestCredentialPersistence() {
  if (persistenceRequested) return
  persistenceRequested = true
  try {
    await globalThis.navigator?.storage?.persist?.()
  } catch {
    // Best-effort storage remains usable if permission is unavailable.
  }
}

export async function saveAppleAccount({ email, password, dsPersonId, passwordToken, region }, {
  signal, expected, createOnly = false,
} = {}) {
  if (typeof email !== 'string' || !email.trim() || typeof password !== 'string' || !password) {
    throw new Error('账号或密码为空，无法保存本地凭据')
  }
  const key = ensureKey()
  const data = JSON.stringify({ password, dsPersonId, passwordToken, region })
  const { iv, ct } = await encryptBytes(key, new TextEncoder().encode(data))
  const db = await openDb()
  if (key !== ensureKey()) throw new Error('本地凭据存储连接已变更，请重试')
  const record = { email, iv, ct }
  await new Promise((resolve, reject) => {
    signal?.throwIfAborted()
    const transaction = db.transaction(STORE_APPLE, 'readwrite')
    const store = transaction.objectStore(STORE_APPLE)
    const abort = () => transaction.abort()
    signal?.addEventListener('abort', abort, { once: true })
    const cleanup = () => signal?.removeEventListener('abort', abort)
    let failure

    const failRequest = (event) => {
      cleanup()
      reject(event.target?.error || new Error('保存账号失败'))
    }
    const failVerification = (message) => {
      failure = new Error(message)
      transaction.abort()
    }
    const write = () => {
      const request = store.put(record)
      request.onerror = failRequest
      request.onsuccess = () => {
        // Verify the exact encrypted payload in the same transaction so a
        // failed read-back rolls back the write and preserves the old row.
        const read = store.get(email)
        read.onerror = failRequest
        read.onsuccess = () => {
          if (!sameRecord(record, read.result)) failVerification('无法读回保存的本地账号')
        }
      }
    }

    transaction.oncomplete = () => {
      cleanup()
      resolve()
    }
    transaction.onabort = () => {
      cleanup()
      reject(signal?.reason || failure || transaction.error || new Error('保存账号失败'))
    }
    if (expected || createOnly) {
      const read = store.get(email)
      read.onerror = failRequest
      read.onsuccess = () => {
        const matches = createOnly ? !read.result : sameRecord(expected, read.result)
        if (!matches) {
          failVerification('本地账号已在其他操作中变更，请刷新后重试')
          return
        }
        write()
      }
    } else {
      write()
    }
  })
  void requestCredentialPersistence()
  return record
}

export async function updateAppleAccountSession(account, updates, { signal } = {}) {
  const expected = loadedRecords.get(account)
  if (!expected) throw new Error('无法确认本地账号当前记录，请刷新后重试')
  const updated = { ...account }
  for (const field of ['dsPersonId', 'passwordToken', 'region']) {
    if (updates[field]) updated[field] = updates[field]
  }
  const record = await saveAppleAccount(updated, { expected, signal })
  loadedRecords.set(updated, record)
  return updated
}

export async function loadAppleAccount(email) {
  const key = ensureKey()
  const db = await openDb()
  let timer
  try {
    return await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('浏览器凭据读取超时')), 10_000)
      const req = txStore(db, STORE_APPLE, 'readonly').get(email)
      req.onsuccess = async () => {
        if (!req.result) {
          resolve(null)
          return
        }
        try {
          const pt = await decryptBytes(key, req.result.ct, req.result.iv)
          const account = { ...JSON.parse(new TextDecoder().decode(pt)), email }
          loadedRecords.set(account, req.result)
          resolve(account)
        } catch (error) {
          reject(error)
        }
      }
      req.onerror = () => reject(req.error)
    })
  } finally {
    clearTimeout(timer)
  }
}

export async function listAppleAccounts() {
  const db = await openDb()
  let timer
  try {
    return await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('浏览器账号列表读取超时')), 10_000)
      const tx = db.transaction(STORE_APPLE, 'readonly')
      const store = tx.objectStore(STORE_APPLE)
      const keys = store.getAllKeys()
      const count = store.count()
      tx.oncomplete = () => {
        const emails = keys.result
        if (!Array.isArray(emails) || emails.length !== count.result
          || emails.some(email => typeof email !== 'string' || !email.trim())) {
          reject(new Error('本地账号记录与列表不一致'))
          return
        }
        resolve(emails)
      }
      keys.onerror = () => reject(keys.error)
      count.onerror = () => reject(count.error)
      tx.onabort = () => reject(tx.error || new Error('浏览器账号列表读取中断'))
    })
  } finally {
    clearTimeout(timer)
  }
}

export async function deleteAppleAccount(email) {
  const db = await openDb()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_APPLE, 'readwrite')
    tx.objectStore(STORE_APPLE).delete(email)
    tx.oncomplete = () => {
      console.info('[ipatool] 本地 Apple 账号删除已提交')
      resolve()
    }
    tx.onabort = () => {
      console.warn('[ipatool] 本地 Apple 账号删除失败')
      reject(tx.error || new Error('无法删除本地账号'))
    }
  })
}
