import { failureCode, SESSION_FAILURE_TYPES } from './appleLoginState.js'
import { STORAGE_KEYS } from './storage.js'
import { describeLoginFailure } from './loginFailureDetail.js'
import { normalizeStorefront } from './regionIdentity.js'

// Read-only purchase verdicts. buyProduct is not idempotent and is never
// scheduled from here.

const VIEWS = {
  purchased: {
    title: '当前账号已购买',
    message: '该账号已拥有此应用',
    nextStep: '可以继续下载',
  },
  'not-purchased': {
    title: '确实未购买',
    message: '当前账号没有此应用的购买记录',
    nextStep: '请先在 App Store 购买，这里不会自动下单',
  },
  'session-expired': {
    title: '登录已失效',
    message: '登录状态无效，无法确认是否已购买',
    nextStep: '请到设置重新验证该账号后再检测',
  },
  unknown: {
    title: '购买状态未知',
    message: '这次查询没能确认购买状态',
    nextStep: '已停止查询，请稍后手动重试',
  },
}

const LOGIN_KINDS = new Set(['expired', 'locked', 'mfa', 'credentials', 'proxy-session'])
const RECORD_STATES = new Set(['purchased', 'not-purchased'])
const MAX_RECORDS = 50

function textOf(result) {
  if (!result || typeof result !== 'object') return ''
  const dialog = result.dialog && typeof result.dialog === 'object' ? result.dialog.message : ''
  return [result.failureType, result.customerMessage, result.message, dialog]
    .filter((part) => part != null && String(part).trim())
    .join(' ')
}

function view(state, detail) {
  const base = VIEWS[state]
  const specific = detail && detail.kind && detail.kind !== 'unknown'
  return {
    state,
    title: specific ? detail.title : base.title,
    message: specific ? detail.message : base.message,
    nextStep: specific ? detail.nextStep : base.nextStep,
    detail: detail || null,
  }
}

// A 5xx from Apple, or the reliability layer's own temporary classification,
// says nothing about ownership: the purchase must be retried, not repeated.
const TRANSIENT_CODES = new Set(['network', 'timeout', 'rate_limit', 'upstream'])

function isTransientResult(result) {
  if (result.network) return true
  if (TRANSIENT_CODES.has(String(result.code ?? ''))) return true
  if (result.loginFailure === 'temporary' || result.loginFailure === 'rate-limit') return true
  return typeof result.status === 'number' && (result.status === 429 || result.status >= 500)
}

export function isPurchasedResult(result = {}) {
  if (result.purchased === true && result.needsPurchase !== true) return true
  if (result._state === 'success') return true
  return Array.isArray(result.songList) && result.songList.length > 0 && result._state !== 'failure'
}

export function isNotPurchasedResult(result = {}) {
  const text = textOf(result).trim()
  if (!text) return false
  const lowered = text.toLowerCase()
  if (/storefront|not in this store|not valid for use in the|区域不符|地区不一致/.test(lowered) || text.includes('地区')) {
    return false
  }
  if (lowered.includes('sign in') || lowered.includes('sign-in') || lowered.includes('2042') || lowered.includes('2034') || text.includes('登录')) {
    return false
  }
  const failureType = String(result.failureType ?? '')
  return failureType === '9610'
    || lowered.includes('license not found')
    || lowered.includes('not purchased')
    || lowered.includes('not owned')
    || lowered.includes('redownload unavailable')
    || lowered.includes('not available for this apple account')
    || lowered.includes('bought by a different user')
    || text.includes('未购买')
    || text.includes('未领取')
    || text.includes('未找到许可')
    || text.includes('重新下载不可用')
    || (text.includes('无法使用此') && text.includes('重新下载'))
}

export function classifyPurchaseStatus(input) {
  const result = input && typeof input === 'object' ? input : {}
  if (isTransientResult(result)) return view('unknown')
  if (SESSION_FAILURE_TYPES.has(failureCode(result))) {
    return view('session-expired', describeLoginFailure({ failureType: '2042' }))
  }
  if (isPurchasedResult(result)) return view('purchased')
  const detail = describeLoginFailure({ ...result, purpose: 'purchase-status' })
  if (detail.kind === 'region') return view('unknown', detail)
  if (LOGIN_KINDS.has(detail.kind)) return view('session-expired', detail)
  if (isNotPurchasedResult(result)) return view('not-purchased')
  return view('unknown')
}

/** A purchase POST is never repeated by the client. A busy check is not started again. */
export function purchaseAttemptPlan({ automatic = false, inFlight = false } = {}) {
  if (automatic || inFlight) return 'stop'
  return 'once'
}

function recordId(record, now) {
  return record.id || `${now}-${Math.random().toString(36).slice(2, 8)}`
}

export function sanitizePurchaseRecord(entry, now = new Date().toISOString()) {
  if (!entry || typeof entry !== 'object') return null
  const appName = String(entry.appName || '').trim().slice(0, 200)
  const state = String(entry.state || '')
  if (!appName || !RECORD_STATES.has(state)) return null
  const time = typeof entry.time === 'string' && entry.time.trim() ? entry.time.trim() : now
  return {
    id: recordId(entry, time),
    appName,
    appId: String(entry.appId || '').trim().slice(0, 32),
    version: String(entry.version || '').trim().slice(0, 64),
    accountRegion: normalizeStorefront(entry.accountRegion),
    state,
    time,
  }
}

function readRecords(storage) {
  try {
    const parsed = JSON.parse(storage.getItem(STORAGE_KEYS.PURCHASE_RECORDS) || '[]')
    if (!Array.isArray(parsed)) return []
    return parsed.map((entry) => sanitizePurchaseRecord(entry)).filter(Boolean)
  } catch {
    return []
  }
}

export function listPurchaseRecords(storage) {
  return readRecords(storage)
}

export function rememberPurchaseRecord(entry, storage, now = () => new Date().toISOString()) {
  const clean = sanitizePurchaseRecord(entry, now())
  if (!clean) throw new Error('购买记录无法保存')
  const rest = readRecords(storage).filter((item) => !(
    item.appId === clean.appId
    && item.accountRegion === clean.accountRegion
    && item.state === clean.state
    && item.appName === clean.appName
  ))
  const next = [clean, ...rest].slice(0, MAX_RECORDS)
  storage.setItem(STORAGE_KEYS.PURCHASE_RECORDS, JSON.stringify(next))
  return next
}
