const FORMAT = 'ipatool-account'
const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true })
const legacyFilePattern = /^acct-[0-9a-f]{64}\.json$/
const readableFilePattern = /^[A-Z]{2}-[a-zA-Z0-9_-][a-zA-Z0-9._-]{0,135}\.json$/
export const accountFilePattern = {
  test: name => legacyFilePattern.test(name) || readableFilePattern.test(name),
}

function backupRegion(region) {
  return typeof region === 'string' && /^[a-z]{2}$/i.test(region.trim())
    ? region.trim().toUpperCase()
    : 'ZZ'
}

export function accountFilename(email, region) {
  const prefix = email.split('@')[0].replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^\.+/, '').slice(0, 120).replace(/[.]+$/, '')
  return `${backupRegion(region)}-${prefix || 'account'}.json`
}

function filenameSequence(name, base) {
  if (name === base) return 1
  const stem = base.slice(0, -5)
  if (!name.startsWith(stem + '-')) return 0
  const suffix = name.slice(stem.length + 1, -5)
  return /^[2-9]$|^[1-9][0-9]{1,14}$/.test(suffix) ? Number(suffix) : 0
}

function toBase64(bytes) {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

function fromBase64(value) {
  if (typeof value !== 'string') throw new Error('备份文件损坏')
  return Uint8Array.from(atob(value), char => char.charCodeAt(0))
}

async function legacyFilename(email) {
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
  let names
  let directoryError
  for (const email of emails) {
    try {
      const account = await load(email)
      if (!account?.password) {
        results.push({ email, ok: false, message: '已跳过，缺少密码' })
        continue
      }
      if (!names && !directoryError) {
        try {
          await dav.ensureDirectory()
          names = new Set(await dav.list())
        } catch (error) {
          directoryError = error
        }
      }
      if (directoryError) throw directoryError
      const region = backupRegion(account.region)
      const base = accountFilename(account.email, region)
      let ownName
      for (const candidate of names) {
        if (!readableFilePattern.test(candidate) || !filenameSequence(candidate, base)) continue
        try {
          const existing = parseBackup(await dav.get(candidate))
          if (existing.email === account.email && backupRegion(existing.region) === region) {
            ownName = candidate
            break
          }
        } catch {
          // Unreadable files remain reserved.
        }
      }

      const file = await encryptAccount({ ...account, region }, master)
      let name = ownName
      if (name) {
        await dav.put(name, file)
      } else {
        const occupied = new Set([...names].map(candidate => candidate.toLowerCase()))
        let rejectedCreates = 0
        for (let sequence = 1; ; sequence++) {
          name = sequence === 1 ? base : `${base.slice(0, -5)}-${sequence}.json`
          if (occupied.has(name.toLowerCase())) continue
          // Keep the name reserved even if the request times out after writing.
          names.add(name)
          if (await dav.put(name, file, { createOnly: true }) !== false) break
          if (++rejectedCreates === 10) {
            throw new Error('WebDAV 连续 10 次拒绝创建备份文件（HTTP 412）')
          }
        }
      }
      results.push({ email, name, ok: true, message: '备份成功' })
    } catch (error) {
      results.push({ email, ok: false, message: error.message })
    }
  }
  return results
}

export async function listBackups(dav) {
  const records = []
  for (const name of await dav.list()) {
    if (!accountFilePattern.test(name)) continue
    const legacy = legacyFilePattern.test(name)
    let file
    try {
      file = parseBackup(await dav.get(name))
      const matches = legacy
        ? await legacyFilename(file.email) === name
        : filenameSequence(name, accountFilename(file.email, file.region))
      if (!matches) throw new Error('文件名与账号不符')
      records.push({ name, file })
    } catch (error) {
      // Readable-looking names can also belong to unrelated JSON files.
      if (legacy) records.push({ name, email: file?.email, error: error.message })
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
