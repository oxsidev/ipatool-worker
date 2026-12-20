import assert from 'node:assert/strict'
import test from 'node:test'
import { uploadMultipart } from '../utils/r2Upload.js'

const PART_SIZE = 8 * 1024 * 1024

function makeBytes(size) {
  const bytes = new Uint8Array(size)
  for (let i = 0; i < size; i++) bytes[i] = i % 251
  return bytes
}

/**
 * Minimal fetch stub. `parts` maps part number → array of behaviours to pop;
 * 'ok' answers with an etag, '5xx' answers 500, 'network' throws.
 */
function makeFetch({ partCount, key = 'app/com.test/1.0/abc.pOA.ipa', completeStatus = 200, completeBody } = {}) {
  const calls = []
  const behaviours = new Map()
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, method: init.method || 'GET' })
    if (url === '/r2/upload-init') {
      return new Response(JSON.stringify({ assetId: 'abc', key, uploadId: 'mp-1', partSize: PART_SIZE, partCount }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    if (url.startsWith('/r2/upload-part/')) {
      const partNumber = Number(url.split('/').pop())
      const queue = behaviours.get(partNumber) || []
      const next = queue.shift() || 'ok'
      if (next === 'network') throw new TypeError('network down')
      if (next === '5xx') return new Response('boom', { status: 500 })
      return new Response(JSON.stringify({ partNumber, etag: `etag-${partNumber}` }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    if (url === '/r2/upload-abort') {
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }
    if (url === '/r2/upload-complete') {
      return new Response(JSON.stringify(completeBody ?? { ok: true, assetId: 'abc', size: undefined }), {
        status: completeStatus,
        headers: { 'content-type': 'application/json' },
      })
    }
    throw new Error(`unexpected url ${url}`)
  }
  return { fetchImpl, calls, behaviours, setPartBehaviour: (n, list) => behaviours.set(n, list) }
}

test('uploads every part and returns the asset id', async () => {
  const stub = makeFetch({ partCount: 2 })
  const bytes = makeBytes(PART_SIZE + 10)
  const stages = []
  const result = await uploadMultipart({
    bytes,
    bundleId: 'com.test',
    version: '1.0',
    title: 'App',
    fetchImpl: stub.fetchImpl,
    onStage: ({ stage }) => stages.push(stage),
  })
  assert.equal(result.assetId, 'abc')
  assert.equal(stub.calls.filter((c) => c.url.startsWith('/r2/upload-part/')).length, 2)
  assert.ok(stages.includes('r2-complete'))
  assert.ok(!stub.calls.some((c) => c.url === '/r2/upload-abort'))
})

test('retries a transient part failure instead of failing the upload', async () => {
  const stub = makeFetch({ partCount: 1 })
  stub.setPartBehaviour(1, ['5xx', 'ok'])
  const result = await uploadMultipart({
    bytes: makeBytes(PART_SIZE),
    bundleId: 'com.test',
    version: '1.0',
    title: 'App',
    fetchImpl: stub.fetchImpl,
  })
  assert.equal(result.assetId, 'abc')
  assert.equal(stub.calls.filter((c) => c.url.startsWith('/r2/upload-part/')).length, 2)
})

test('aborts the upload and reports the upload stage when a part keeps failing', async () => {
  const stub = makeFetch({ partCount: 2 })
  stub.setPartBehaviour(2, ['5xx', '5xx', '5xx'])
  await assert.rejects(
    uploadMultipart({
      bytes: makeBytes(PART_SIZE + 10),
      bundleId: 'com.test',
      version: '1.0',
      title: 'App',
      fetchImpl: stub.fetchImpl,
    }),
    (err) => {
      assert.equal(err.stage, 'upload')
      assert.match(err.message, /分片 2 上传失败/)
      return true
    },
  )
  assert.ok(stub.calls.some((c) => c.url === '/r2/upload-abort'), 'partial multipart is aborted')
  assert.ok(!stub.calls.some((c) => c.url === '/r2/upload-complete'), 'never finalises a short upload')
})

test('a completion rejected by the server surfaces its staged error', async () => {
  const stub = makeFetch({
    partCount: 1,
    completeStatus: 400,
    completeBody: { ok: false, stage: 'completing', code: 'integrity-failed', error: '分片数量不符：应为 2，实际 1' },
  })
  await assert.rejects(
    uploadMultipart({
      bytes: makeBytes(PART_SIZE),
      bundleId: 'com.test',
      version: '1.0',
      title: 'App',
      fetchImpl: stub.fetchImpl,
    }),
    (err) => {
      assert.equal(err.stage, 'upload')
      assert.match(err.message, /分片数量不符/)
      return true
    },
  )
})

test('a stored size that disagrees with the local size is a failure', async () => {
  const stub = makeFetch({ partCount: 1, completeBody: { ok: true, assetId: 'abc', size: 10 } })
  await assert.rejects(
    uploadMultipart({
      bytes: makeBytes(PART_SIZE),
      bundleId: 'com.test',
      version: '1.0',
      title: 'App',
      fetchImpl: stub.fetchImpl,
    }),
    /上传大小不一致/,
  )
})

test('init failures are staged and retryable only for server errors', async () => {
  const fetchImpl = async () => new Response('nope', { status: 500 })
  await assert.rejects(
    uploadMultipart({ bytes: makeBytes(10), bundleId: 'a', version: '1', title: 't', fetchImpl }),
    (err) => {
      assert.equal(err.stage, 'upload')
      assert.equal(err.retryable, true)
      return true
    },
  )
  const forbidden = async () => new Response(JSON.stringify({ error: 'forbidden' }), { status: 403 })
  await assert.rejects(
    uploadMultipart({ bytes: makeBytes(10), bundleId: 'a', version: '1', title: 't', fetchImpl: forbidden }),
    (err) => {
      assert.equal(err.retryable, false)
      return true
    },
  )
})
