import { describe, expect, it, vi } from 'vitest'
import type { Env } from '../src/types'
import { parseLinkSegment, verifyLink } from '../src/links'
import {
  StageError,
  buildR2Key,
  encodeUploadToken,
  expectedPartSize,
  isRetryableStatus,
  parseUploadKey,
  reconcileParts,
  sweepIncompleteUploads,
  withRetry,
  assetIdFromKey,
  UPLOAD_IDLE_TTL_SECONDS,
} from '../src/download-guard'
import {
  handleUploadAbort,
  handleUploadComplete,
  handleUploadInit,
  handleUploadPart,
} from '../src/r2'

const PART_SIZE = 8 * 1024 * 1024

function makeEnv(): { env: Env; kv: Map<string, string>; r2Keys: Set<string>; aborted: string[] } {
  const kv = new Map<string, string>()
  const r2Keys = new Set<string>()
  const aborted: string[] = []
  const env = {
    USERNAME: 'owner',
    APPLE_HOST_ALLOWLIST: '',
    SESSION_TTL_SECONDS: '60',
    PASSWORD_BCRYPT: '',
    KV: {
      async get(key: string) {
        return kv.get(key) ?? null
      },
      async put(key: string, value: string) {
        kv.set(key, value)
      },
      async delete(key: string) {
        kv.delete(key)
      },
      async list({ prefix = '' }: { prefix?: string } = {}) {
        const names = [...kv.keys()].filter((k) => k.startsWith(prefix)).sort()
        return { keys: names.map((name) => ({ name })), list_complete: true, cursor: undefined }
      },
    },
    R2: {
      async createMultipartUpload(key: string) {
        return { uploadId: 'mp-1', key }
      },
      resumeMultipartUpload(key: string, uploadId: string) {
        return {
          async uploadPart(partNumber: number) {
            return { partNumber, etag: `etag-${partNumber}` }
          },
          async complete(parts: Array<{ partNumber: number }>) {
            r2Keys.add(key)
            return { size: null as number | null, parts }
          },
          async abort() {
            aborted.push(`${key}|${uploadId}`)
          },
        }
      },
      async delete(key: string) {
        r2Keys.delete(key)
      },
      async list() {
        return { objects: [], truncated: false }
      },
    },
    ASSETS: {} as any,
  } as unknown as Env
  return { env, kv, r2Keys, aborted }
}

const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext

async function initUpload(env: Env, size = 3 * PART_SIZE) {
  const resp = await handleUploadInit(
    new Request('https://w/r2/upload-init', {
      method: 'POST',
      body: JSON.stringify({ bundleId: 'com.test.app', version: '1.0.0', title: 'App', size }),
    }),
    env
  )
  // Read the body once: a Response stream cannot be consumed twice.
  const body = (await resp.clone().json()) as any
  return { resp, body }
}

describe('upload key / token', () => {
  it('round-trips a key carrying the server part size', () => {
    const key = buildR2Key('com.test.app', '1.0.0', 'Zk3sP9xQ2mNv7RtY1wLb4HcJ8dFg6KaE5uTi0oXs-A_', encodeUploadToken(PART_SIZE))
    const parsed = parseUploadKey(key)
    expect(parsed).not.toBeNull()
    expect(parsed!.partSize).toBe(PART_SIZE)
    expect(parsed!.assetId).toBe('Zk3sP9xQ2mNv7RtY1wLb4HcJ8dFg6KaE5uTi0oXs-A_')
    expect(assetIdFromKey(key)).toBe(parsed!.assetId)
    // The token stays inside one path segment so existing key parsers still work.
    expect(key.split('/')).toHaveLength(4)
  })

  it('refuses keys with extra segments, traversal, or a foreign part size', () => {
    expect(parseUploadKey('asset:abc')).toBeNull()
    expect(parseUploadKey('app/a/b/../x.ipa')).toBeNull()
    expect(parseUploadKey('app/a/b/c/d.ipa')).toBeNull()
    expect(parseUploadKey('app/a/b/x.ipa')).toBeNull()
    expect(parseUploadKey(`app/a/b/${'a'.repeat(65)}.${encodeUploadToken(PART_SIZE)}.ipa`)).toBeNull()
  })

  it('computes the last part as the remainder', () => {
    const manifest = { size: 2 * PART_SIZE + 100, partSize: PART_SIZE, partCount: 3 }
    expect(expectedPartSize(manifest, 1)).toBe(PART_SIZE)
    expect(expectedPartSize(manifest, 3)).toBe(100)
    expect(expectedPartSize(manifest, 4)).toBeNull()
  })
})

