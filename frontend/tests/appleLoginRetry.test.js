import test from 'node:test'
import assert from 'node:assert/strict'
import {
  classifyAppleLoginFailure,
  loginRetryDelay,
  retryAppleLogin,
} from '../utils/appleLoginRetry.js'

test('exponential delay, cap, and jitter', () => {
  assert.deepEqual([1, 2, 3, 10].map((n) => loginRetryDelay(n, null, () => 0.5)), [1000, 2000, 4000, 10000])
  for (const [retry, base] of [[1, 1000], [2, 2000], [3, 4000]]) {
    assert.equal(loginRetryDelay(retry, null, () => 0), base * 0.8)
    assert.equal(loginRetryDelay(retry, null, () => 1), base * 1.2)
  }
})

test('credential, lock, verification, SAP, and unknown failures stop immediately', async () => {
  for (const [failure, kind] of [
    [{ customerMessage: 'Invalid credentials', status: 503 }, 'credentials'],
    [{ customerMessage: 'Apple account locked' }, 'locked'],
    // -5000 is Apple's "check the account information you entered and try
    // again", i.e. a credentials answer. It used to be classified as a
    // verification prompt, which told the user to type a code they never had.
    [{ failureType: -5000 }, 'credentials'],
    [{ failureType: '-5000', customerMessage: 'Check the account information you entered and try again.' }, 'credentials'],
    // A real verification prompt is an explicit challenge code.
    [{ failureType: -1006 }, 'mfa'],
    [{ needsMfa: true, customerMessage: 'Apple 账号需要二次验证码' }, 'mfa'],
    [{ customerMessage: 'Verification code required', status: 429 }, 'mfa'],
    [{ failureType: 'SapSigningError', status: 502 }, 'unknown'],
    [{ failureType: 'Unexpected', status: 403 }, 'forbidden'],
  ]) {
    assert.equal(classifyAppleLoginFailure(failure), kind)
    let calls = 0
    const result = await retryAppleLogin(() => {
      calls++
      return { _state: 'failure', ...failure }
    }, { wait: () => assert.fail('Unexpected retry') })
    assert.equal(result.loginFailure, kind)
    assert.equal(calls, 1)
  }
  // The user-facing hint for a wrong password never mentions a code.
  const wrongPassword = await retryAppleLogin(
    async () => ({ _state: 'failure', failureType: '-5000' }),
    { wait: () => assert.fail('Unexpected retry') },
  )
  assert.equal(wrongPassword.loginFailure, 'credentials')
  assert.doesNotMatch(wrongPassword.customerMessage, /验证码/)
})

test('network and 5xx failures can recover', async () => {
  let calls = 0
  const waits = []
  const result = await retryAppleLogin(() => {
    calls++
    if (calls === 1) throw Object.assign(new TypeError('fetch failed'), { network: true })
    if (calls === 2) return { _state: 'failure', status: 502 }
    return { _state: 'success' }
  }, { random: () => 0.5, wait: (ms) => waits.push(ms) })
  assert.equal(result._state, 'success')
  assert.deepEqual(waits, [1000, 2000])
})

test('a persistent temporary failure stops after three retries', async () => {
  let calls = 0
  const waits = []
  const result = await retryAppleLogin(() => {
    calls++
    return { _state: 'failure', status: 503 }
  }, { random: () => 0.5, wait: (ms) => waits.push(ms) })
  assert.equal(calls, 4)
  assert.deepEqual(waits, [1000, 2000, 4000])
  assert.equal(result.loginFailure, 'temporary')
})

test('cancellation interrupts the real timer and clears progress', { timeout: 500 }, async () => {
  const controller = new AbortController()
  let calls = 0
  const progress = []
  await assert.rejects(retryAppleLogin(() => {
    calls++
    return { _state: 'failure', status: 429, retryAfter: '10' }
  }, {
    signal: controller.signal,
    onRetry: (value) => {
      progress.push(value)
      if (value) setTimeout(() => controller.abort(), 0)
    },
  }), { name: 'AbortError' })
  assert.equal(calls, 1)
  assert.equal(progress[0].retry, 1)
  assert.equal(progress[1], null)
})

test('429 honors delta seconds and HTTP dates and stops for waits over the cap', async () => {
  const waits = []
  let calls = 0
  const result = await retryAppleLogin(() => {
    calls++
    return { _state: 'failure', status: 429, retryAfter: calls === 1 ? '7' : '60' }
  }, { wait: (ms) => waits.push(ms) })
  assert.equal(result.loginFailure, 'rate-limit')
  assert.equal(calls, 2)
  assert.deepEqual(waits, [7000])
  const now = Date.UTC(2026, 11, 20)
  assert.equal(loginRetryDelay(1, new Date(now + 6000).toUTCString(), Math.random, now), 6000)
  assert.equal(loginRetryDelay(1, 'invalid', () => 0.5), 1000)
})
