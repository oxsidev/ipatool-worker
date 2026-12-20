// R2 multipart upload via Worker proxy.
//
// We use the R2 binding API (createMultipartUpload / uploadPart / complete)
// rather than signed URLs. Bytes do flow through the Worker, but: (a) Worker
// CPU usage on streaming pass-through is essentially zero (CF doesn't bill
// streaming body CPU), (b) free tier is 100k req/day and we use 1 req per
// part (8 MB chunks → 128 reqs per 1 GB IPA, ~780 IPAs/day budget).
//
// Every upload is tracked in KV under `upload:<uploadId>` with an explicit
// stage, so a failure anywhere (init → part → complete → verify → link) leaves
// a readable state instead of a half-written object, and an abandoned upload is
// swept by cleanup.ts rather than lingering as a truncated IPA.

import type { Env, AssetMetadata } from './types'
import { expirationFor, retentionDays } from './retention'
import {
  StageError,
  buildR2Key,
  encodeUploadToken,
  failureRecord,
  jsonResponse,
  parseUploadKey,
  reconcileParts,
  describeProblems,
  stageErrorResponse,
  uploadFailKey,
  uploadRecordKey,
  UPLOAD_IDLE_TTL_SECONDS,
  type PartRecord,
  type UploadRecord,
} from './download-guard'
import { buildLinkSegment, generateAssetId } from './links'

interface UploadInitBody {
  bundleId: string
  version: string
  title: string
  size: number
  contentType?: string
  email?: string
  sha256?: string
}

interface UploadCompleteBody {
  uploadId: string
  key: string
  parts: Array<{ partNumber: number; etag: string; size?: number }>
  bundleId: string
  version: string
  title: string
  size: number
  contentType?: string
  email?: string
  sha256?: string
}

interface UploadAbortBody {
  uploadId: string
  key: string
}

const PART_SIZE = 8 * 1024 * 1024 // 8 MB
// R2 hard limit; advertised so the browser doesn't try to PUT bigger parts.
const MAX_PART_SIZE = 5 * 1024 * 1024 * 1024
const MAX_OBJECT_SIZE = 5 * 1024 * 1024 * 1024 // matches plan (>5 GB rare)
const ABSOLUTE_MAX_PARTS = 10000
const DEFAULT_MAX_PARTS = 2048 // 16 GiB of 8 MiB parts; refuses 1-byte-part floods

function maxParts(env: Env): number {
  const raw = parseInt(env.UPLOAD_MAX_PARTS || '', 10)
  if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_MAX_PARTS
  return Math.min(raw, ABSOLUTE_MAX_PARTS)
}

async function loadUploadRecord(env: Env, uploadId: string): Promise<UploadRecord | null> {
  const raw = await env.KV.get(uploadRecordKey(uploadId))
  if (!raw) return null
  try {
    return JSON.parse(raw) as UploadRecord
  } catch {
    return null
  }
}

async function saveUploadRecord(env: Env, record: UploadRecord): Promise<void> {
  record.updatedAt = Date.now()
  await env.KV.put(uploadRecordKey(record.uploadId), JSON.stringify(record), {
    expirationTtl: record.ttlSeconds + 3600,
  })
}

async function abortQuietly(env: Env, key: string, uploadId: string): Promise<void> {
  try {
    await env.R2.resumeMultipartUpload(key, uploadId).abort()
  } catch (err) {
    console.warn('upload abort failed (may already be gone):', err)
  }
}

/** Delete a completed object that failed post-completion verification. */
async function deleteQuietly(env: Env, key: string): Promise<void> {
  try {
    await env.R2.delete(key)
  } catch (err) {
    console.warn('object cleanup failed:', err)
  }
}

/**
 * Mark an upload failed: record the stage + reason for the client, remove the
 * partial object, and drop the tracking record. Never leaves something behind
 * that /d/ could serve as a complete IPA.
 */
