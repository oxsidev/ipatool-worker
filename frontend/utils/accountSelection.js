import { STORAGE_KEYS } from './storage.js'
import { normalizeStorefront } from './regionIdentity.js'

export function readDefaultAccount(storage) {
  return String(storage?.getItem(STORAGE_KEYS.DEFAULT_APPLE_ACCOUNT) || '').trim()
}

export function writeDefaultAccount(email, accounts, storage) {
  const normalized = String(email || '').trim()
  const list = Array.isArray(accounts) ? accounts : []
  if (!normalized || !list.includes(normalized)) {
    const error = new Error('账号不在列表中')
    error.code = 'unknown-account'
    throw error
  }
  storage.setItem(STORAGE_KEYS.DEFAULT_APPLE_ACCOUNT, normalized)
  return normalized
}

export function forgetDefaultAccount(email, storage) {
  if (readDefaultAccount(storage) === String(email || '').trim()) {
    storage.removeItem(STORAGE_KEYS.DEFAULT_APPLE_ACCOUNT)
  }
}

/**
 * Keep the in-session choice. Otherwise use the remembered default, then the
 * first saved account. The region is that account's store only.
 */
export function resolveSelectedAccount({ accounts = [], defaultEmail = '', current = '' } = {}) {
  const list = []
  for (const email of accounts) {
    const normalized = String(email || '').trim()
    if (normalized && !list.includes(normalized)) list.push(normalized)
  }
  const currentEmail = String(current || '').trim()
  if (currentEmail && list.includes(currentEmail)) return currentEmail
  const saved = String(defaultEmail || '').trim()
  if (saved && list.includes(saved)) return saved
  return list[0] || ''
}

export function bindAccountRegion(email, regionByAccount) {
  const normalized = String(email || '').trim()
  const region = normalizeStorefront(regionByAccount?.[normalized])
  return {
    email: normalized,
    region,
    countries: region ? [region] : [],
  }
}
