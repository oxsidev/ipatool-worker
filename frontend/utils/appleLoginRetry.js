export const MAX_LOGIN_RETRIES = 3
export const MAX_LOGIN_WAIT_MS = 10_000

/** Apple's explicit verification-code failure types. */
const MFA_FAILURE_TYPES = /(?:^|\s)(-1006|-1007|mfaRequired|verificationRequired)(?:\s|$)/

export function classifyAppleLoginFailure({ failureType, customerMessage, status, network, sap, proxy, needsMfa }) {
  const hint = `${failureType || ''} ${customerMessage || ''}`
  if (sap || failureType === 'SapSigningError') return 'unknown'
  if (/locked|disabled|锁定|停用/i.test(hint)) return 'locked'
  if (/incorrect password|invalid (?:credentials|password)|account information|密码错误|密码不正确/i.test(hint)) return 'credentials'
  // -5000 is Apple's "check the account information you entered and try
  // again": a credentials answer, not a verification-code prompt. A real 2FA
  // challenge arrives as -1006/-1007 or an explicit needsMfa flag.
  if (needsMfa || MFA_FAILURE_TYPES.test(hint)) return 'mfa'
  if (/验证码|双重认证|verification|two.factor|two.step|2fa/i.test(hint)) return 'mfa'
  // Apple sends failureType as a number in the plist; a bare -5000 with no
  // message at all is still a credentials answer.
  if (String(failureType) === '-5000') return 'credentials'
  if (status === 429) return 'rate-limit'
  if (network || (status >= 500 && status < 600)) return 'temporary'
  if (status === 401) return proxy ? 'proxy-session' : 'credentials'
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
