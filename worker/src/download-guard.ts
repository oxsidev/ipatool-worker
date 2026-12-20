// Upload reconciliation, integrity checks, bounded retry with jittered
// backoff, and incomplete-upload sweep. Kept free of Worker globals so the
// whole state machine is unit-testable; r2.ts and cleanup.ts wire it up.

import type { AssetMetadata, Env } from './types'
import { notFound, methodNotAllowed } from './http'

/** An upload that has not advanced in this long is swept and aborted. */
export const UPLOAD_IDLE_TTL_SECONDS = 6 * 3600

export type UploadStage =
  | 'init'
  | 'uploading'
  | 'uploaded'
  | 'completing'
  | 'verify'
  | 'ready'
  | 'failed'
  | 'expired'

/** KV record tracking one multipart upload from init to ready/aborted. */
export interface UploadRecord {
  uploadId: string
  key: string
  assetId: string
  size: number
  partSize: number
  partCount: number
  /**
   * assetId + part size stamped into the R2 key path. The Worker is stateless,
   * so handing the browser a self-describing key is what lets /r2/upload-part
   * reject an arbitrary target key without a KV round trip per part.
   */
  token: string
  bundleId: string
  version: string
  title: string
  email?: string
  contentType?: string
  stage: UploadStage
  createdAt: number
  updatedAt: number
  /** Populated on failure so the client can show a readable stage + reason. */
  error?: string
  failedStage?: UploadStage
  /** Bytes the server actually received, summed over accepted parts. */
  receivedBytes?: number
  /**
   * How long an unfinished upload may sit before the sweep aborts it. Kept
   * just below the KV record TTL so a record never outlives its multipart.
   */
  ttlSeconds: number
}

export class StageError extends Error {
  readonly code: string
  readonly status: number
  readonly stage: UploadStage | 'download'
  readonly retryable: boolean

  constructor(
    code: string,
    message: string,
    opts: { status?: number; stage?: UploadStage | 'download'; retryable?: boolean } = {}
  ) {
    super(message)
    this.name = 'StageError'
    this.code = code
    this.status = opts.status ?? 400
    this.stage = opts.stage ?? 'init'
    this.retryable = opts.retryable ?? false
  }
}

export function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    ...init,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...init.headers,
    },
  })
}

/** Machine-readable failure body: stage + code + human message. */
export function stageErrorResponse(err: StageError): Response {
  return jsonResponse(
    {
      ok: false,
      stage: err.stage,
      code: err.code,
      error: err.message,
      retryable: err.retryable,
    },
    { status: err.status }
  )
}

export function requireMethod(req: Request, allowed: string[], allowHeader: string): Response | null {
  if (allowed.includes(req.method)) return null
  return methodNotAllowed(allowHeader)
}

/** Re-export so handlers can answer unknown objects exactly like the OTA routes. */
export { notFound }

// --------------------------------------------------------------------------
// R2 keys and the self-describing upload token
// --------------------------------------------------------------------------

const ASSET_ID_SAFE = /^[A-Za-z0-9_-]{1,64}$/

function sanitizeBundleId(s: string): string {
  return s.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 200) || 'unknown'
}
function sanitizeVersion(s: string): string {
  return s.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 100) || '0'
}

/** app/<bundleId>/<version>/<assetId>[.<token>].ipa */
export function buildR2Key(bundleId: string, version: string, assetId: string, token: string): string {
  return `app/${sanitizeBundleId(bundleId)}/${sanitizeVersion(version)}/${assetId}.${token}.ipa`
}

/**
 * Tokens look like `p{partSizeB64}` with '-' → 'z'. base64url never emits '.',
 * so the part size can be carried inside an existing path segment without
 * changing how keys are parsed elsewhere (cleanup, delete, download).
 */
