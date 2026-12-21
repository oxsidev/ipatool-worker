// One two-step Apple sign-in state machine for the whole app.
//
// Credentials are submitted first (`attempt` = 4). If Apple answers with a
// verification challenge the flow parks in `code` — that is a normal step, not
// a login failure — and only a 6-digit code is asked for. The code is
// submitted as the same sign-in with `attempt` = 2, password + code.
//
// The same machine serves adding an account, the first login of a download and
// the 2034/2042 re-login, so there is exactly one place that decides whether a
// challenge opens the code step, how many codes may be tried, and when a
// half-finished login is thrown away.
//
// Password and code live in this object only: they are never written to a form
// draft, localStorage or a log line.

import { Store } from './appleApi.js'
import { classifyAppleLoginState, LOGIN_STATES } from './appleLoginState.js'
import { appleDiagnostic, describeLoginFailure, loginFailureText } from './loginFailureDetail.js'
import {
  MAX_LOGIN_RETRIES,
  classifyAppleLoginFailure,
  loginRetryDelay,
} from './appleLoginRetry.js'

/** Code attempts per challenge, including the first one. */
export const MAX_CODE_ATTEMPTS = 3

export const LOGIN_STEPS = {
  credentials: 'credentials',
  code: 'code',
  done: 'done',
  failed: 'failed',
}

export function normalizeCode(value) {
  return typeof value === 'string' || typeof value === 'number'
    ? String(value).replace(/\s+/g, '')
    : ''
}

export function isCompleteCode(value) {
  return /^\d{6}$/.test(normalizeCode(value))
}

/** Apple clears the challenge when a code is re-requested; the step restarts too. */
export function initialLoginState() {
  return {
    step: LOGIN_STEPS.credentials,
    email: '',
    codeAttempts: 0,
    challengeActive: false,
    submitting: false,
    state: '',
    error: '',
    retryable: false,
    auth: null,
    detail: null,
    diagnostic: '',
  }
}

function finished(state, extra) {
  return {
    ...state,
    ...extra,
    submitting: false,
  }
}

export function codeStep(state, error) {
  return finished(state, {
    step: LOGIN_STEPS.code,
    challengeActive: true,
    state: LOGIN_STATES.mfaRequired,
    error: error || '',
    retryable: false,
    detail: null,
  })
}

function failureStep(state, result, phase) {
  const detail = describeLoginFailure(result)
  const marker = appleDiagnostic(result)
  const diagnostic = `Apple ${phase}失败：${result?.loginDiagnostic || loginFailureText(result)}（${marker}）`
  const message = result?.loginDiagnostic || [result?.fallback, loginFailureText(result)].filter(Boolean).join('，')
  return finished(state, {
    step: LOGIN_STEPS.failed,
    challengeActive: false,
    state: detail.kind,
    error: `Apple ${phase}失败：${message}（${marker}）`,
    diagnostic,
    retryable: ['temporary', 'rate-limit', 'timeout'].includes(detail.kind) || Boolean(result?.network),
    detail,
  })
}

function expiredChallenge(state, result) {
  return {
    ...initialLoginState(),
    step: LOGIN_STEPS.failed,
    email: state.email,
    state: LOGIN_STATES.mfaRequired,
    error: `验证码验证已尝试 ${MAX_CODE_ATTEMPTS} 次，请从第一步重新输入账号和密码，Apple 会推送新的验证码${result ? `（${appleDiagnostic(result)}）` : ''}`,
    diagnostic: `Apple 验证码步骤失败：验证码尝试次数已用完（${appleDiagnostic(result)}）`,
    retryable: false,
    detail: null,
  }
}

/**
 * Settings / add-account entry point. Submits whatever the current step needs:
 * credentials from a clean step, the code while the challenge is open.
 */