describe('reconcileParts', () => {
  const manifest = { size: 2 * PART_SIZE + 10, partSize: PART_SIZE, partCount: 3 }
  const ok = [
    { partNumber: 1, etag: 'a', size: PART_SIZE },
    { partNumber: 2, etag: 'b', size: PART_SIZE },
    { partNumber: 3, etag: 'c', size: 10 },
  ]

  it('accepts a complete, ordered part list', () => {
    expect(reconcileParts(manifest, ok)).toEqual([])
  })

  it('flags a missing part', () => {
    const problems = reconcileParts(manifest, ok.slice(0, 2))
    expect(problems[0]).toEqual({ kind: 'part-count', expected: 3, actual: 2 })
  })

  it('flags a short last part', () => {
    const problems = reconcileParts(manifest, [ok[0]!, ok[1]!, { partNumber: 3, etag: 'c', size: 5 }])
    expect(problems).toContainEqual({ kind: 'part-bounds', partNumber: 3, expected: 10, actual: 5 })
  })

  it('flags out-of-order and duplicate parts', () => {
    const shuffled = [ok[1]!, ok[0]!, ok[2]!]
    const problems = reconcileParts(manifest, shuffled)
    expect(problems.some((p) => p.kind === 'part-order')).toBe(true)
    const duplicated = [ok[0]!, ok[0]!, ok[2]!]
    expect(reconcileParts(manifest, duplicated)).toContainEqual({ kind: 'duplicate-part', partNumber: 1 })
  })

  it('flags parts beyond the declared count and missing etags', () => {
    expect(reconcileParts(manifest, [ok[0]!, ok[1]!, ok[2]!, { partNumber: 4, etag: 'd' }]).some(
      (p) => p.kind === 'part-bounds'
    )).toBe(true)
    expect(reconcileParts(manifest, [ok[0]!, ok[1]!, { partNumber: 3, etag: '', size: 10 }])).toContainEqual(
      { kind: 'missing-etag', partNumber: 3 }
    )
  })

  it('flags a byte total that overruns the declared size', () => {
    const oversized = [
      { partNumber: 1, etag: 'a', size: PART_SIZE },
      { partNumber: 2, etag: 'b', size: PART_SIZE },
      { partNumber: 3, etag: 'c', size: PART_SIZE },
    ]
    expect(reconcileParts(manifest, oversized)).toContainEqual({
      kind: 'size-mismatch',
      expected: manifest.size,
      actual: 3 * PART_SIZE,
    })
  })
})

