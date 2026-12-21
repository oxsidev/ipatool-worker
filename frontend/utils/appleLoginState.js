// Structured state for a finished Apple sign-in attempt.
//
// The login UI is a three-state machine (credentials → verification code →
// authenticated, or a terminal failure), so it reads one of these states
// instead of matching customerMessage text. `describeLoginFailure` keeps
// owning the user-facing copy.
//
// What Apple actually answers (see ipatool-docker-ref server/src/main.rs,
// `apple_auth_failure_details`, and this repo's appleAuthChain tests):
//
// - `MZFinance.BadLogin.Configurator_message` with no failureType is the
//   "this account needs a verification code" prompt. The password was
//   accepted and the code was just pushed to the trusted device. Treating it
//   as a plain failure is what made the UI say "login failed" while the phone
//   was already showing a code.
// - Plists may carry an integer failureType or a nested verification dialog.
// - `-1006` / `-1007` are Apple's explicit verification challenges.
// - `-5000` ("check the account information you entered") is a credentials
//   answer. It is replayed once by Store.authenticate because Apple sends it
//   on the first attempt even for a correct password, so reaching the
//   classifier with it means the credentials really are wrong.
// - `2034` / `2042` are dead sessions; `-8` is a throttle.

export const LOGIN_STATES = {
  authenticated: 'authenticated',
  mfaRequired: 'mfa_required',
  codeRejected: 'code_rejected',
  credentialsError: 'credentials_error',
  locked: 'locked',
  regionMismatch: 'region_mismatch',
  transient: 'transient_error',
  unknown: 'unknown',
}

/** Apple's explicit verification-code failure types, as strings. */
export const MFA_FAILURE_TYPES = new Set(['-1006', '-1007', '-22938', '-20101', 'mfaRequired', 'verificationRequired'])

/** Dead-session codes: the stored token has to be replaced by a fresh login. */
export const SESSION_FAILURE_TYPES = new Set(['2034', '2042'])

const CONFIGURATOR_MESSAGE = /\bMZFinance\.BadLogin\.Configurator[_.]message\b/i
const MFA_MESSAGE = /验证码|二次验证|双重认证|verification code|two.factor|two.step|2fa|mfa/i
const CREDENTIAL_MESSAGE =
  /incorrect password|invalid (?:credentials|password)|check the account information|badlogin|密码错误|密码不正确|账号或密码/i
const LOCKED_MESSAGE = /locked|disabled|锁定|停用/i
const REGION_MESSAGE = /storefront|not in this store|not valid for use in the|account not in this store|区域不符|地区不一致|商店不一致/i
const RATE_MESSAGE = /rate.?limit|too many|频繁|请求过多/i

/**
 * Every failure shape is normalised to a string first: Apple's plist sends
 * `failureType` as an `<integer>` and the dialog/product messages live under
 * different keys depending on the endpoint.
 */
export function failureText(result) {
  if (result == null) return ''
  if (typeof result === 'string') return result
  const dialog = result.dialog && typeof result.dialog === 'object' ? result.dialog : {}
  const parts = [
    result.failureType,
    result.appleCustomerMessage ?? result.customerMessage,
    result.message,
    dialog.customerMessage,
    typeof result.dialog === 'string' ? result.dialog : dialog.message,
    dialog.explanation,
    dialog.title,
    result.metrics?.messageCode,
  ]
  return parts
    .filter((part) => part != null && String(part).trim() !== '')
    .map((part) => String(part).trim())
    .join(' ')
}

export function failureCode(result) {
  if (result == null || typeof result !== 'object') return ''
  return [result.failureType, result.dialog?.failureType, result.metrics?.messageCode]
    .map((value) => String(value ?? '').trim())
    .find(Boolean) || ''
}

function isSuccess(result) {
  if (!result || typeof result !== 'object') return false
  if (result._state === 'success') return true
  return Boolean(result.dsPersonId && result.passwordToken)
}

export function classifyAppleLoginState(result, { hasMfa = false } = {}) {
  if (result == null || typeof result !== 'object') return LOGIN_STATES.unknown
  if (result.sap || failureCode(result) === 'SapSigningError') return LOGIN_STATES.unknown
  if (result.loginState) return result.loginState
  if (isSuccess(result)) return LOGIN_STATES.authenticated

  const text = failureText(result)
  const code = failureCode(result)
  if (hasMfa && (/\b(?:incorrect|invalid|wrong|expired) (?:verification |security |authentication )?code\b|\b(?:verification |security |authentication )?code (?:is |was |has )?(?:incorrect|invalid|wrong|expired)\b|验证码.{0,6}(?:错误|不正确|无效|过期)/i.test(text)
    || (!code || CONFIGURATOR_MESSAGE.test(code)) && CONFIGURATOR_MESSAGE.test(text))) {
    return LOGIN_STATES.codeRejected
  }
  if (MFA_FAILURE_TYPES.has(code) || /verificationCode|authCode/.test(code) || result.verificationRequired === true
    || result.dialog?.verificationRequired === true) return LOGIN_STATES.mfaRequired
  if (code === '-5000') return LOGIN_STATES.credentialsError
  if (SESSION_FAILURE_TYPES.has(code)) return LOGIN_STATES.unknown
  // The marker can appear in a dialog or as the metrics code. A distinct
  // failure code takes precedence, and a submitted code disables inference.
  if (result.needsMfa || (!hasMfa && (!code || CONFIGURATOR_MESSAGE.test(code))
    && CONFIGURATOR_MESSAGE.test(text))) {
    return LOGIN_STATES.mfaRequired
  }
  if (CREDENTIAL_MESSAGE.test(text)) return LOGIN_STATES.credentialsError
  if (LOCKED_MESSAGE.test(text)) return LOGIN_STATES.locked
  if (REGION_MESSAGE.test(text)) return LOGIN_STATES.regionMismatch
  if (code === '-8') return LOGIN_STATES.transient
  if (MFA_MESSAGE.test(text)) return LOGIN_STATES.mfaRequired
  if (RATE_MESSAGE.test(text)) return LOGIN_STATES.transient
  if (result.network || result.code === 'network' || result.code === 'timeout') return LOGIN_STATES.transient
  if (typeof result.status === 'number' && (result.status === 429 || result.status >= 500)) {
    return LOGIN_STATES.transient
  }
  return LOGIN_STATES.unknown
}

/** True for the states where another manual tap can plausibly succeed. */
export function isLoginRetryable(state) {
  return state === LOGIN_STATES.transient
}

/**
 * Map a login state onto the existing retry policy in appleLoginRetry.js.
 * `mfa_required` maps to `'mfa'`, which that policy never retries: a
 * verification challenge must not be replayed behind the user's back.
 */
export function loginFailureKind(state) {
  switch (state) {
    case LOGIN_STATES.codeRejected: return 'code-rejected'
    case LOGIN_STATES.mfaRequired: return 'mfa'
    case LOGIN_STATES.credentialsError: return 'credentials'
    case LOGIN_STATES.locked: return 'locked'
    case LOGIN_STATES.regionMismatch: return 'region'
    case LOGIN_STATES.transient: return 'temporary'
    default: return 'unknown'
  }
}
