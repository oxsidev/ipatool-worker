import { failureCode, failureText } from './appleLoginState.js'
import { classifyAppleLoginFailure } from './appleLoginRetry.js'

// Outer copy for login failures. Retry policy stays in appleLoginRetry.js;
// this only names the failure and the next manual step.

const COPY = {
  expired: {
    title: '登录已过期',
    message: '该 Apple 账号的登录状态已过期',
    nextStep: '请到设置重新验证该账号，完成前不要重复购买',
  },
  locked: {
    title: '账号已锁定',
    message: 'Apple 账号已锁定或停用',
    nextStep: '请先通过 Apple 恢复账号，恢复前不要继续登录',
  },
  mfa: {
    title: '需要验证码',
    message: '该账号需要 6 位验证码才能继续',
    nextStep: '请到设置重新登录，并填入受信任设备上的验证码',
  },
  region: {
    title: '区域不符',
    message: '当前账号区域与应用所在商店不一致',
    nextStep: '请切换到对应区域的账号，不会自动查询其他地区',
  },
  credentials: {
    title: '账号或密码不正确',
    message: 'Apple ID 或密码未能通过验证',
    nextStep: '请核对账号和密码后手动重试',
  },
  'proxy-session': {
    title: '站点会话已失效',
    message: '当前站点登录已失效',
    nextStep: '请重新登录站点后再试',
  },
  'rate-limit': {
    title: '登录请求过多',
    message: 'Apple 暂时限制了登录',
    nextStep: '请等待限流解除后再手动重试',
  },
  forbidden: {
    title: '登录请求被拒绝',
    message: '服务返回访问禁止',
    nextStep: '请检查登录请求详情后重试',
  },
  timeout: {
    title: '登录请求超时',
    message: '等待 Apple 登录响应超过时限',
    nextStep: '请稍后手动重试',
  },
  temporary: {
    title: '登录暂时失败',
    message: 'Apple 登录暂时不可用',
    nextStep: '请检查网络后手动重试',
  },
  unknown: {
    title: '登录失败',
    message: '未能确认具体原因',
    nextStep: '请核对账号状态后手动重试',
  },
}

function isRegionMismatch(text) {
  return /storefront|not in this store|not valid for use in the|account not in this store|区域不符|地区不一致|商店不一致/i.test(text)
}

function isExpired(text) {
  return /2034|2042|session expired|password token|登录已过期|登录失效|授权已失效|sign in to the itunes store|sign-in required|未登录或登录已过期/i.test(text)
}

export function describeLoginFailure(input = {}) {
  const source = typeof input === 'string' ? { customerMessage: input } : (input || {})
  if (source.code === 'timeout' || source.sap?.cause === 'timeout') {
    return { kind: 'timeout', ...COPY.timeout }
  }
  const text = failureText(source)
  if (source.sap || source.failureType === 'SapSigningError') {
    return { kind: 'unknown', ...COPY.unknown }
  }
  const base = classifyAppleLoginFailure(source)
  let kind = base
  if (base !== 'locked' && base !== 'mfa' && base !== 'credentials') {
    if (isRegionMismatch(text)) kind = 'region'
    else if (isExpired(text)) kind = 'expired'
    else if (source.purpose === 'purchase-status' && (source.status === 401 || source.code === 'auth') && base !== 'rate-limit') {
      kind = 'expired'
    }
  }
  const copy = COPY[kind] || COPY.unknown
  return { kind, title: copy.title, message: copy.message, nextStep: copy.nextStep }
}

export function loginFailureText(input) {
  const detail = describeLoginFailure(input)
  return `${detail.title}：${detail.message}，${detail.nextStep}`
}

export function appleDiagnostic(input, transport = input) {
  const numericCode = failureCode(input)
  const status = input?.httpStatus ?? transport?.status ?? input?.status
  const marker = ['ParseError', 'EmptyResponse', 'RedirectError', 'SapSigningError', 'MissingCredentials']
    .includes(numericCode) ? numericCode
    : ['timeout', 'network', 'rate_limit', 'auth', 'parse', 'upstream'].includes(transport?.code) ? transport.code
    : describeLoginFailure(input ?? transport).kind
  return [
    Number.isInteger(status) && status >= 100 && status <= 599 ? `HTTP ${status}` : 'HTTP —',
    /^-?\d{1,10}$/.test(numericCode) ? `Apple ${numericCode}` : 'Apple —',
    input?.sap?.cause === 'timeout' ? 'timeout' : marker,
    ...(['商店登录主机', '原生登录主机', 'bag 服务'].includes(input?.targetHost) ? [input.targetHost] : []),
    ...(transport?.proxy ? ['站点代理'] : []),
  ].join('，')
}
