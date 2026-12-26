// IndexedDB + Web Crypto AES-GCM with an auto-generated key.
//
// Schema:
//   db: ipatool-creds, version 2
//     stores:
//       - meta:    { id: 'master', keyVersion: 3, salt: Uint8Array,
//                    verifierIv/verifierCt: Uint8Array,
//                    cryptoKey: CryptoKey }  // non-extractable (v3)
//       - apple:   { email, ct: Uint8Array, iv: Uint8Array }
//
// The user never needs to know a PIN. v2 stored the raw AES key bytes
// (exportedKey) in the same database as the ciphertext, so anyone who could
// read the IndexedDB contents could decrypt every saved Apple credential
// offline. v3 stores a non-extractable CryptoKey object instead: the key
// material cannot be read back out of IndexedDB, only used through Web
// Crypto by this origin. A legacy v2 record is migrated on first load by
// rotating to a fresh non-extractable key and re-encrypting every record in
// one transaction; until that transaction commits the legacy record is left
// untouched, so a failed migration simply retries on the next load with the
// saved credentials still readable.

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
      // Record-shape changes (v2 exportedKey → v3 cryptoKey) need no schema
      // bump; keeping version 2 also lets an older build still open the DB.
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
    false, // non-extractable: key material can never be read back out
    ['encrypt', 'decrypt']
  )
}

function isUsableCryptoKey(key) {
  return !!key && typeof key === 'object'
    && key.algorithm?.name === 'AES-GCM'
    && Array.isArray(key.usages)
    && key.usages.includes('encrypt') && key.usages.includes('decrypt')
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

async function getAllAppleRecords() {
  const db = await openDb()
  return new Promise((resolve, reject) => {
    const req = txStore(db, STORE_APPLE, 'readonly').getAll()
    req.onsuccess = () => resolve(req.result || [])
    req.onerror = () => reject(req.error)
  })
}

// Atomically swap the legacy meta + records for the rotated ones, but only
// if nothing changed since the snapshot was read (another tab may have
// migrated, saved, or deleted in between). Resolves false on a concurrent
// change, leaving the stored data exactly as it was.
async function commitKeyMigration(snapshotMeta, snapshotRecords, newMeta, newRecords) {
  const db = await openDb()
  return new Promise((resolve, reject) => {
    const tx = db.transaction([STORE_META, STORE_APPLE], 'readwrite')
    let changed = false
    let failure
    const metaRequest = tx.objectStore(STORE_META).get('master')
    const appleRequest = tx.objectStore(STORE_APPLE).getAll()
    let pending = 2
    const checkAndWrite = () => {
      if (--pending) return
      const currentMeta = metaRequest.result
      const currentRecords = appleRequest.result || []
      const sameMeta = snapshotMeta.exportedKey
        ? sameBytes(snapshotMeta.exportedKey, currentMeta?.exportedKey)
        : isUsableCryptoKey(currentMeta?.cryptoKey) && !currentMeta?.exportedKey
      const byEmail = new Map(currentRecords.map(record => [record.email, record]))
      const sameRecords = currentRecords.length === snapshotRecords.length
        && snapshotRecords.every(record => sameRecord(record, byEmail.get(record.email)))
      if (!sameMeta || !sameRecords) {
        changed = true
        tx.abort()
        return
      }
      for (const request of [
        tx.objectStore(STORE_META).put({ id: 'master', ...newMeta }),
        ...newRecords.map(record => tx.objectStore(STORE_APPLE).put(record)),
      ]) {
        // Reject on the request error itself: a quota failure may never
        // abort the transaction, and the caller must not hang. Without
        // preventDefault the transaction still aborts, so nothing commits.
        request.onerror = (event) => {
          failure = event.target?.error || new Error('本地凭据密钥迁移失败')
          reject(failure)
        }
      }
    }
    metaRequest.onsuccess = checkAndWrite
    appleRequest.onsuccess = checkAndWrite
    metaRequest.onerror = (event) => { failure = event.target?.error; reject(failure) }
    appleRequest.onerror = (event) => { failure = event.target?.error; reject(failure) }
    tx.oncomplete = () => (failure ? reject(failure) : resolve(true))
    tx.onabort = () => (changed ? resolve(false) : reject(failure || tx.error || new Error('本地凭据密钥迁移失败')))
  })
}

// v2 → v3: rotate the raw-bytes key to a fresh non-extractable CryptoKey and
// re-encrypt every saved credential under it, so a previously copied
// exportedKey becomes useless. Any failure before the atomic commit keeps
// the legacy meta untouched and this session running on the old key; the
// migration retries on the next load. Saved credentials are never dropped:
// a record that does not decrypt under the old key aborts the migration
// instead of being carried over undecryptable under the new one.
async function migrateLegacyKey(meta) {
  const oldKey = meta.exportedKey ? await importKey(meta.exportedKey) : meta.cryptoKey
  try {
    const records = await getAllAppleRecords()
    if (meta.verifierCt && meta.verifierIv) {
      const verifier = await decryptBytes(oldKey, meta.verifierCt, meta.verifierIv)
      if (new TextDecoder().decode(verifier) !== VERIFIER_TEXT) {
        throw new Error('本地凭据校验失败')
      }
    }
    const plaintexts = []
    for (const record of records) {
      plaintexts.push(await decryptBytes(oldKey, record.ct, record.iv))
    }
    const newKey = await generateAesKey()
    const newRecords = []
    for (const [index, record] of records.entries()) {
      const { iv, ct } = await encryptBytes(newKey, plaintexts[index])
      // Verify the round-trip in memory before anything is written.
      if (!sameBytes(plaintexts[index], await decryptBytes(newKey, ct, iv))) {
        throw new Error('本地凭据重加密校验失败')
      }
      newRecords.push({ email: record.email, iv, ct })
    }
    const salt = crypto.getRandomValues(new Uint8Array(16))
    const verifier = await encryptBytes(newKey, new TextEncoder().encode(VERIFIER_TEXT))
    const committed = await commitKeyMigration(meta, records, {
      keyVersion: 3, salt, verifierIv: verifier.iv, verifierCt: verifier.ct, cryptoKey: newKey,
    }, newRecords)
    if (committed) {
      _key = newKey
      return
    }
    // Another tab changed the store first; adopt its key if it migrated.
    const fresh = await getMeta()
    if (isUsableCryptoKey(fresh?.cryptoKey) && fresh.cryptoKey.extractable === false && !fresh.exportedKey) {
      _key = fresh.cryptoKey
      return
    }
    console.warn('[ipatool] 本地凭据密钥迁移因并发变更延后，下次打开重试')
    _key = oldKey
  } catch (error) {
    console.warn('[ipatool] 本地凭据密钥迁移未完成，保留旧密钥下次重试', error)
    _key = oldKey
  }
}

async function restoreKey(meta) {
  if (isUsableCryptoKey(meta?.cryptoKey) && meta.cryptoKey.extractable === false && !meta.exportedKey) {
    _key = meta.cryptoKey
    return
  }
  if (meta?.exportedKey || isUsableCryptoKey(meta?.cryptoKey)) {
    await migrateLegacyKey(meta)
    return
  }
  throw new Error('无法读取本地凭据密钥')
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
  const salt = crypto.getRandomValues(new Uint8Array(16))
  const verifier = await encryptBytes(key, new TextEncoder().encode(VERIFIER_TEXT))

  try {
    await putMeta({ keyVersion: 3, salt, verifierIv: verifier.iv, verifierCt: verifier.ct, cryptoKey: key })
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
