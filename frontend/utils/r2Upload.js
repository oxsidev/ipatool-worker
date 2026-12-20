// Browser-side R2 multipart upload coordinator.
// Streams an in-memory IPA blob in PART_SIZE chunks, with parallel PUTs
// against the Worker `/r2/upload-part/<uploadId>/<partNum>` endpoint.
//
// Failure policy: a part is retried a bounded number of times with backoff; if
// any part still fails the whole upload is aborted so the server can drop the
// multipart and no truncated object is left behind. A mismatch between the
// bytes we sent and the size R2 reports is treated as a failure too.

import {
  PipelineError,
  assertUploadedSize,
  isRetryableError,
  withRetry,
} from './pipelineStages.js'

const DEFAULT_CONCURRENCY = 4
const PART_ATTEMPTS = 3

export async function uploadMultipart({
  bytes,
  bundleId,
  version,
  title,
  email,
  contentType = 'application/octet-stream',
  sha256,
  concurrency = DEFAULT_CONCURRENCY,
  onProgress,
  onStage,
  fetchImpl = fetch,
}) {
  const size = bytes.byteLength
  const stage = (name, message) => onStage?.({ stage: name, message })

  // 1. init
  stage('r2-init', '申请上传会话…')
  let initData
  try {
    const initResp = await fetchImpl('/r2/upload-init', {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ bundleId, version, title, size, contentType, email, sha256 }),
    })
    initData = await initResp.json().catch(() => ({}))
    if (!initResp.ok) {
      throw new PipelineError('upload', initData.error || `初始化失败（HTTP ${initResp.status}）`, {
        retryable: initResp.status >= 500,
      })
    }
  } catch (err) {
    if (err instanceof PipelineError) throw err
    throw new PipelineError('upload', `初始化上传失败：${err.message}`, { cause: err, retryable: true })
  }

  const { assetId, key, uploadId, partSize, partCount } = initData
  if (!uploadId || !key || !partCount) {
    throw new PipelineError('upload', '初始化响应缺少 uploadId/partCount')
  }

  // 2. upload parts in parallel
  let uploadedBytes = 0
  const parts = new Array(partCount)
  let nextIndex = 0
  let firstError = null

  function reportProgress(deltaBytes) {
    uploadedBytes += deltaBytes
    onProgress?.({ uploadedBytes, totalBytes: size, fraction: uploadedBytes / size })
  }

  async function putPart(idx) {
    const start = idx * partSize
    const end = Math.min(start + partSize, size)
    const partBytes = bytes.subarray(start, end)
    const partNumber = idx + 1
    const data = await withRetry(
      async () => {
        const r = await fetchImpl(`/r2/upload-part/${uploadId}/${partNumber}`, {
          method: 'PUT',
          credentials: 'include',
          headers: {
            'Content-Type': 'application/octet-stream',
            'X-R2-Key': key,
            'Content-Length': String(partBytes.byteLength),
          },
          body: partBytes,
        })
        if (!r.ok) {
          const text = await r.text().catch(() => '')
          const err = new Error(`分片 ${partNumber} 上传失败（HTTP ${r.status}）`)
          err.status = r.status
          // Keep the upstream detail for logs, but never let a bare body such as
          // "boom" replace the readable message the user sees.
          err.detail = text.slice(0, 200)
          throw err
        }
        return r.json()
      },
      {
        attempts: PART_ATTEMPTS,
        baseDelayMs: 500,
        shouldRetry: isRetryableError,
        onRetry: ({ attempt, delayMs }) =>
          stage('r2-part-retry', `分片 ${partNumber} 第 ${attempt} 次重试（${delayMs}ms 后）`),
      },
    )
    if (!data?.etag) throw new Error(`分片 ${partNumber} 未返回 ETag`)
    parts[idx] = { partNumber, etag: data.etag, size: partBytes.byteLength }
    reportProgress(partBytes.byteLength)
  }

  async function worker() {
    while (firstError == null) {
      const idx = nextIndex++
      if (idx >= partCount) return
      try {
        await putPart(idx)
      } catch (err) {
        if (!firstError) firstError = err
      }
    }
  }

  stage('r2-upload', `上传分片 0 / ${partCount}…`)
  await Promise.all(Array.from({ length: Math.min(concurrency, partCount) }, () => worker()))
  if (firstError) {
    await abortUpload(uploadId, key, fetchImpl)
    throw new PipelineError(
      'upload',
      firstError.message || '分片上传失败，已中止并清理',
      { cause: firstError },
    )
  }
  if (uploadedBytes !== size) {
    await abortUpload(uploadId, key, fetchImpl)
    throw new PipelineError('upload', `已上传 ${uploadedBytes} 字节，应为 ${size} 字节`)
  }

  // 3. complete
  stage('r2-complete', '合并分片…')
  // Same injected transport as the parts: apiFetch hard-codes global fetch,
  // which would make the completion step untestable and throw off a test.
  let response
  let data
  try {
    response = await fetchImpl('/r2/upload-complete', {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        uploadId,
        key,
        parts,
        bundleId,
        version,
        title,
        size,
        contentType,
        email,
        sha256,
      }),
    })
    data = await response.json().catch(() => ({}))
  } catch (err) {
    throw new PipelineError('upload', `合并分片失败：${err.message}`, { cause: err, retryable: true })
  }
  if (!response.ok) {
    throw new PipelineError('upload', data?.error || `合并失败（HTTP ${response.status}）`, {
      retryable: Boolean(data?.retryable),
    })
  }
  assertUploadedSize({ declared: size, stored: data?.size })

  // `segment` carries the Worker-minted expiry and signature; without it the
  // install link would be an unsigned legacy path.
  return { assetId: data?.assetId || assetId, segment: data?.segment || assetId }
}

async function abortUpload(uploadId, key, fetchImpl = fetch) {
  try {
    await fetchImpl('/r2/upload-abort', {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ uploadId, key }),
    })
  } catch {
    // Best effort: the scheduled sweep aborts anything that stays unclaimed.
  }
}