export async function submitLogin(state, { store, password, code = '', signal, onRetry, sleep, now } = {}) {
  if (state.submitting) return state
  let next = { ...state, submitting: true, error: '', retryable: false, detail: null, diagnostic: '' }
  const inCodeStep = state.step === LOGIN_STEPS.code && state.challengeActive
  const currentCode = inCodeStep ? normalizeCode(code) : ''

  if (inCodeStep && !isCompleteCode(currentCode)) {
    return finished(next, { error: 'Apple 验证码步骤：请输入受信任设备上收到的 6 位验证码（HTTP —，Apple —，validation）', retryable: false })
  }
  if (inCodeStep && state.codeAttempts >= MAX_CODE_ATTEMPTS) return expiredChallenge(next)

  next = {
    ...next,
    email: state.email || next.email,
    step: inCodeStep ? LOGIN_STEPS.code : LOGIN_STEPS.credentials,
  }

  const phase = inCodeStep ? '验证码步骤' : '密码步骤'
  try {
    store ??= new Store()
    const attempt = () => store.authenticate(next.email, password, currentCode, { signal })
    const result = inCodeStep ? await attempt() : await retryTransientAppleLogin(attempt, { signal, onRetry, sleep, now })
    signal?.throwIfAborted()

    const outcome = result?._state === 'success'
      ? LOGIN_STATES.authenticated
      : classifyAppleLoginState(result, { hasMfa: inCodeStep })

    if (outcome === LOGIN_STATES.authenticated) {
      return finished(next, {
        step: LOGIN_STEPS.done,
        challengeActive: false,
        state: outcome,
        auth: result,
        error: '',
        retryable: false,
        detail: null,
      })
    }

    const attempts = inCodeStep ? next.codeAttempts + 1 : 0
    const codeState = { ...next, codeAttempts: attempts }

    if (outcome === LOGIN_STATES.mfaRequired || (inCodeStep && outcome === LOGIN_STATES.codeRejected)) {
      if (inCodeStep && attempts >= MAX_CODE_ATTEMPTS) return expiredChallenge(codeState, result)
      const message = outcome === LOGIN_STATES.codeRejected
        ? '验证码不正确或已过期'
        : 'Apple 再次要求验证码'
      const marker = appleDiagnostic(result)
      const diagnostic = `Apple ${phase}：${inCodeStep ? message : '需要二次验证码'}（${marker}）`
      return {
        ...codeStep(codeState, inCodeStep ? `${diagnostic}，还可再试 ${MAX_CODE_ATTEMPTS - attempts} 次` : ''),
        diagnostic: inCodeStep ? diagnostic : '',
        challengeDiagnostic: diagnostic,
      }
    }

    return failureStep(codeState, result, phase)
  } catch (error) {
    if (signal?.aborted) throw error
    return failureStep(next, error, phase)
  }
}

/**
 * Transient-only replay, using the policy in appleLoginRetry.js so the login
 * keeps its bounded backoff. A verification challenge is never replayed here:
 * only another code from the user can resolve it.
 */
export async function retryTransientAppleLogin(attempt, { signal, onRetry, sleep, now } = {}) {
  const wait = sleep || ((ms) => new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms)
    signal?.addEventListener('abort', () => {
      clearTimeout(timer)
      reject(signal.reason)
    }, { once: true })
  }))
  try {
    for (let retry = 1; ; retry++) {
      signal?.throwIfAborted()
      let result
      let throttled
      try {
        result = await attempt()
      } catch (error) {
        signal?.throwIfAborted()
        // An explicit throttle is safe to retry. An interrupted or timed-out
        // response could already have opened a challenge upstream.
        if (error?.status !== 429) throw error
        throttled = error
      }
      signal?.throwIfAborted()
      if (result?._state === 'success') return result
      if (classifyAppleLoginState(result) === LOGIN_STATES.mfaRequired) return result
      const kind = classifyAppleLoginFailure(result ?? throttled)
      if ((kind === 'temporary' || kind === 'rate-limit') && retry <= MAX_LOGIN_RETRIES) {
        const delay = loginRetryDelay(retry, kind === 'rate-limit' ? (result ?? throttled)?.retryAfter : undefined)
        if (delay <= 10_000) {
          onRetry?.({ retry, maxRetries: MAX_LOGIN_RETRIES, retryAt: (now ? now() : Date.now()) + delay })
          await wait(delay)
          continue
        }
      }
      if (throttled) throw throttled
      return result
    }
  } finally {
    onRetry?.(null)
  }
}

/** Abandoning the code step drops the half-saved login and returns to step one. */
export function cancelLogin(state) {
  return {
    ...initialLoginState(),
    email: state.email,
    state: LOGIN_STATES.unknown,
    error: '已取消验证码验证，账号未添加',
  }
}

/** Back from the code step to step one, keeping only the email for convenience. */
export function restartLogin(state) {
  return { ...initialLoginState(), email: state.email }
}