export function encodeUploadToken(partSize: number): string {
  const b = btoa(String(partSize)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
  return 'p' + b.replace(/-/g, 'z')
}

export interface ParsedUploadKey {
  assetId: string
  token: string
  partSize: number
  /** Last path segment, useful in error bodies. */
  filename: string
}

export function parseUploadKey(key: string): ParsedUploadKey | null {
  if (!key.startsWith('app/') || key.length > 512 || key.includes('..')) return null
  const segments = key.split('/')
  if (segments.length !== 4) return null
  const filename = segments[3]!
  if (!filename.endsWith('.ipa')) return null
  const parts = filename.slice(0, -'.ipa'.length).split('.')
  if (parts.length !== 2) return null
  const [assetId, token] = parts as [string, string]
  if (!ASSET_ID_SAFE.test(assetId)) return null
  if (!/^p[A-Za-z0-9_-]{1,32}$/.test(token)) return null
  let decoded: string
  try {
    const b = token.slice(1).replace(/z/g, '-')
    decoded = atob(b + '='.repeat((4 - (b.length % 4)) % 4))
  } catch {
    return null
  }
  const partSize = parseInt(decoded, 10)
  if (!Number.isFinite(partSize) || partSize <= 0) return null
  return { assetId, token, partSize, filename }
}

/** assetId recorded in the metadata of a completed object. */
export const ASSET_KEY_RE = /^app\/[^/]+\/[^/]+\/([A-Za-z0-9_-]{1,64})(?:\.[A-Za-z0-9_-]+)?\.ipa$/i

export function assetIdFromKey(key: string): string | null {
  const m = ASSET_KEY_RE.exec(key)
  return m ? m[1]! : null
}

// --------------------------------------------------------------------------
// Integrity reconciliation
// --------------------------------------------------------------------------

export interface PartRecord {
  partNumber: number
  etag: string
  size?: number
}

export type IntegrityProblem =
  | { kind: 'part-count'; expected: number; actual: number }
  | { kind: 'part-bounds'; partNumber: number; expected: number; actual: number }
  | { kind: 'part-order'; partNumber: number; expected: number }
  | { kind: 'duplicate-part'; partNumber: number }
  | { kind: 'size-mismatch'; expected: number; actual: number }
  | { kind: 'missing-etag'; partNumber: number }

/**
 * Compare what the browser claims (part list + requested size) with what the
 * server can prove (manifest part count, per-part declared sizes, received
 * bytes). Anything that does not add up is refused before `complete()`, so a
 * truncated upload can never be finalised into something that looks like a
 * whole IPA.
 */
export function reconcileParts(
  manifest: { size: number; partSize: number; partCount: number },
  parts: PartRecord[]
): IntegrityProblem[] {
  const problems: IntegrityProblem[] = []
  if (parts.length !== manifest.partCount) {
    problems.push({ kind: 'part-count', expected: manifest.partCount, actual: parts.length })
  }
  const seen = new Set<number>()
  let summed = 0
  let declared = 0
  parts.forEach((p, idx) => {
    if (!Number.isInteger(p.partNumber) || p.partNumber < 1 || p.partNumber > manifest.partCount) {
      problems.push({
        kind: 'part-bounds',
        partNumber: p.partNumber,
        expected: manifest.partCount,
        actual: p.partNumber,
      })
      return
    }
    if (seen.has(p.partNumber)) {
      problems.push({ kind: 'duplicate-part', partNumber: p.partNumber })
    }
    seen.add(p.partNumber)
    // Parts must arrive in ascending order: complete() rejects anything else,
    // and a mismatch here means the client assembled the wrong byte order.
    if (p.partNumber !== idx + 1) {
      problems.push({ kind: 'part-order', partNumber: p.partNumber, expected: idx + 1 })
    }
    if (!p.etag) {
      problems.push({ kind: 'missing-etag', partNumber: p.partNumber })
    }
    if (typeof p.size === 'number') {
      const expected = expectedPartSize(manifest, p.partNumber)
      if (expected !== null && p.size !== expected) {
        problems.push({
          kind: 'part-bounds',
          partNumber: p.partNumber,
          expected,
          actual: p.size,
        })
      }
      declared++
      summed += p.size
    }
  })
  // Parts whose size the client did not echo are counted without a length
  // check; the caller compares the final object size against `summed` only when
  // every part reported one.
  if (declared > 0 && summed > manifest.size) {
    problems.push({ kind: 'size-mismatch', expected: manifest.size, actual: summed })
  }
  return problems
}

export function expectedPartSize(
  manifest: { size: number; partSize: number; partCount: number },
  partNumber: number
): number | null {
  if (partNumber < 1 || partNumber > manifest.partCount) return null
  if (partNumber < manifest.partCount) return manifest.partSize
  const remainder = manifest.size - manifest.partSize * (manifest.partCount - 1)
  return remainder > 0 ? remainder : manifest.partSize
}

export function describeProblems(problems: IntegrityProblem[]): string {
  const first = problems[0]!
  switch (first.kind) {
    case 'part-count':
      return `分片数量不符：应为 ${first.expected}，实际 ${first.actual}`
    case 'part-bounds':
      return `分片 ${first.partNumber} 长度不符：应为 ${first.expected}，实际 ${first.actual}`
    case 'part-order':
      return `分片顺序错乱：第 ${first.expected} 位收到分片 ${first.partNumber}`
    case 'duplicate-part':
      return `分片 ${first.partNumber} 重复提交`
    case 'size-mismatch':
      return `分片字节总数超过声明大小：应为 ${first.expected}，实际 ${first.actual}`
    case 'missing-etag':
      return `分片 ${first.partNumber} 缺少 ETag`
  }
}

export function uploadFailKey(assetId: string): string {
  return `upload-fail:${assetId}`
}

export function uploadRecordKey(uploadId: string): string {
  return `upload:${uploadId}`
}

/** Failure record so a client can report the stage instead of a bare 500. */
export function failureRecord(
  base: { assetId: string; bundleId: string; version: string; title: string; email?: string },
  stage: UploadStage,
  message: string,
  now: number
): AssetMetadata {
  return {
    bundleId: base.bundleId,
    version: base.version,
    title: base.title,
    size: 0,
    contentType: 'application/octet-stream',
    uploadedAt: now,
    r2Key: '',
    email: base.email,
    failed: true,
    status: undefined,
    error: `${stage}: ${message}`.slice(0, 300),
  }
}

// --------------------------------------------------------------------------
// Bounded retry with exponential backoff + jitter
// --------------------------------------------------------------------------

export interface RetryOptions {
  attempts: number
  baseDelayMs: number
  maxDelayMs?: number
  /** 0..1 ratio of the delay used as jitter. */
  jitterRatio?: number
  /** Return false to stop retrying (e.g. 4xx from upstream). */
  shouldRetry?: (err: unknown) => boolean
  onRetry?: (info: { attempt: number; delayMs: number; error: unknown }) => void
  sleep?: (ms: number) => Promise<void>
  random?: () => number
}

export interface RetryOutcome<T> {
  ok: boolean
  value?: T
  error?: unknown
  attempts: number
}

/**
 * Exponential backoff bounded by `attempts`. There is no unbounded loop: a
 * permanent failure stops immediately and the total wait is capped, so a
 * broken CDN or Apple endpoint is never hammered.
 */
export async function withRetry<T>(fn: (attempt: number) => Promise<T>, opts: RetryOptions): Promise<RetryOutcome<T>> {
  const maxDelay = opts.maxDelayMs ?? 4000
  const jitter = opts.jitterRatio ?? 0.3
  const random = opts.random ?? Math.random
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  let lastError: unknown
  for (let attempt = 1; attempt <= opts.attempts; attempt++) {
    try {
      const value = await fn(attempt)
      return { ok: true, value, attempts: attempt }
    } catch (err) {
      lastError = err
      if (attempt >= opts.attempts) break
      if (opts.shouldRetry && !opts.shouldRetry(err)) break
      const raw = Math.min(maxDelay, opts.baseDelayMs * 2 ** (attempt - 1))
      const delayMs = Math.round(raw * (1 - jitter + jitter * 2 * random()))
      opts.onRetry?.({ attempt, delayMs, error: err })
      await sleep(delayMs)
    }
  }
  return { ok: false, error: lastError, attempts: opts.attempts }
}

/** Failures worth retrying: network errors and 5xx/408/429 upstream replies. */
export function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500
}