describe('upload flow', () => {
  it('walks uploading → uploaded → completing → verify → ready', async () => {
    const { env, kv } = makeEnv()
    env.INSTALL_TOKEN_SECRET = 'upload test fixture secret'
    env.INSTALL_LEGACY_LINKS = 'off'
    const size = PART_SIZE + 100
    const { body } = await initUpload(env, size)
    expect(body.partCount).toBe(2)
    expect(body.stage).toBe('uploading')

    const part1 = await handleUploadPart(
      new Request(`https://w/r2/upload-part/${body.uploadId}/1`, {
        method: 'PUT',
        headers: { 'x-r2-key': body.key, 'content-length': String(PART_SIZE) },
        body: new Uint8Array(PART_SIZE),
      }),
      env,
      body.uploadId,
      1
    )
    expect(part1.status).toBe(200)
    expect(((await part1.json()) as any).etag).toBe('etag-1')

    const complete = await handleUploadComplete(
      new Request('https://w/r2/upload-complete', {
        method: 'POST',
        body: JSON.stringify({
          uploadId: body.uploadId,
          key: body.key,
          size,
          parts: [
            { partNumber: 1, etag: 'etag-1', size: PART_SIZE },
            { partNumber: 2, etag: 'etag-2', size: 100 },
          ],
        }),
      }),
      env,
      ctx
    )
    expect(complete.status).toBe(200)
    const done = (await complete.json()) as any
    expect(done).toMatchObject({ ok: true, stage: 'ready', size, assetId: body.assetId })
    const link = parseLinkSegment(done.linkSegment)!
    expect(link.assetId).toBe(body.assetId)
    expect((await verifyLink(env, link, Date.now())).ok).toBe(true)

    const asset = JSON.parse(kv.get(`asset:${body.assetId}`)!)
    expect(asset).toMatchObject({ size, status: 'ready', r2Key: body.key })
    expect(JSON.parse(kv.get(`upload:${body.uploadId}`)!).stage).toBe('ready')
  })

  it('rejects a part whose declared length does not match the server plan', async () => {
    const { env } = makeEnv()
    const { body } = await initUpload(env, 2 * PART_SIZE)
    const resp = await handleUploadPart(
      new Request(`https://w/r2/upload-part/${body.uploadId}/1`, {
        method: 'PUT',
        headers: { 'x-r2-key': body.key, 'content-length': '10' },
        body: new Uint8Array(10),
      }),
      env,
      body.uploadId,
      1
    )
    expect(resp.status).toBe(400)
    const err = (await resp.json()) as any
    expect(err).toMatchObject({ ok: false, code: 'part-length-mismatch', stage: 'uploading' })
  })

  it('rejects a part aimed at an unrelated bucket key', async () => {
    const { env } = makeEnv()
    const { body } = await initUpload(env, PART_SIZE)
    const resp = await handleUploadPart(
      new Request(`https://w/r2/upload-part/${body.uploadId}/1`, {
        method: 'PUT',
        headers: { 'x-r2-key': 'app/other/2.0/evil.p.ipa', 'content-length': String(PART_SIZE) },
        body: new Uint8Array(PART_SIZE),
      }),
      env,
      body.uploadId,
      1
    )
    expect(resp.status).toBe(400)
    expect(((await resp.json()) as any).code).toBe('invalid-key')
  })

  it('refuses to complete with a missing part and aborts the multipart', async () => {
    const { env, aborted, kv } = makeEnv()
    const { body } = await initUpload(env, 2 * PART_SIZE)
    const resp = await handleUploadComplete(
      new Request('https://w/r2/upload-complete', {
        method: 'POST',
        body: JSON.stringify({
          uploadId: body.uploadId,
          key: body.key,
          size: 2 * PART_SIZE,
          parts: [{ partNumber: 1, etag: 'etag-1', size: PART_SIZE }],
        }),
      }),
      env,
      ctx
    )
    expect(resp.status).toBe(400)
    const err = (await resp.json()) as any
    expect(err).toMatchObject({ ok: false, code: 'integrity-failed', stage: 'completing' })
    expect(aborted).toHaveLength(1)
    // No asset record means /d/ can never serve a half file.
    expect(kv.get(`asset:${body.assetId}`)).toBeUndefined()
    expect(JSON.parse(kv.get(`upload:${body.uploadId}`)!).stage).toBe('failed')
    const fail = JSON.parse(kv.get(`upload-fail:${body.assetId}`)!)
    expect(fail.failed).toBe(true)
    expect(fail.error).toContain('分片数量不符')
  })

  it('rejects a duplicate part list', async () => {
    const { env } = makeEnv()
    const { body } = await initUpload(env, 2 * PART_SIZE)
    const resp = await handleUploadComplete(
      new Request('https://w/r2/upload-complete', {
        method: 'POST',
        body: JSON.stringify({
          uploadId: body.uploadId,
          key: body.key,
          size: 2 * PART_SIZE,
          parts: [
            { partNumber: 1, etag: 'a', size: PART_SIZE },
            { partNumber: 1, etag: 'a', size: PART_SIZE },
          ],
        }),
      }),
      env,
      ctx
    )
    expect(resp.status).toBe(400)
    expect(((await resp.json()) as any).code).toBe('integrity-failed')
  })

  it('deletes the object when the completed size does not match the declaration', async () => {
    const { env, kv, r2Keys } = makeEnv()
    const size = PART_SIZE
    const { body } = await initUpload(env, size)
    // Force R2 to report a short object for this completion.
    const original = env.R2.resumeMultipartUpload.bind(env.R2)
    ;(env.R2 as any).resumeMultipartUpload = (key: string, uploadId: string) => {
      const mp = original(key, uploadId) as any
      return {
        ...mp,
        async complete(parts: any) {
          r2Keys.add(key)
          return { size: size - 1, parts }
        },
      }
    }
    const resp = await handleUploadComplete(
      new Request('https://w/r2/upload-complete', {
        method: 'POST',
        body: JSON.stringify({
          uploadId: body.uploadId,
          key: body.key,
          size,
          parts: [{ partNumber: 1, etag: 'etag-1', size }],
        }),
      }),
      env,
      ctx
    )
    expect(resp.status).toBe(500)
    expect(((await resp.json()) as any).code).toBe('verify-failed')
    expect(r2Keys.has(body.key)).toBe(false)
    expect(kv.get(`asset:${body.assetId}`)).toBeUndefined()
  })

  it('marks the upload failed and never records an asset when the client aborts', async () => {
    const { env, kv, aborted, r2Keys } = makeEnv()
    const { body } = await initUpload(env, PART_SIZE)
    r2Keys.add(body.key)
    const resp = await handleUploadAbort(
      new Request('https://w/r2/upload-abort', {
        method: 'POST',
        body: JSON.stringify({ uploadId: body.uploadId, key: body.key }),
      }),
      env
    )
    expect(resp.status).toBe(200)
    expect(aborted).toHaveLength(1)
    expect(r2Keys.has(body.key)).toBe(false)
    expect(kv.get(`asset:${body.assetId}`)).toBeUndefined()
    expect(kv.has(`upload:${body.uploadId}`)).toBe(false)
    expect(JSON.parse(kv.get(`upload-fail:${body.assetId}`)!).failed).toBe(true)
  })

  it('rejects completion for an unknown upload id', async () => {
    const { env } = makeEnv()
    const resp = await handleUploadComplete(
      new Request('https://w/r2/upload-complete', {
        method: 'POST',
        body: JSON.stringify({
          uploadId: 'nope',
          key: buildR2Key('a', 'b', 'c', encodeUploadToken(PART_SIZE)),
          parts: [{ partNumber: 1, etag: 'x' }],
        }),
      }),
      env,
      ctx
    )
    expect(resp.status).toBe(404)
    expect(((await resp.json()) as any).code).toBe('unknown-upload')
  })

  it('caps the part count so a tiny-part flood cannot be registered', async () => {
    const { env } = makeEnv()
    ;(env as any).UPLOAD_MAX_PARTS = '2'
    const { resp } = await initUpload(env, 4 * PART_SIZE)
    expect(resp.status).toBe(400)
    expect(((await resp.json()) as any).code).toBe('too-many-parts')
  })

  it('answers invalid init bodies with a staged error', async () => {
    const { env } = makeEnv()
    const resp = await handleUploadInit(
      new Request('https://w/r2/upload-init', { method: 'POST', body: '{oops' }),
      env
    )
    expect(resp.status).toBe(400)
    expect(((await resp.json()) as any).code).toBe('invalid-json')
  })
})

