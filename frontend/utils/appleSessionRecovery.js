function isAuthorizationFailure(result) {
  return result?._state !== 'success' &&
    (result?.failureType === '2042' || result?.failureType === 2042)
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