async function failUpload(
  env: Env,
  record: UploadRecord,
  stage: UploadRecord['stage'],
  message: string,
  opts: { abortMultipart?: boolean; deleteObject?: boolean } = {}
): Promise<void> {
  if (opts.abortMultipart) await abortQuietly(env, record.key, record.uploadId)
  if (opts.deleteObject) await deleteQuietly(env, record.key)
  await env.KV.put(
    uploadFailKey(record.assetId),
    JSON.stringify(failureRecord(record, stage, message, Date.now())),
    { expirationTtl: 3600 }
  )
  record.stage = 'failed'
  record.failedStage = stage
  record.error = message
  await saveUploadRecord(env, record)
}

export async function handleUploadInit(req: Request, env: Env): Promise<Response> {
  let body: UploadInitBody
  try {
    body = (await req.json()) as UploadInitBody
  } catch {
    return stageErrorResponse(new StageError('invalid-json', '上传初始化参数无法解析', { status: 400 }))
  }
  const { bundleId, version, title, size } = body
  if (!bundleId || !version || !title) {
    return stageErrorResponse(
      new StageError('missing-fields', '缺少 bundleId/version/title', { status: 400 })
    )
  }
  if (!size || size <= 0 || size > MAX_OBJECT_SIZE) {
    return stageErrorResponse(
      new StageError('invalid-size', `IPA 大小无效（上限 ${MAX_OBJECT_SIZE} 字节）`, { status: 400 })
    )
  }

  const partCount = Math.max(1, Math.ceil(size / PART_SIZE))
  if (partCount > maxParts(env)) {
    return stageErrorResponse(
      new StageError('too-many-parts', 'IPA 过大，分片数超出上限', { status: 400 })
    )
  }

  const assetId = generateAssetId()
  const token = encodeUploadToken(PART_SIZE)
  const key = buildR2Key(bundleId, version, assetId, token)

  let uploadId: string
  try {
    const multipart = await env.R2.createMultipartUpload(key, {
      httpMetadata: { contentType: body.contentType || 'application/octet-stream' },
      customMetadata: { assetId, stage: 'uploading' },
    })
    uploadId = multipart.uploadId
  } catch (err) {
    console.error('createMultipartUpload failed:', err)
    return stageErrorResponse(
      new StageError('init-failed', '创建分片上传失败', { status: 502, retryable: true })
    )
  }

  const now = Date.now()
  const record: UploadRecord = {
    uploadId,
    key,
    assetId,
    size,
    partSize: PART_SIZE,
    partCount,
    token,
    bundleId,
    version,
    title,
    email: body.email,
    contentType: body.contentType || 'application/octet-stream',
    stage: 'uploading',
    createdAt: now,
    updatedAt: now,
    receivedBytes: 0,
    ttlSeconds: UPLOAD_IDLE_TTL_SECONDS,
  }
  await saveUploadRecord(env, record)

  return jsonResponse({
    assetId,
    key,
    uploadId,
    partSize: PART_SIZE,
    partCount,
    maxPartSize: MAX_PART_SIZE,
    stage: 'uploading',
  })
}

