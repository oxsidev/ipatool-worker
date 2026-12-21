import assert from 'node:assert/strict'
import test from 'node:test'
import { isAuthorizationFailure, withApple2042Recovery } from '../utils/appleSessionRecovery.js'

test('2042 refreshes the session and replays the operation with the new token', async () => {
  let token = 'expired'
  const tokens = []
  const success = { _state: 'success' }
  const result = await withApple2042Recovery(
    async () => {
      tokens.push(token)
      return token === 'expired' ? { failureType: 2042 } : success
    },
    async () => { token = 'refreshed' },
  )
  assert.equal(result, success)
  assert.deepEqual(tokens, ['expired', 'refreshed'])
})

test('repeated 2042 stops after one recovery and gives a next step', async () => {
  let requests = 0
  let recoveries = 0
  await assert.rejects(withApple2042Recovery(
    async () => {
      requests++
      return { failureType: '2042' }
    },
    async () => { recoveries++ },
  ), /2042.*设置中重新登录/)
  assert.equal(requests, 2)
  assert.equal(recoveries, 1)
})

test('2034 is the same dead-session class as 2042, and nothing else is', () => {
  // The Rust implementation classifies both codes through
  // is_session_auth_failure; a bare 2034 used to skip recovery here.
  assert.equal(isAuthorizationFailure({ failureType: '2034' }), true)
  assert.equal(isAuthorizationFailure({ failureType: 2034 }), true)
  assert.equal(isAuthorizationFailure({ failureType: '2042' }), true)
  assert.equal(isAuthorizationFailure({ failureType: 2042 }), true)
  assert.equal(isAuthorizationFailure({ failureType: '2034', _state: 'success' }), false)
  for (const other of [{ failureType: '12042' }, { customerMessage: '2042' }, { failureType: '9610' }, null]) {
    assert.equal(isAuthorizationFailure(other), false, JSON.stringify(other))
  }
})

test('other failures never enter 2042 recovery', async () => {
  for (const result of [{ failureType: '9610' }, { failureType: 12042 }, { customerMessage: '2042' }]) {
    assert.equal(await withApple2042Recovery(async () => result, async () => {
      assert.fail('unexpected reauthentication')
    }), result)
  }
})

test('failed reauthentication prompts for manual sign-in and skips replay', async () => {
  let requests = 0
  await assert.rejects(withApple2042Recovery(
    async () => {
      requests++
      return { failureType: '2042' }
    },
    async () => { throw new Error('需要验证码') },
  ), /2042.*设置中重新登录.*验证码/)
  assert.equal(requests, 1)
})
