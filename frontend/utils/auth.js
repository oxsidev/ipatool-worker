// Frontend auth wrapper for the new private Worker.
// Single-user; cookie-based session. Worker enforces rate limits + bcrypt.

import { apiFetch } from './api.js'

export async function login(username, password) {
  const { response, data } = await apiFetch('/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password })
  })
  if (!response.ok) {
    const message = response.status === 401 ? '用户名或密码错误' :
      response.status === 429 ? '登录尝试过多' : '登录失败，请重试'
    const err = new Error(message)
    err.status = response.status
    err.retryAfter = Number(response.headers.get('retry-after')) || data?.retryAfter
    throw err
  }
  if (data?.ok !== true) throw new Error('登录响应异常，请重试')
  return data
}

export async function logout() {
  const { response, data } = await apiFetch('/auth/logout', { method: 'POST' })
  if (!response.ok || data?.ok !== true) throw new Error('退出失败，请重试')
}

export async function whoami() {
  const { response, data } = await apiFetch('/auth/whoami', { method: 'GET' })
  if (response.status === 401) return null
  if (!response.ok || data?.authenticated !== true) throw new Error('会话检查失败，请重试')
  return data
}