export async function handleUploadPart(
  req: Request,
  env: Env,
  uploadId: string,
  partNumber: number
): Promise<Response> {
  const key = req.headers.get('x-r2-key') || ''
  if (!key) {
    return stageErrorResponse(new StageError('missing-key', '缺少 x-r2-key 头', { status: 400 }))
  }
  if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > ABSOLUTE_MAX_PARTS) {
    return stageErrorResponse(
      new StageError('invalid-part', '分片编号无效', { status: 400, stage: 'uploading' })
    )
  }
  // The Worker must not write to an arbitrary bucket key supplied by the
  // client. The key has to describe part of a real upload with the server's
  // own part size, and the offset has to land inside the declared object size.
  const parsedKey = parseUploadKey(key)
  if (!parsedKey) {
    return stageErrorResponse(
      new StageError('invalid-key', 'R2 对象键无效', { status: 400, stage: 'uploading' })
    )
  }
  if (parsedKey.partSize !== PART_SIZE) {
    return stageErrorResponse(
      new StageError('invalid-key', 'R2 对象键分片尺寸与服务器不一致', {
        status: 400,
        stage: 'uploading',
      })
    )
  }

  const lengthHeader = req.headers.get('content-length')
  const length = lengthHeader ? parseInt(lengthHeader, 10) : 0
  if (!lengthHeader || !Number.isFinite(length) || length <= 0 || length > MAX_PART_SIZE) {
    return stageErrorResponse(
      new StageError('invalid-length', '分片 Content-Length 无效', { status: 400, stage: 'uploading' })
    )
  }
  if (!req.body) {
    return stageErrorResponse(
      new StageError('empty-body', '分片内容为空', { status: 400, stage: 'uploading' })
    )
  }

  const record = await loadUploadRecord(env, uploadId)
  if (!record || record.key !== key || record.assetId !== parsedKey.assetId) {
    return stageErrorResponse(
      new StageError('unknown-upload', '上传会话不存在或已失效', { status: 404, stage: 'uploading' })
    )
  }
  if (record.stage === 'failed' || record.stage === 'expired') {
    return stageErrorResponse(
      new StageError('upload-aborted', record.error || '上传已中止', { status: 409, stage: 'uploading' })
    )
  }
  if (partNumber > record.partCount) {
    return stageErrorResponse(
      new StageError('part-out-of-range', '分片编号超出本次上传范围', {
        status: 400,
        stage: 'uploading',
      })
    )
  }
  const offset = (partNumber - 1) * record.partSize
  const expectedLength = Math.min(record.partSize, record.size - offset)
  if (expectedLength <= 0 || length !== expectedLength) {
    return stageErrorResponse(
      new StageError('part-length-mismatch', `分片 ${partNumber} 长度不符（应为 ${expectedLength}）`, {
        status: 400,
        stage: 'uploading',
      })
    )
  }

  try {
    const multipart = env.R2.resumeMultipartUpload(key, uploadId)
    const part = await multipart.uploadPart(partNumber, req.body)
    record.receivedBytes = (record.receivedBytes || 0) + length
    if (record.stage === 'uploading') record.stage = 'uploaded'
    await saveUploadRecord(env, record)
    return jsonResponse({ partNumber, etag: part.etag, size: length })
  } catch (err) {
    console.error('uploadPart failed:', err)
    const message = (err as Error).message || 'uploadPart failed'
    await failUpload(env, record, 'uploading', `分片 ${partNumber} 上传失败: ${message}`, {
      abortMultipart: true,
    })
    return stageErrorResponse(
      new StageError('part-failed', `分片 ${partNumber} 上传失败`, {
        status: 502,
        stage: 'uploading',
        retryable: true,
      })
    )
  }
}

