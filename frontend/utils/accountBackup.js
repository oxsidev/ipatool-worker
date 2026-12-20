const FORMAT = 'ipatool-account'
const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true })
export const accountFilePattern = /^acct-[0-9a-f]{64}\.json$/

function toBase64(bytes) {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

function fromBase64(value) {
  if (typeof value !== 'string') throw new Error('备份文件损坏')
  return Uint8Array.from(atob(value), char => char.charCodeAt(0))
}

export async function accountFilename(email) {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(email)))
  return 'acct-' + Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join('') + '.json'
}

async function deriveKey(password, salt, usage) {
  const material = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveKey'])
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations: 600_000 },
    material, { name: 'AES-GCM', length: 256 }, false, [usage],
  )
}

function metadata({ format, version, email, region, updatedAt }) {
  return { format, version, email, region, updatedAt }
}

export async function encryptAccount({ email, password, region }, master) {
  const meta = { format: FORMAT, version: 1, email, region, updatedAt: new Date().toISOString() }
  const salt = crypto.getRandomValues(new Uint8Array(16))
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const key = await deriveKey(master, salt, 'encrypt')
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: encoder.encode(JSON.stringify(meta)) },
    key, encoder.encode(JSON.stringify({ email, password, region })),
  )
  return { ...meta, salt: toBase64(salt), iv: toBase64(iv), ciphertext: toBase64(new Uint8Array(ciphertext)) }
}

export function parseBackup(text) {
  let file
  try {
    file = JSON.parse(text)
  } catch {
    throw new Error('备份文件损坏')
  }
  if (file?.format !== FORMAT) throw new Error('无法识别备份格式')
  if (file.version !== 1) throw new Error('不支持此备份版本')
  try {
    if (typeof file.email !== 'string' || !file.email.trim() ||
      typeof file.region !== 'string' || !file.region.trim() ||
      typeof file.updatedAt !== 'string' || !Number.isFinite(Date.parse(file.updatedAt)) ||
      fromBase64(file.salt).length !== 16 || fromBase64(file.iv).length !== 12 ||
      fromBase64(file.ciphertext).length <= 16) throw new Error()
  } catch {
    throw new Error('备份文件损坏')
  }
  return file
}

export async function decryptAccount(file, master) {
  const valid = parseBackup(JSON.stringify(file))
  const key = await deriveKey(master, fromBase64(valid.salt), 'decrypt')
  try {
    const bytes = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: fromBase64(valid.iv), additionalData: encoder.encode(JSON.stringify(metadata(valid))) },
      key, fromBase64(valid.ciphertext),
    )
    const { email, password, region } = JSON.parse(decoder.decode(bytes))
    if (email !== valid.email || region !== valid.region || typeof password !== 'string' || !password) throw new Error()
    return { email, password, region }
  } catch {
    throw new Error('主密码错误或备份文件损坏')
  }
}

export async function backupAccounts(emails, load, dav, master) {
  const results = []
  let directoryReady = false
  let directoryError
  for (const email of emails) {
    try {
      const account = await load(email)
      if (!account?.password) {
        results.push({ email, ok: false, message: '已跳过，缺少密码' })
        continue
      }
      if (!directoryReady && !directoryError) {
        try {
          await dav.ensureDirectory()
          directoryReady = true
        } catch (error) {
          directoryError = error
        }
      }
      if (directoryError) throw directoryError
      const file = await encryptAccount({ ...account, region: account.region || 'US' }, master)
      await dav.put(await accountFilename(email), file)
      results.push({ email, ok: true, message: '备份成功' })
    } catch (error) {
      results.push({ email, ok: false, message: error.message })
    }
  }
  return results
}

export async function listBackups(dav) {
  const records = []
  for (const name of await dav.list()) {
    let file
    try {
      file = parseBackup(await dav.get(name))
      if (await accountFilename(file.email) !== name) throw new Error('文件名与账号不符')
      records.push({ name, file })
    } catch (error) {
      records.push({ name, email: file?.email, error: error.message })
    }
  }
  return records
}

export async function previewRestore(records, selected, master) {
  const entries = []
  const failures = []
  for (const { name, file, error } of records) {
    if (!selected.has(name)) continue
    try {
      if (error) throw new Error(error)
      entries.push(await decryptAccount(file, master))
    } catch (err) {
      failures.push({ email: file?.email || name, ok: false, message: err.message })
    }
  }
  return { entries, failures }
}

export async function importAccounts(entries, save) {
  const results = []
  for (const account of entries) {
    try {
      await save(account)
      results.push({ email: account.email, ok: true, message: '恢复成功' })
    } catch {
      results.push({ email: account.email, ok: false, message: '写入本地凭据失败' })
    }
  }
  return results
}
