import { STAGE_LABELS } from './pipelineStages.js'
import { STORAGE_KEYS } from './storage.js'
import { normalizeStorefront } from './regionIdentity.js'

// Local download history. Entries keep app name, version, account region,
// time, and result — never a password, token, or cookie.

const RESULTS = new Set(['success', 'failed', 'not-purchased', 'session-expired', 'cancelled', 'unknown'])
const MAX_ENTRIES = 50

function entryId(entry, time) {
  return entry.id || `${time}-${Math.random().toString(36).slice(2, 8)}`
}

export function sanitizeHistoryEntry(entry, now = new Date().toISOString()) {
  if (!entry || typeof entry !== 'object') return null
  const appName = String(entry.appName || '').trim().slice(0, 200)
  if (!appName) return null
  const time = typeof entry.time === 'string' && entry.time.trim() ? entry.time.trim() : now
  const result = RESULTS.has(entry.result) ? entry.result : 'unknown'
  return {
    id: entryId(entry, time),
    appName,
    version: String(entry.version || '').trim().slice(0, 64),
    accountRegion: normalizeStorefront(entry.accountRegion),
    time,
    result,
    ...(Object.hasOwn(STAGE_LABELS, entry.stage) ? { stage: entry.stage } : {}),
    ...(typeof entry.reason === 'string' && entry.reason.trim() ? { reason: entry.reason.trim().slice(0, 500) } : {}),
  }
}

export function listDownloadHistory(storage) {
  try {
    const parsed = JSON.parse(storage.getItem(STORAGE_KEYS.DOWNLOAD_HISTORY) || '[]')
    if (!Array.isArray(parsed)) return []
    return parsed.map((entry) => sanitizeHistoryEntry(entry)).filter(Boolean)
  } catch {
    return []
  }
}

export function appendDownloadHistory(entry, storage, now = () => new Date().toISOString()) {
  const clean = sanitizeHistoryEntry(entry, now())
  if (!clean) throw new Error('下载记录缺少应用名')
  const next = [clean, ...listDownloadHistory(storage)].slice(0, MAX_ENTRIES)
  storage.setItem(STORAGE_KEYS.DOWNLOAD_HISTORY, JSON.stringify(next))
  return next
}

export function clearDownloadHistory(storage) {
  storage.removeItem(STORAGE_KEYS.DOWNLOAD_HISTORY)
}