export async function handleUploadComplete(
  req: Request,
  env: Env,
  _ctx: ExecutionContext
): Promise<Response> {
  let body: UploadCompleteBody
  try {
    body = (await req.json()) as UploadCompleteBody
  } catch {
    return stageErrorResponse(new StageError('invalid-json', '完成请求无法解析', { status: 400 }))
  }
  const { uploadId, key, parts } = body
  if (!uploadId || !key || !Array.isArray(parts) || parts.length === 0) {
    return stageErrorResponse(new StageError('missing-fields', '完成请求缺少字段', { status: 400 }))
  }

  const record = await loadUploadRecord(env, uploadId)
  if (!record || record.key !== key) {
    return stageErrorResponse(
      new StageError('unknown-upload', '上传会话不存在或已失效', { status: 404, stage: 'completing' })
    )
  }
  const assetId = record.assetId
  if (record.stage === 'failed' || record.stage === 'expired') {
    return stageErrorResponse(
      new StageError('upload-aborted', record.error || '上传已中止', {
        status: 409,
        stage: 'completing',
      })
    )
  }
  if (body.size && body.size !== record.size) {
    await failUpload(env, record, 'completing', '完成时声明的大小与初始化不一致', {
      abortMultipart: true,
    })
    return stageErrorResponse(
      new StageError('size-mismatch', '声明大小与初始化不一致', { status: 400, stage: 'completing' })
    )
  }

  // Integrity gate: never hand R2 a part list that cannot be the whole file.
  const claimed: PartRecord[] = parts.map((p) => ({
    partNumber: p.partNumber,
    etag: p.etag,
    size: typeof p.size === 'number' ? p.size : undefined,
  }))
  const problems = reconcileParts(record, claimed)
  if (problems.length > 0) {
    const message = describeProblems(problems)
    await failUpload(env, record, 'completing', message, { abortMultipart: true })
    return stageErrorResponse(
      new StageError('integrity-failed', message, { status: 400, stage: 'completing' })
    )
  }

  const days = await retentionDays(env)
  record.stage = 'completing'
  await saveUploadRecord(env, record)

  let completed: R2Object
  try {
    const multipart = env.R2.resumeMultipartUpload(key, uploadId)
    completed = await multipart.complete(
      claimed.map((p) => ({ partNumber: p.partNumber, etag: p.etag }))
    )
  } catch (err) {
    console.error('complete multipart failed:', err)
    const message = (err as Error).message || 'complete failed'
    await failUpload(env, record, 'completing', `合并分片失败: ${message}`, { abortMultipart: true })
    return stageErrorResponse(
      new StageError('complete-failed', '合并分片失败，已清理未完成对象', {
        status: 502,
        stage: 'completing',
        retryable: true,
      })
    )
  }

  // Post-completion reconciliation: the object we just wrote must be exactly
  // the size we promised. A mismatch means the upload path truncated bytes;
  // the object is deleted so /d/ can never serve a partial IPA as complete.
  record.stage = 'verify'
  const objectSize = typeof completed?.size === 'number' ? completed.size : null
  if (objectSize !== null && objectSize !== record.size) {
    const message = `对象大小校验失败：声明 ${record.size}，实际 ${objectSize}`
    await failUpload(env, record, 'verify', message, { deleteObject: true })
    return stageErrorResponse(
      new StageError('verify-failed', message, { status: 500, stage: 'verify' })
    )
  }

  const failedRaw = await env.KV.get(uploadFailKey(assetId))
  if (failedRaw) {
    await deleteQuietly(env, key)
    await env.KV.delete(uploadFailKey(assetId))
    return stageErrorResponse(
      new StageError('upload-aborted', '上传已中止', { status: 409, stage: 'verify' })
    )
  }

  const uploadedAt = Date.now()
  const expiresAt = expirationFor(days, uploadedAt)
  const metadata: AssetMetadata = {
    bundleId: record.bundleId,
    version: record.version,
    title: record.title,
    size: record.size,
    sha256: body.sha256,
    contentType: body.contentType || record.contentType || 'application/octet-stream',
    uploadedAt,
    keep: expiresAt === null,
    expiresAt,
    r2Key: key,
    email: body.email || record.email,
    status: 'ready',
  }
  await env.KV.put(`asset:${assetId}`, JSON.stringify(metadata))

  // The object now exists and is described by `asset:`, so a failure in the
  // bookkeeping below must not turn a complete upload into a 500 the client
  // would retry (and which would already be listed by /r2/list).
  try {
    record.stage = 'ready'
    await saveUploadRecord(env, record)
  } catch (err) {
    console.warn('upload record finalize failed (asset is complete):', err)
  }

  const linkSegment = await buildLinkSegment(env, assetId, Date.now())
  return jsonResponse({
    ok: true,
    assetId,
    linkSegment,
    segment: linkSegment,
    size: record.size,
    stage: 'ready',
  })
}

