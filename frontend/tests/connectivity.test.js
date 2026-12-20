import test from 'node:test'
import assert from 'node:assert/strict'
import {
  OFFLINE,
  OFFLINE_ERROR,
  ONLINE,
  PROBE_PATH,
  STALE_AFTER_MS,
  STATE_TEXT,
  WEAK,
  createConnectivity,
  isOfflineError,
  probeOrigin,
  startHeartbeat,
} from '../utils/connectivity.js'

test('offline wins over any timestamp, a fresh confirmation is online', () => {
  assert.equal(createConnectivity({ online: false, confirmedAt: 10_000, now: () => 12_000 }), OFFLINE)
  assert.equal(createConnectivity({ online: true, confirmedAt: 10_000, now: () => 12_000 }), ONLINE)
})

test('a browser claiming to be online without a recent confirmation is weak', () => {
  assert.equal(createConnectivity({ online: true, confirmedAt: 0, now: () => 1000 }), WEAK)
  const now = 100_000
  assert.equal(
    createConnectivity({ online: true, confirmedAt: now - STALE_AFTER_MS + 1, now: () => now }),
    ONLINE,
  )
  assert.equal(
    createConnectivity({ online: true, confirmedAt: now - STALE_AFTER_MS, now: () => now }),
    WEAK,
  )
})

test('every banner state has copy and none of it ends in a full stop', () => {
  for (const state of [OFFLINE, WEAK]) {
    const { title, detail, retry } = STATE_TEXT[state]
    assert.ok(title && detail && retry)
    for (const line of [title, detail, retry]) {
      assert.doesNotMatch(line, /[。.!！]$/)
    }
  }
  assert.equal(STATE_TEXT[OFFLINE].retry, '恢复后重试')
})

test('network errors are recognised as offline, HTTP errors are not', () => {
  const network = Object.assign(new Error(OFFLINE_ERROR), { code: 'network' })
  const flagged = Object.assign(new Error('x'), { offline: true })
  const auth = Object.assign(new Error('授权失败'), { code: 'auth', status: 401 })
  assert.equal(isOfflineError(network), true)
  assert.equal(isOfflineError(flagged), true)
  assert.equal(isOfflineError(auth), false)
  assert.equal(isOfflineError(new TypeError('Failed to fetch')), false)
  assert.equal(isOfflineError(undefined), false)
})

test('probe resolves true when the origin answers and false when it does not', async () => {
  const urls = []
  const ok = await probeOrigin(async (url, options) => {
    urls.push([url, options])
    return { ok: true }
  }, { base: 'https://ipa.example' })
  assert.equal(ok, true)
  assert.equal(urls[0][0], `https://ipa.example${PROBE_PATH}`)
  assert.equal(urls[0][1].method, 'HEAD')
  assert.equal(urls[0][1].cache, 'no-store')

  const failed = await probeOrigin(async () => { throw new TypeError('Failed to fetch') }, {
    base: 'https://ipa.example',
  })
  assert.equal(failed, false)
})

test('probe aborting on timeout counts as unreachable and clears its timer', async () => {
  const cleared = []
  const result = await probeOrigin((url, { signal }) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })))
  }), {
    base: 'https://ipa.example',
    // Fire the timeout before the request settles, like a real hung socket.
    setTimer: (fn) => { queueMicrotask(fn); return 1 },
    clearTimer: (id) => cleared.push(id),
  })
  assert.equal(result, false)
  assert.deepEqual(cleared, [1])
})

test('heartbeat reports recovery only once and re-arms after a failed beat', async () => {
  // The heartbeat fires one beat itself at construction; that beat and every
  // beat below take their answer from this queue.
  const pending = []
  const visible = []
  const hidden = []
  let clock = 5_000
  const controller = startHeartbeat({
    // The stand-in must settle asynchronously: probeOrigin is an async function,
    // so an instantly-resolved request leaks into the next await.
    request: () => new Promise((resolve, reject) => {
      const ok = pending.shift()
      setImmediate(() => (ok ? resolve({ ok: true }) : reject(new TypeError('Failed to fetch'))))
    }),
    base: 'https://ipa.example',
    now: () => (clock += 1000),
    schedule: () => 1,
    unschedule: () => {},
    documentRef: null,
    onVisibleChange: ({ at }) => visible.push(at),
    onHiddenChange: () => hidden.push(clock),
  })

  const answer = (ok) => {
    pending.push(ok)
    return controller.beat()
  }

  // the immediate first beat finds nothing
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(visible.length, 0)
  assert.equal(hidden.length, 1)

  await answer(true)
  assert.equal(visible.length, 1)
  assert.equal(typeof visible[0], 'number')

  await answer(true)
  assert.equal(visible.length, 1, 'a still-healthy heartbeat does not re-announce')

  await answer(false)
  assert.equal(hidden.length, 2)

  await answer(true)
  assert.equal(visible.length, 2)

  controller.stop()
})

test('the heartbeat pauses while the tab is hidden and stops for good on demand', async () => {
  let visibleState = 'hidden'
  const listeners = new Map()
  let scheduled = 0
  let cleared = 0
  let beats = 0
  const controller = startHeartbeat({
    request: async () => { beats++; return { ok: true } },
    base: 'https://ipa.example',
    schedule: () => { scheduled++; return scheduled },
    unschedule: () => { cleared++ },
    documentRef: {
      get visibilityState() { return visibleState },
      addEventListener: (name, cb) => listeners.set(name, cb),
      removeEventListener: (name) => listeners.delete(name),
    },
  })

  // Nothing runs in a background tab: every beat is a request to our origin.
  assert.equal(scheduled, 0)
  assert.equal(beats, 0)

  visibleState = 'visible'
  listeners.get('visibilitychange')()
  assert.equal(scheduled, 1)
  assert.ok(beats >= 1)

  visibleState = 'hidden'
  listeners.get('visibilitychange')()
  assert.equal(cleared, 1)
  assert.equal(listeners.has('visibilitychange'), true, 'still listening so it can resume')

  controller.stop()
  assert.equal(listeners.has('visibilitychange'), false)
  // Calling stop twice used to recurse into itself.
  assert.doesNotThrow(() => controller.stop())
})

test('scheduled heartbeat backs off after an outage and resets on recovery', async () => {
  let time = 0
  let calls = 0
  let tick
  let reachable = false
  const heartbeat = startHeartbeat({
    now: () => time,
    request: async () => {
      calls++
      if (!reachable) throw new Error('offline')
    },
    schedule: fn => { tick = fn; return 1 },
    unschedule: () => {},
  })
  const settle = () => new Promise(resolve => setImmediate(resolve))
  await settle()
  time = 10_000
  tick()
  assert.equal(calls, 1)
  time = 20_000
  reachable = true
  tick()
  await settle()
  assert.equal(calls, 2)
  time = 30_000
  tick()
  await settle()
  assert.equal(calls, 3)
  heartbeat.stop()
})
