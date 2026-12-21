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

function openDb() {
  if (_dbPromise) return _dbPromise
  _dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION)
    req.onupgradeneeded = (evt) => {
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
      resolve(req.result)
      // A late open after rejection must not block a future schema upgrade.
      if (_dbPromise !== pending) req.result.close()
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

async function putMeta(meta, initialize = false) {
  const db = await openDb()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_META, 'readwrite')
    const store = tx.objectStore(STORE_META)
    const record = { id: 'master', ...meta }
    const request = initialize ? store.add(record) : store.put(record)
    tx.oncomplete = () => resolve()
    tx.onabort = () => reject(request.error || tx.error)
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
  if (!meta?.exportedKey) throw new Error('无法读取旧版本的本地凭据密钥')
  _key = await importKey(meta.exportedKey)
}

async function initializeKey() {
  const meta = await getMeta()
  if (meta) {
    await restoreKey(meta)
    return true
  }

  const key = await generateAesKey()
  const rawKey = await exportKey(key)
  const salt = crypto.getRandomValues(new Uint8Array(16))
  const verifier = await encryptBytes(key, new TextEncoder().encode(VERIFIER_TEXT))

  try {
    await putMeta({ salt, verifierIv: verifier.iv, verifierCt: verifier.ct, exportedKey: rawKey }, true)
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
  const salt = crypto.getRandomValues(new Uint8Array(16))
  const key = await generateAesKey()
  const verifier = await encryptBytes(key, new TextEncoder().encode(VERIFIER_TEXT))
  const rawKey = await exportKey(key)
  await putMeta({
    salt,
    verifierIv: verifier.iv,
    verifierCt: verifier.ct,
    exportedKey: rawKey,
  })
  _key = key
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

export async function saveAppleAccount({ email, password, dsPersonId, passwordToken, region }, { signal } = {}) {
  const key = ensureKey()
  const data = JSON.stringify({ password, dsPersonId, passwordToken, region })
  const { iv, ct } = await encryptBytes(key, new TextEncoder().encode(data))
  const db = await openDb()
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted()
    const transaction = db.transaction(STORE_APPLE, 'readwrite')
    const abort = () => transaction.abort()
    signal?.addEventListener('abort', abort, { once: true })
    const cleanup = () => signal?.removeEventListener('abort', abort)
    const request = transaction.objectStore(STORE_APPLE).put({ email, iv, ct })
    // A failing individual put (quota, disk error) surfaces on the request and
    // does not always abort the transaction, which used to leave this promise
    // pending forever — and the caller then reported a successful save.
    request.onerror = () => {
      cleanup()
      reject(request.error || new Error('保存账号失败'))
    }
    transaction.oncomplete = () => {
      cleanup()
      resolve()
    }
    transaction.onabort = () => {
      cleanup()
      reject(signal?.reason || transaction.error || new Error('保存账号失败'))
    }
  })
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
          resolve({ email, ...JSON.parse(new TextDecoder().decode(pt)) })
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
      const req = txStore(db, STORE_APPLE, 'readonly').getAllKeys()
      req.onsuccess = () => resolve(req.result || [])
      req.onerror = () => reject(req.error)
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
    tx.oncomplete = () => resolve()
    tx.onabort = () => reject(tx.error)
  })
}