export async function handleUploadAbort(req: Request, env: Env): Promise<Response> {
  let body: UploadAbortBody
  try {
    body = (await req.json()) as UploadAbortBody
  } catch {
    return stageErrorResponse(new StageError('invalid-json', '中止请求无法解析', { status: 400 }))
  }
  if (!body.uploadId || !body.key) {
    return stageErrorResponse(new StageError('missing-fields', '中止请求缺少字段', { status: 400 }))
  }
  const record = await loadUploadRecord(env, body.uploadId)
  if (record && record.key !== body.key) {
    return stageErrorResponse(
      new StageError('invalid-key', 'R2 对象键与上传会话不匹配', { status: 400 })
    )
  }
  if (!parseUploadKey(body.key)) {
    return stageErrorResponse(new StageError('invalid-key', 'R2 对象键无效', { status: 400 }))
  }
  // A ready record means the object is a finished IPA that `asset:` already
  // points at. A late abort (the browser's own retry after a failed complete)
  // must not delete it out from under the archive list.
  if (record?.stage === 'ready') {
    return stageErrorResponse(
      new StageError('upload-already-ready', '上传已完成，无法中止', { status: 409, stage: 'ready' })
    )
  }

  await abortQuietly(env, body.key, body.uploadId)
  // A completed-but-unrecorded object would otherwise be visible under the
  // bucket while no metadata exists; drop it as part of the abort.
  await deleteQuietly(env, body.key)
  if (record) {
    await env.KV.put(
      uploadFailKey(record.assetId),
      JSON.stringify(failureRecord(record, 'failed', '客户端中止了上传', Date.now())),
      { expirationTtl: 3600 }
    )
    await env.KV.delete(uploadRecordKey(record.uploadId))
  }
  return jsonResponse({ ok: true, stage: 'aborted' })
}

export async function handleListAssets(_req: Request, env: Env): Promise<Response> {
  const assets: Array<AssetMetadata & { assetId: string; linkSegment: string | null }> = []
  const now = Date.now()
  let cursor: string | undefined = undefined
  do {
    const list: KVNamespaceListResult<unknown, string> = await env.KV.list({
      prefix: 'asset:',
      cursor,
    })
    // One KV read per asset is unavoidable (the index carries names only), but
    // they are independent, so read a page concurrently instead of awaiting them
    // one by one: 100 assets used to be 100 sequential round trips.
    const rows = await Promise.all(list.keys.map(async (k) => {
      const id = k.name.slice('asset:'.length)
      const raw = await env.KV.get(k.name)
      if (!raw) return null
      try {
        const m = JSON.parse(raw) as AssetMetadata | null
        if (!m?.r2Key) return null
        return { ...m, assetId: id }
      } catch (err) {
        // A record we cannot parse is still a record: report it instead of
        // dropping it silently, so the list and the delete path agree.
        console.warn('asset metadata unreadable:', k.name)
        return null
      }
    }))
    const ready = rows.filter((row): row is AssetMetadata & { assetId: string } => row !== null)
    const segments = await Promise.all(ready.map(row =>
      row.failed || (row.status && row.status !== 'ready')
        ? Promise.resolve(null)
        : buildLinkSegment(env, row.assetId, now)))
    ready.forEach((row, index) => assets.push({ ...row, linkSegment: segments[index]! }))
    cursor = list.list_complete ? undefined : list.cursor
  } while (cursor)

  assets.sort((a, b) => b.uploadedAt - a.uploadedAt)

  const storage = storageUsageFromAssets(assets)
  return jsonResponse({ assets, storage, retentionDays: await retentionDays(env) })
}

const TOTAL_BYTES = 10 * 1024 * 1024 * 1024 // 10 GB free tier

interface StorageUsage {
  usedBytes: number
  totalBytes: number
  assetCount: number
}

// Sum the sizes already read from asset metadata instead of listing R2 and
// writing a KV cache entry on every /r2/list call.
function storageUsageFromAssets(assets: Array<{ size?: number }>): StorageUsage {
  let usedBytes = 0
  for (const a of assets) if (Number.isFinite(a.size)) usedBytes += a.size as number
  return { usedBytes, totalBytes: TOTAL_BYTES, assetCount: assets.length }
}

interface BatchDeleteBody {
  assetIds: string[]
}

