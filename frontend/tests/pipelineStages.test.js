import assert from 'node:assert/strict'
import test from 'node:test'
import {
  MAX_LOG_LINES,
  PipelineError,
  appendLog,
  assertCompleteDownload,
  assertUploadedSize,
  isRetryableError,
  isRetryableStatus,
  runStage,
  withRetry,
} from '../utils/pipelineStages.js'

test('a failed stage names the step and keeps the reason readable', async () => {
  await assert.rejects(
    runStage('cdn-fetch', async () => {
      throw new Error('CDN 分段 0-8388607 失败（HTTP 503）')
    }),
    (err) => {
      assert.ok(err instanceof PipelineError)
      assert.equal(err.stage, 'cdn-fetch')
      assert.equal(err.stageLabel, '拉取 CDN')
      assert.equal(err.toUserMessage(), '拉取 CDN失败：CDN 分段 0-8388607 失败（HTTP 503）')
      return true
    },
  )
})

test('a stage that already carries more detail is not re-wrapped', async () => {
  const original = new PipelineError('upload', '分片 3 上传失败', { retryable: true })
  await assert.rejects(runStage('upload', async () => { throw original }), (err) => err === original)
})

test('purchase-required and Apple failures keep their flags', async () => {
  const apple = { customerMessage: '需要购买' }
  await assert.rejects(
    runStage('authorize', async () => {
      const err = new Error('需要购买')
      err.purchaseRequired = true
      err.purchaseState = 'not-purchased'
      err.appleResult = apple
      throw err
    }),
    (err) => {
      assert.equal(err.purchaseRequired, true)
      assert.equal(err.purchaseState, 'not-purchased')
      assert.equal(err.appleResult, apple)
      return true
    },
  )
})

test('only transient failures are retried, with a bounded attempt count', async () => {
  assert.equal(isRetryableStatus(500), true)
  assert.equal(isRetryableStatus(429), true)
  assert.equal(isRetryableStatus(408), true)
  assert.equal(isRetryableStatus(404), false)
  assert.equal(isRetryableStatus(400), false)
  assert.equal(isRetryableError(new TypeError('network')), true)
  assert.equal(isRetryableError(Object.assign(new Error('x'), { retryable: false })), false)

  let calls = 0
  const delays = []
  await assert.rejects(
    withRetry(async () => {
      calls++
      throw new TypeError('network')
    }, { attempts: 3, baseDelayMs: 10, sleep: async (ms) => { delays.push(ms) }, random: () => 0.5 }),
    /network/,
  )
  assert.equal(calls, 3, 'retries stop at the attempt cap')
  assert.equal(delays.length, 2)
})

test('a permanent failure is not retried at all', async () => {
  let calls = 0
  await assert.rejects(
    withRetry(async () => {
      calls++
      throw Object.assign(new Error('403'), { status: 403 })
    }, { attempts: 5, baseDelayMs: 1, sleep: async () => {} }),
    /403/,
  )
  assert.equal(calls, 1)
})

test('retry returns the first success without sleeping', async () => {
  const delays = []
  const value = await withRetry(async () => 'ok', { attempts: 3, sleep: async (ms) => { delays.push(ms) } })
  assert.equal(value, 'ok')
  assert.equal(delays.length, 0)
})

test('backoff is bounded by maxDelayMs', async () => {
  const delays = []
  await assert.rejects(
    withRetry(async () => { throw new TypeError('net') }, {
      attempts: 5,
      baseDelayMs: 100,
      maxDelayMs: 250,
      random: () => 1,
      sleep: async (ms) => { delays.push(ms) },
    }),
    /net/,
  )
  assert.deepEqual(delays, [130, 260, 325, 325])
})

test('a short download is a staged, retryable failure rather than a silent success', () => {
  assert.throws(
    () => assertCompleteDownload({ received: 100, total: 200 }),
    (err) => {
      assert.equal(err.stage, 'cdn-fetch')
      assert.equal(err.retryable, true)
      assert.match(err.message, /下载不完整.*100.*200/)
      return true
    },
  )
  assert.throws(() => assertCompleteDownload({ received: 1, total: 0 }), /CDN 未提供有效文件大小/)
  assert.doesNotThrow(() => assertCompleteDownload({ received: 200, total: 200 }))
})

test('an upload whose stored size disagrees is rejected', () => {
  assert.throws(
    () => assertUploadedSize({ declared: 100, stored: 99 }),
    (err) => err.stage === 'upload' && /上传大小不一致/.test(err.message),
  )
  assert.doesNotThrow(() => assertUploadedSize({ declared: 100, stored: 100 }))
  assert.doesNotThrow(() => assertUploadedSize({ declared: 100, stored: undefined }))
})

test('the download log keeps only the newest lines', () => {
  let log = ''
  for (let i = 0; i < 500; i++) log = appendLog(log, `[download] chunk ${i}`)

  const lines = log.trimEnd().split('\n')
  assert.equal(lines.length, MAX_LOG_LINES)
  assert.equal(lines.at(-1), '[download] chunk 499')
  // The oldest lines are the ones dropped, so the panel keeps what just happened.
  assert.equal(lines[0], `[download] chunk ${500 - MAX_LOG_LINES}`)
})

test('a bounded log still records a short run in full', () => {
  let log = ''
  log = appendLog(log, 'a')
  log = appendLog(log, 'b')
  assert.equal(log, 'a\nb\n')
})