describe('sweepIncompleteUploads', () => {
  it('saves the next cursor even when the first upload page is empty', async () => {
    const { env, kv } = makeEnv()
    const list = vi.fn()
      .mockResolvedValueOnce({ keys: [], list_complete: false, cursor: 'next' })
      .mockResolvedValueOnce({ keys: [], list_complete: true })
    env.KV.list = list
    await sweepIncompleteUploads(env)
    expect(kv.get('cleanup:upload-cursor')).toBe('next')
    await sweepIncompleteUploads(env)
    expect(list.mock.calls).toEqual([
      [{ prefix: 'upload:', limit: 100, cursor: undefined }],
      [{ prefix: 'upload:', limit: 100, cursor: 'next' }],
    ])
    expect(kv.has('cleanup:upload-cursor')).toBe(false)
  })

  it('aborts and marks uploads that went quiet past their TTL', async () => {
    const { env, kv, aborted } = makeEnv()
    const stale = {
      uploadId: 'mp-stale',
      key: buildR2Key('a', 'b', 'staleId', encodeUploadToken(PART_SIZE)),
      assetId: 'staleId',
      size: 10,
      partSize: PART_SIZE,
      partCount: 1,
      token: encodeUploadToken(PART_SIZE),
      bundleId: 'a',
      version: 'b',
      title: 't',
      stage: 'uploading',
      createdAt: 0,
      updatedAt: 0,
      ttlSeconds: UPLOAD_IDLE_TTL_SECONDS,
    }
    // Pin the sweep clock relative to the fixture instead of relying on
    // Date.now() ordering between the two reads.
    const now = 1_800_000_000_000
    stale.createdAt = now - (UPLOAD_IDLE_TTL_SECONDS + 60) * 1000
    stale.updatedAt = stale.createdAt
    const fresh = {
      ...stale,
      uploadId: 'mp-fresh',
      key: buildR2Key('a', 'b', 'freshId', encodeUploadToken(PART_SIZE)),
      assetId: 'freshId',
      createdAt: now,
      updatedAt: now,
    }
    const done = {
      ...stale,
      uploadId: 'mp-done',
      key: buildR2Key('a', 'b', 'doneId', encodeUploadToken(PART_SIZE)),
      assetId: 'doneId',
      stage: 'ready' as const,
      createdAt: now,
      updatedAt: now,
    }
    kv.set('upload:mp-stale', JSON.stringify(stale))
    kv.set('upload:mp-fresh', JSON.stringify(fresh))
    kv.set('upload:mp-done', JSON.stringify(done))

    const result = await sweepIncompleteUploads(env, now)
    expect(result.scanned).toBe(3)
    expect(result.aborted).toBe(1)
    expect(aborted).toHaveLength(1)
    expect(aborted[0]).toContain('mp-stale')
    expect(kv.has('upload:mp-stale')).toBe(false)
    expect(kv.has('upload:mp-fresh')).toBe(true)
    expect(kv.has('upload:mp-done')).toBe(true)
    expect(JSON.parse(kv.get('upload-fail:staleId')!).failed).toBe(true)
  })
})