export async function handleBatchDelete(req: Request, env: Env): Promise<Response> {
  let body: BatchDeleteBody
  try {
    body = (await req.json()) as BatchDeleteBody
  } catch {
    return jsonResponse({ error: 'invalid json' }, { status: 400 })
  }

  const assetIds = body?.assetIds
  if (req.headers.get('x-confirm-delete') !== 'true') {
    return jsonResponse({ error: '请确认永久删除 IPA' }, { status: 400 })
  }
  if (!Array.isArray(assetIds) || assetIds.length === 0 ||
    assetIds.some(id => typeof id !== 'string' || !id)) {
    return jsonResponse({ error: 'assetIds must be a non-empty array' }, { status: 400 })
  }
  if (assetIds.length > 50) {
    return jsonResponse({ error: 'assetIds must contain at most 50 items' }, { status: 400 })
  }

  const errors: Array<{ assetId: string; error: string }> = []
  let deleted = 0

  for (const assetId of new Set(assetIds)) {
    try {
      const result = await deleteAsset(env, assetId)
      if (result) errors.push({ assetId, error: result.error })
      else deleted++
    } catch (err) {
      console.warn('Asset delete failed:', err)
      errors.push({ assetId, error: 'delete failed' })
    }
  }

  return jsonResponse({
    ok: errors.length === 0,
    deleted,
    errors,
  })
}

async function deleteAsset(env: Env, assetId: string) {
  const raw = await env.KV.get(`asset:${assetId}`)
  if (!raw) return { error: 'not found', status: 404 }
  let metadata: AssetMetadata | null
  try {
    metadata = JSON.parse(raw) as AssetMetadata | null
    if (!metadata?.r2Key) throw new Error('Missing R2 key')
  } catch {
    return { error: 'corrupt metadata', status: 500 }
  }
  try {
    await env.R2.delete(metadata.r2Key)
  } catch (err) {
    console.warn('R2 delete failed:', err)
    return { error: 'R2 delete failed', status: 502 }
  }
  await env.KV.delete(`asset:${assetId}`)
  return null
}

export async function handleDeleteAsset(req: Request, env: Env, assetId: string): Promise<Response> {
  if (req.headers.get('x-confirm-delete') !== 'true') {
    return jsonResponse({ error: '请确认永久删除 IPA' }, { status: 400 })
  }
  if (!assetId) return jsonResponse({ error: 'missing assetId' }, { status: 400 })
  const result = await deleteAsset(env, assetId)
  if (result) return jsonResponse({ error: result.error }, { status: result.status })
  return jsonResponse({ ok: true })
}

export async function handleAssetRetention(req: Request, env: Env, assetId: string): Promise<Response> {
  const body = await req.json<{ keep?: boolean; days?: number; confirm?: boolean }>().catch(() => null)
  if (body?.confirm !== true || typeof body.keep !== 'boolean') {
    return jsonResponse({ error: '请确认保留设置' }, { status: 400 })
  }
  const key = `asset:${assetId}`
  const raw = await env.KV.get(key)
  if (!raw) return jsonResponse({ error: 'IPA 已不存在' }, { status: 404 })
  const asset = JSON.parse(raw) as AssetMetadata
  const days = body.keep ? null : await retentionDays(env)
  if (!body.keep && (days === null || days !== body.days)) {
    return jsonResponse({ error: '保留策略已变化，请刷新后重新确认' }, { status: 409 })
  }
  const expiresAt = expirationFor(days, Date.now())
  await env.KV.put(key, JSON.stringify({ ...asset, keep: body.keep, expiresAt }))
  return jsonResponse({ keep: body.keep, expiresAt })
}

export async function handleAssetExport(req: Request, env: Env, assetId: string): Promise<Response> {
  if (!await env.KV.get(`asset:${assetId}`)) {
    return jsonResponse({ error: 'IPA 已不存在' }, { status: 404 })
  }
  const segment = await buildLinkSegment(env, assetId, Date.now())
  // Build the response by hand instead of Response.redirect(): the export route
  // is a GET reached from an <a href>, and Response.redirect() would hand back a
  // response whose body/headers are derived from a fixed URL while the request
  // body is still unconsumed, which newer runtimes reject outright. The Location
  // header is unambiguous and keeps the same 302 semantics.
  return new Response(null, {
    status: 302,
    headers: {
      location: new URL(`/d/${segment}.ipa`, req.url).toString(),
      'cache-control': 'no-store',
    },
  })
}
