import { failureCode, SESSION_FAILURE_TYPES } from './appleLoginState.js'

/**
 * A dead session, exactly. 2034 and 2042 are the same class in the Rust
 * implementation (`is_session_auth_failure`); nothing is ever inferred from a
 * customer message here, because a text match once turned ordinary failures
 * into re-logins.
 */
export function isAuthorizationFailure(result) {
  if (result?._state === 'success') return false
  return SESSION_FAILURE_TYPES.has(failureCode(result))
}

export async function withApple2042Recovery(request, recover) {
  const result = await request()
  if (!isAuthorizationFailure(result)) return result

  try {
    await recover()
  } catch (error) {
    throw new Error(
      `Apple 授权已失效（2042），自动重新登录失败。请在设置中重新登录该账号，按提示输入验证码后重试下载。${error.message ? ` 原因：${error.message}` : ''}`,
      { cause: error },
    )
  }

  const retried = await request()
  if (isAuthorizationFailure(retried)) {
    throw new Error('重新登录后 Apple 仍拒绝授权（2042）。请在设置中重新登录该账号后重试下载。')
  }
  return retried
}