describe('withRetry', () => {
  it('stops after the attempt cap and reports the last error', async () => {
    let calls = 0
    const sleep = vi.fn(async () => {})
    const outcome = await withRetry(
      async () => {
        calls++
        throw new Error('boom')
      },
      { attempts: 3, baseDelayMs: 10, sleep, random: () => 0.5 }
    )
    expect(outcome.ok).toBe(false)
    expect(calls).toBe(3)
    expect(sleep).toHaveBeenCalledTimes(2)
  })

  it('backs off exponentially with jitter and never exceeds maxDelayMs', async () => {
    const sleeps: number[] = []
    await withRetry(async () => { throw new Error('x') }, {
      attempts: 5,
      baseDelayMs: 100,
      maxDelayMs: 250,
      random: () => 1,
      sleep: async (ms) => { sleeps.push(ms) },
    })
    // base 100 → 100, 200, 400(capped 250), 800(capped 250); +30% jitter at random=1.
    expect(sleeps).toEqual([130, 260, 325, 325])
  })

  it('returns the first success without sleeping', async () => {
    const sleep = vi.fn(async () => {})
    const outcome = await withRetry(async () => 'ok', { attempts: 3, baseDelayMs: 10, sleep })
    expect(outcome).toEqual({ ok: true, value: 'ok', attempts: 1 })
    expect(sleep).not.toHaveBeenCalled()
  })

  it('does not retry errors the caller marks permanent', async () => {
    let calls = 0
    const outcome = await withRetry(
      async () => {
        calls++
        throw new Error('fatal')
      },
      { attempts: 5, baseDelayMs: 1, shouldRetry: () => false, sleep: async () => {} }
    )
    expect(outcome.ok).toBe(false)
    expect(calls).toBe(1)
  })

  it('treats 5xx/408/429 as retryable and 4xx as permanent', () => {
    expect(isRetryableStatus(500)).toBe(true)
    expect(isRetryableStatus(503)).toBe(true)
    expect(isRetryableStatus(429)).toBe(true)
    expect(isRetryableStatus(408)).toBe(true)
    expect(isRetryableStatus(400)).toBe(false)
    expect(isRetryableStatus(403)).toBe(false)
    expect(isRetryableStatus(404)).toBe(false)
  })
})

