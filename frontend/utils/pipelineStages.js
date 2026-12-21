// Pipeline stage bookkeeping and bounded retry helpers.
//
// Every step of a download reports one of these stages, and every throw is a
// StageError carrying the stage + a readable Chinese message, so the UI can say
// which step failed instead of a bare "下载失败". Kept framework-free so the
// state machine and retry policy are unit-tested.

export const STAGES = {
  auth: 'authorize',
  downloadUrl: 'download-url',
  cdnFetch: 'cdn-fetch',
  patch: 'patch',
  upload: 'upload',
  link: 'link',
  done: 'done',
}

export const STAGE_LABELS = {
  authorize: 'Apple 登录与授权',
  purchase: '获取 App Store 许可',
  'download-url': '获取下载地址',
  'cdn-fetch': '拉取 CDN',
  patch: '处理 IPA',
  upload: '上传 R2',
  link: '生成安装链接',
  done: '完成',
}

export class PipelineError extends Error {
  constructor(stage, message, options = {}) {
    super(message)
    this.name = 'PipelineError'
    this.stage = stage
    this.stageLabel = STAGE_LABELS[stage] || stage
    this.retryable = Boolean(options.retryable)
    this.cause = options.cause
    this.appleResult = options.appleResult
    this.purchaseRequired = Boolean(options.purchaseRequired)
    this.purchaseState = options.purchaseState || ''
  }

  /** What the user sees: the failing step, then the reason. */
  toUserMessage() {
    return `${this.stageLabel}失败：${this.message}`
  }
}

/** Wrap a step so any throw becomes a staged, readable failure. */
export async function runStage(stage, fn) {
  try {
    return await fn()
  } catch (err) {
    if (err instanceof PipelineError) throw err
    throw new PipelineError(stage, err?.message || String(err), {
      retryable: Boolean(err?.retryable),
      cause: err,
      appleResult: err?.appleResult,
      purchaseRequired: Boolean(err?.purchaseRequired),
      purchaseState: err?.purchaseState || '',
    })
  }
}

/** True for failures worth another attempt: network, 5xx, 408, 429. */
export function isRetryableStatus(status) {
  return status === 408 || status === 429 || status >= 500
}

export function isRetryableError(err) {
  if (err?.retryable === false) return false
  if (typeof err?.status === 'number') return isRetryableStatus(err.status)
  // fetch() rejects with TypeError/AbortError on network failure or timeout.
  return err instanceof TypeError || err?.name === 'AbortError' || Boolean(err?.retryable)
}

/**
 * Bounded exponential backoff with jitter. `attempts` is a hard cap: the
 * pipeline never loops against Apple or the CDN without a ceiling.
 */
export async function withRetry(fn, options = {}) {
  const attempts = options.attempts ?? 3
  const baseDelayMs = options.baseDelayMs ?? 400
  const maxDelayMs = options.maxDelayMs ?? 5000
  const jitterRatio = options.jitterRatio ?? 0.3
  const shouldRetry = options.shouldRetry ?? isRetryableError
  const onRetry = options.onRetry
  const sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))
  const random = options.random ?? Math.random

  let lastError
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await fn(attempt)
    } catch (err) {
      lastError = err
      if (attempt >= attempts || !shouldRetry(err)) break
      const raw = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1))
      const delayMs = Math.round(raw * (1 - jitterRatio + jitterRatio * 2 * random()))
      onRetry?.({ attempt, delayMs, error: err })
      await sleep(delayMs)
    }
  }
  throw lastError
}

/**
 * Byte-level check of the assembled IPA against what the CDN said it would
 * send. A short or over-long buffer means a chunk was dropped or duplicated;
 * uploading it would produce a corrupt install package.
 */
export function assertCompleteDownload({ received, total }) {
  if (!Number.isFinite(total) || total <= 0) {
    throw new PipelineError('cdn-fetch', 'CDN 未提供有效文件大小，已中止下载', { retryable: false })
  }
  if (received !== total) {
    throw new PipelineError(
      'cdn-fetch',
      `下载不完整：已接收 ${received} 字节，应为 ${total} 字节`,
      { retryable: true },
    )
  }
}

/** Verify the R2 upload actually stored the bytes we handed it. */
export function assertUploadedSize({ declared, stored }) {
  if (typeof stored === 'number' && stored !== declared) {
    throw new PipelineError('upload', `上传大小不一致：本地 ${declared} 字节，R2 记录 ${stored} 字节`)
  }
}

/** Log lines kept in the download panel. An 800 MB IPA reports hundreds of
 *  progress events, each of which used to be appended forever to a reactive
 *  string rendered line by line. */
export const MAX_LOG_LINES = 200

/** Append one line (with a trailing newline), keeping only the newest `max`. */
export function appendLog(current, line, max = MAX_LOG_LINES) {
  const lines = String(current || '').split('\n').filter(Boolean)
  lines.push(String(line))
  return lines.slice(-max).map(entry => entry + '\n').join('')
}
