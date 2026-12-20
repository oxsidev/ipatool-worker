import { markRequestSucceeded } from './connectivity.js'

const messages = new Map([
  ['network', '网络连接失败，请检查网络后重试'],
  ['timeout', '请求超时，请稍后重试'],
  ['rate_limit', '请求过于频繁，请稍后重试'],
  ['auth', '授权失败，请检查登录状态'],
  ['upstream', '上游服务暂时不可用，请稍后重试'],
  ['unknown', '请求失败，请稍后重试'],
])

export class RequestError extends Error {
  constructor(code, status, retryAfter) {
    super(messages.get(code) ?? messages.get('unknown'))
    this.code = code
    this.status = status
    this.retryAfter = retryAfter
  }
}

export function responseError(response, code) {
  const { status } = response
  if (status === 429) return new RequestError('rate_limit', status, response.headers.get('retry-after'))
  if (status === 401 || status === 403) return new RequestError('auth', status)
  if (status === 504) return new RequestError('timeout', status)
  if (status === 502 && code === 'network') return new RequestError('network', status)
  return new RequestError(status >= 500 ? 'upstream' : 'unknown', status)
}

const MAX_DELAY = 5_000
const ATTEMPT_TIMEOUT = 10_000
const TOTAL_TIMEOUT = 30_000

export function retryDelay(retryAfter, retry, now = Date.now(), random = Math.random) {
  if (retryAfter != null && retryAfter.trim() !== '') {
    const value = retryAfter.trim()
    const delay = /^\d+$/.test(value) ? Number(value) * 1000
      : /^[A-Za-z]{3}[ ,]/.test(value) ? Date.parse(value) - now : NaN
    // Stop if Apple asks for a wait beyond our cap. Retrying sooner would
    // violate Retry-After.
    if (!Number.isNaN(delay)) return delay > MAX_DELAY ? null : Math.max(250, delay)
  }
  const ceiling = Math.min(MAX_DELAY, 500 * 2 ** (retry - 1))
  return Math.round(ceiling * (0.5 + random() * 0.5))
}

export async function reliableRequest(operation, {
  replaySafe = false,
  attemptTimeout = ATTEMPT_TIMEOUT,
  onRetry = () => {},
  now = () => performance.now(),
  sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms)),
} = {}) {
  const deadline = now() + (replaySafe ? TOTAL_TIMEOUT : attemptTimeout)
  for (let attempt = 1; ; attempt++) {
    const controller = new AbortController()
    const remaining = deadline - now()
    if (remaining <= 0) throw new RequestError('timeout')
    const timer = setTimeout(() => controller.abort(), Math.min(remaining, attemptTimeout))
    let error
    try {
      const result = await operation(controller.signal)
      // The Worker answered: the link is up, whatever navigator.onLine says.
      markRequestSucceeded()
      return result
    } catch (cause) {
      error = controller.signal.aborted ? new RequestError('timeout')
        : cause instanceof RequestError ? cause
          : new RequestError(cause instanceof TypeError ? 'network' : 'unknown')
    } finally {
      clearTimeout(timer)
    }
    if (!replaySafe || attempt >= 3 || !['rate_limit', 'timeout'].includes(error.code)) throw error
    const delay = retryDelay(error.retryAfter, attempt)
    if (delay === null || now() + delay >= deadline) throw error
    onRetry(attempt, delay)
    await sleep(delay)
  }
}