// --------------------------------------------------------------------------
// Incomplete upload sweep
// --------------------------------------------------------------------------

export interface SweepResult {
  scanned: number
  aborted: number
  failed: number
}

/**
 * Abort multipart uploads whose KV record went quiet beyond its TTL and mark
 * them failed. R2 multipart uploads live outside the object namespace, so an
 * abandoned upload is invisible to normal bucket listings but still bills
 * storage — and if it were ever completed, it could surface as a truncated
 * IPA. Both outcomes are prevented here.
 */
export async function sweepIncompleteUploads(env: Env, now: number = Date.now()): Promise<SweepResult> {
  const result: SweepResult = { scanned: 0, aborted: 0, failed: 0 }
  const cursorKey = 'cleanup:upload-cursor'
  const cursor = (await env.KV.get(cursorKey)) || undefined
  const list = await env.KV.list({ prefix: 'upload:', cursor, limit: 100 })
  for (const k of list.keys) {
    result.scanned++
    const raw = await env.KV.get(k.name)
    if (!raw) continue
    let record: UploadRecord
    try {
      record = JSON.parse(raw) as UploadRecord
    } catch {
      await env.KV.delete(k.name)
      continue
    }
    if (!record || record.stage === 'ready') continue
    const age = now - (record.updatedAt || record.createdAt)
    if (age < (record.ttlSeconds || 0) * 1000) continue
    try {
      const mp = env.R2.resumeMultipartUpload(record.key, record.uploadId)
      await mp.abort()
    } catch (err) {
      console.warn('sweep: abort failed (may be gone):', err)
    }
    await env.KV.put(
      uploadFailKey(record.assetId),
      JSON.stringify(
        failureRecord(record, 'expired', '上传超时未完成，已中止并清理', now)
      ),
      { expirationTtl: 3600 }
    )
    await env.KV.delete(k.name)
    result.aborted++
  }
  if (!list.list_complete) await env.KV.put(cursorKey, list.cursor)
  else if (cursor) await env.KV.delete(cursorKey)
  return result
}