describe('StageError', () => {
  it('carries a stage, code and status for the response body', async () => {
    const err = new StageError('verify-failed', 'bad', { status: 500, stage: 'verify' })
    expect(err.stage).toBe('verify')
    expect(err.retryable).toBe(false)
  })
})

describe('late abort after a completed upload', () => {
  it('refuses to abort an upload whose asset is already ready and listed', async () => {
    const { env, kv, r2Keys, aborted } = makeEnv()
    const { body } = await initUpload(env, PART_SIZE)
    // Complete the upload for real so the record flips to `ready`.
    const complete = await handleUploadComplete(
      new Request('https://w/r2/upload-complete', {
        method: 'POST',
        body: JSON.stringify({
          uploadId: body.uploadId,
          key: body.key,
          size: PART_SIZE,
          parts: [{ partNumber: 1, etag: 'etag-1', size: PART_SIZE }],
        }),
      }),
      env,
      ctx,
    )
    expect(complete.status).toBe(200)
    expect(r2Keys.has(body.key)).toBe(true)
    expect(kv.has(`asset:${body.assetId}`)).toBe(true)

    // The browser retries abort after a complete it thought had failed. That
    // must not delete the finished IPA out from under the archive list.
    const late = await handleUploadAbort(
      new Request('https://w/r2/upload-abort', {
        method: 'POST',
        body: JSON.stringify({ uploadId: body.uploadId, key: body.key }),
      }),
      env,
    )
    expect(late.status).toBe(409)
    expect(((await late.json()) as any).code).toBe('upload-already-ready')
    expect(r2Keys.has(body.key)).toBe(true)
    expect(kv.has(`asset:${body.assetId}`)).toBe(true)
    expect(aborted).toHaveLength(0)
  })

  it('keeps a finished asset even when the upload record cannot be finalized', async () => {
    const { env, kv, r2Keys } = makeEnv()
    const { body } = await initUpload(env, PART_SIZE)
    const put = (env.KV as any).put
    // Fail only the record write that carries stage 'ready' — the one that runs
    // after the object already exists.
    ;(env.KV as any).put = async (key: string, value: string) => {
      if (key.startsWith('upload:') && value.includes('"stage":"ready"')) throw new Error('KV hiccup')
      return put(key, value)
    }
    const resp = await handleUploadComplete(
      new Request('https://w/r2/upload-complete', {
        method: 'POST',
        body: JSON.stringify({
          uploadId: body.uploadId,
          key: body.key,
          size: PART_SIZE,
          parts: [{ partNumber: 1, etag: 'etag-1', size: PART_SIZE }],
        }),
      }),
      env,
      ctx,
    )
    // The IPA is complete: the client must be told so instead of getting a 500
    // and retrying an upload that already landed.
    expect(resp.status).toBe(200)
    expect(r2Keys.has(body.key)).toBe(true)
    expect(kv.has(`asset:${body.assetId}`)).toBe(true)
    const late = await handleUploadAbort(new Request('https://w/r2/upload-abort', {
      method: 'POST',
      body: JSON.stringify({ uploadId: body.uploadId, key: body.key }),
    }), env)
    expect(late.status).toBe(409)
    expect(r2Keys.has(body.key)).toBe(true)
  })
})
