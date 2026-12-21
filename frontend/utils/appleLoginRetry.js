import { failureCode, LOGIN_STATES, classifyAppleLoginState } from './appleLoginState.js'

export const MAX_LOGIN_RETRIES = 3
export const MAX_LOGIN_WAIT_MS = 10_000

export function classifyAppleLoginFailure(result = {}) {
  const { status = result.httpStatus, network, proxy } = result
  const structured = classifyAppleLoginState(result)
  if (structured === LOGIN_STATES.codeRejected) return 'code-rejected'
  if (structured === LOGIN_STATES.mfaRequired) return 'mfa'
  if (structured === LOGIN_STATES.locked) return 'locked'
  if (structured === LOGIN_STATES.credentialsError) return 'credentials'
  if (structured === LOGIN_STATES.regionMismatch) return 'region'
  if (result.sap || result.failureType === 'SapSigningError') return 'unknown'
  if (status === 429 || failureCode(result) === '-8') return 'rate-limit'
  if (network || (status >= 500 && status < 600)) return 'temporary'
  if (status === 401) return proxy ? 'proxy-session' : 'credentials'
  if (status === 403) return 'forbidden'
  return 'unknown'
}

export function loginRetryDelay(retry, retryAfter, random = Math.random, now = Date.now()) {
  const value = retryAfter?.trim()
  if (value) {
    const ms = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - now
    if (!Number.isNaN(ms)) return Math.max(0, ms)
  }
  return Math.min(MAX_LOGIN_WAIT_MS, Math.round(1000 * 2 ** (retry - 1) * (0.8 + 0.4 * random())))
}

function waitForRetry(ms, signal) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted()
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort)
      resolve()
    }, ms)
    function abort() {
      clearTimeout(timer)
      reject(signal.reason)
    }
    signal?.addEventListener('abort', abort, { once: true })
  })
}

const hints = {
  credentials: '请检查 Apple ID 和密码后重试',
  'proxy-session': '站点会话已失效，请重新登录站点后重试',
  forbidden: 'Apple 登录请求被拒绝，请检查登录请求详情后重试',
  locked: 'Apple 账号已锁定或停用，请先通过 Apple 恢复账号',
  mfa: '需要二次验证码，请输入 6 位验证码后重试',
  'rate-limit': 'Apple 登录请求过多，请等待限流解除后再试',
  temporary: 'Apple 登录暂时不可用，请检查网络或稍后重试',
}

export async function retryAppleLogin(attempt, {
  signal, onRetry, wait = waitForRetry, random = Math.random,
} = {}) {
  try {
    for (let retry = 1; ; retry++) {
      signal?.throwIfAborted()
      let result
      let error
      try {
        result = await attempt()
      } catch (e) {
        error = e
      }
      signal?.throwIfAborted()
      if (result?._state === 'success') return result
      const failure = result ?? error
      const kind = classifyAppleLoginFailure(failure)
      const transient = kind === 'temporary' || kind === 'rate-limit'
      if (transient && retry <= MAX_LOGIN_RETRIES) {
        const delay = loginRetryDelay(retry, kind === 'rate-limit' ? failure.retryAfter : undefined, random)
        // If Apple asks for a longer wait, stop rather than retry early.
        if (delay <= MAX_LOGIN_WAIT_MS) {
          onRetry?.({ retry, maxRetries: MAX_LOGIN_RETRIES, retryAt: Date.now() + delay })
          await wait(delay, signal)
          continue
        }
      }
      if (error && !hints[kind]) throw error
      return {
        ...result,
        _state: 'failure',
        loginFailure: kind,
        customerMessage: (hints[kind] || result?.customerMessage || 'Apple 登录失败，请核对账号信息后手动重试').replace(/[。.!！]+$/, ''),
      }
    }
  } finally {
    onRetry?.(null)
  }
}
