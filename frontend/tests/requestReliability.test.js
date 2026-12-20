import test from 'node:test'
import assert from 'node:assert/strict'
import { Store } from '../utils/appleApi.js'
import { reliableRequest, RequestError, responseError, retryDelay } from '../utils/requestReliability.js'

test('proxy envelope 429 backs off reads and does not replay a purchase', async (t) => {
  const methods = []
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url, '/apple/proxy')
    methods.push(JSON.parse(init.body).method)
    return Response.json({
      status: 429,
      headers: { 'retry-after': '2' },
      body: btoa('private Apple response'),
    })
  })

  const notices = []
  const container = { append() {}, setAttribute() {} }
  globalThis.document = {
    body: { append() {} },
    getElementById: () => container,
    createElement: () => ({
      set textContent(value) { notices.push(value) },
      remove() {},
    }),
  }
  t.after(() => { delete globalThis.document })

  const waits = []
  const setTimeout = globalThis.setTimeout
  t.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) => {
    if (delay === 2000) {
      waits.push(delay)
      return setTimeout(callback, 0, ...args)
    }
    return setTimeout(callback, delay, ...args)
  })

  const store = new Store()
  const rateLimit = { code: 'rate_limit', status: 429, message: '请求过于频繁，请稍后重试' }
  await assert.rejects(store._resolveAuthEndpoint(), rateLimit)
  await assert.rejects(store.ensureLicense('123', '1'), rateLimit)
  assert.deepEqual(methods, ['GET', 'GET', 'GET', 'POST'])
  assert.deepEqual(waits, [2000, 2000])
  assert.deepEqual(notices, [
    'Apple 请求失败，等待 2.00 秒后进行第 1 次重试…',
    'Apple 请求失败，等待 2.00 秒后进行第 2 次重试…',
  ])
})

test('Retry-After accepts seconds and HTTP dates and stops past the cap', () => {
  const now = Date.parse('Wed, 21 Oct 2015 07:28:00 GMT')
  assert.equal(retryDelay('2', 1, now), 2000)
  assert.equal(retryDelay('Wed, 21 Oct 2015 07:28:03 GMT', 1, now), 3000)
  assert.equal(retryDelay('Wed, 21 Oct 2015 07:28:00 GMT', 1, now), 250)
  assert.equal(retryDelay('6', 1, now), null)
})

test('fallback exponential delay has bounded jitter', () => {
  assert.equal(retryDelay(null, 1, 0, () => 0), 250)
  assert.equal(retryDelay('bad', 2, 0, () => 1), 1000)
  assert.equal(retryDelay(null, 20, 0, () => 1), 5000)
})

for (const header of ['2', null]) {
  test(`retries 429 with Retry-After ${header} and reports each wait`, async () => {
    let calls = 0
    const waits = []
    const result = await reliableRequest(() => {
      if (++calls < 3) throw new RequestError('rate_limit', 429, header)
      return 'ok'
    }, { replaySafe: true, sleep: async () => {}, onRetry: (...args) => waits.push(args) })
    assert.equal(result, 'ok')
    assert.deepEqual(waits.map(([attempt]) => attempt), [1, 2])
    if (header) assert.deepEqual(waits.map(([, delay]) => delay), [2000, 2000])
  })
}

test('deadline aborts an attempt and retries only safe operations', async () => {
  for (const replaySafe of [true, false]) {
    let calls = 0
    await assert.rejects(reliableRequest(signal => {
      calls++
      return new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
    }, { replaySafe, attemptTimeout: 5, sleep: async () => {} }), { code: 'timeout' })
    assert.equal(calls, replaySafe ? 3 : 1)
  }
})

test('429 does not replay a mutation or exceed the total budget', async () => {
  for (const replaySafe of [true, false]) {
    let time = 0
    let calls = 0
    await assert.rejects(reliableRequest(() => {
      calls++
      time += 29_000
      throw new RequestError('rate_limit', 429, '2')
    }, { replaySafe, now: () => time, sleep: async () => assert.fail('unexpected wait') }), { code: 'rate_limit' })
    assert.equal(calls, 1)
  }
})

test('HTTP classification never includes response bodies or arbitrary codes', async () => {
  for (const [status, code, expected] of [
    [401, '', 'auth'], [429, '', 'rate_limit'], [502, 'network', 'network'],
    [502, 'secret-token', 'upstream'], [504, '', 'timeout'], [400, '', 'unknown'],
  ]) {
    const response = new Response('secret-token', { status })
    const error = responseError(response, code)
    assert.equal(error.code, expected)
    assert.equal(error.message.includes('secret-token'), false)
    assert.equal(response.bodyUsed, false)
  }
  await assert.rejects(reliableRequest(() => { throw new TypeError('secret-token') }), error =>
    error.code === 'network' && !error.message.includes('secret-token'))
})
