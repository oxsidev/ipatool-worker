import assert from 'node:assert/strict'
import { test } from 'node:test'
import { login, logout, whoami } from '../utils/auth.js'
import { apiFetch } from '../utils/api.js'

function reply(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), { status, headers })
}

test('administrator HTTP feedback preserves retry information and distinguishes an outage from an expired session', async () => {
  const original = globalThis.fetch
  try {
    globalThis.fetch = async () => reply({ error: 'rate limited' }, 429, { 'retry-after': '7' })
    await assert.rejects(login('owner', 'mock'), { status: 429, retryAfter: 7 })
    globalThis.fetch = async () => reply({ error: 'invalid credentials' }, 401)
    await assert.rejects(login('owner', 'mock'), { status: 401, message: '用户名或密码错误' })
    assert.equal(await whoami(), null)
    globalThis.fetch = async () => reply({}, 502)
    await assert.rejects(whoami(), { message: '会话检查失败，请重试' })
    await assert.rejects(logout(), { message: '退出失败，请重试' })
    globalThis.fetch = async () => reply({ ok: true, username: 'owner' })
    assert.equal((await login('owner', 'mock')).username, 'owner')
    await logout()
  } finally {
    globalThis.fetch = original
  }
})

test('only an administrator 401 from archive operations announces expiry', async () => {
  const original = globalThis.fetch
  const previousWindow = globalThis.window
  const window = new EventTarget()
  const events = []
  window.addEventListener('admin-session-expired', event => events.push(event.type))
  globalThis.window = window
  try {
    globalThis.fetch = async () => reply({}, 401)
    await apiFetch('/auth/login')
    assert.deepEqual(events, [])
    await apiFetch('/r2/list')
    assert.deepEqual(events, ['admin-session-expired'])
  } finally {
    globalThis.fetch = original
    if (previousWindow === undefined) delete globalThis.window
    else globalThis.window = previousWindow
  }
})
