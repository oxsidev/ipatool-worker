// Connectivity model for the offline banner and retry entry points.
//
// navigator.onLine alone is not trustworthy: it stays true on a captive portal
// or a dead uplink. So the state combines
//   - the browser's online/offline events,
//   - a probe (HEAD on our own origin) whenever we come back online or a
//     request fails with a network error,
//   - how long ago a request last reached the Worker, degrading a browser that
//     claims to be online to "weak" once that confirmation goes stale.
//
// No Vue here: the composable wraps this, tests drive the state machine and the
// helpers directly.

export const ONLINE = 'online'
export const WEAK = 'weak'
export const OFFLINE = 'offline'

export const STATE_TEXT = {
  [OFFLINE]: {
    title: '网络已断开，当前为离线状态',
    detail: '已填写的内容会保留，恢复网络后可继续操作',
    retry: '恢复后重试',
  },
  [WEAK]: {
    title: '网络连接不稳定',
    detail: '请求可能超时或失败，恢复后会提示重试',
    retry: '重试',
  },
}

export const STALE_AFTER_MS = 20_000

// Message of the retryable error raised while the device is unreachable.
export const OFFLINE_ERROR = '当前离线，网络恢复后重试'

// Same-origin target for the probe. It passes through whatever proxy fronts the
// app and never needs the Worker body.
export const PROBE_PATH = '/?net-probe=1'

export class NetworkUnavailableError extends Error {
  constructor(message = OFFLINE_ERROR) {
    super(message)
    this.name = 'NetworkUnavailableError'
    this.code = 'network'
    this.offline = true
  }
}

export function isOfflineError(error) {
  return Boolean(error?.offline) || error?.code === 'network'
}

// Request-outcome marks. utils/api.js reports every fetch through them so the
// banner keeps working even while navigator.onLine lies.
let requestFailedSink = () => {}
let requestSucceededSink = () => {}

export function setRequestObservers({ failed, succeeded } = {}) {
  requestFailedSink = failed || (() => {})
  requestSucceededSink = succeeded || (() => {})
}

export function markRequestFailed() {
  requestFailedSink()
}

export function markRequestSucceeded() {
  requestSucceededSink()
}

// `confirmedAt` is when a request last reached the Worker (0 = never).
export function createConnectivity({
  online = typeof navigator === 'undefined' ? true : navigator.onLine !== false,
  confirmedAt = 0,
  now = () => Date.now(),
  staleAfter = STALE_AFTER_MS,
} = {}) {
  if (!online) return OFFLINE
  const fresh = confirmedAt > 0 && now() - confirmedAt < staleAfter
  return fresh ? ONLINE : WEAK
}

// One reachability check of our own origin. Resolves to a boolean, never throws.
export async function probeOrigin(request = fetch, {
  timeoutMs = 5_000,
  base = typeof location === 'undefined' ? 'http://localhost' : location.origin,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
} = {}) {
  const controller = new AbortController()
  const timer = setTimer(() => controller.abort(), timeoutMs)
  try {
    await request(`${base}${PROBE_PATH}`, {
      method: 'HEAD',
      cache: 'no-store',
      credentials: 'include',
      signal: controller.signal,
    })
    return true
  } catch {
    return false
  } finally {
    clearTimer(timer)
  }
}

// Polls a hidden same-origin file so a dead uplink surfaces without waiting for
// the next real request. `onVisibleChange` fires when the heartbeat only starts
// receiving answers (usually right after coming back online) with the timestamp
// of the first successful beat.
export function startHeartbeat({
  request = fetch,
  intervalMs = 10_000,
  timeoutMs = 4_000,
  now = () => Date.now(),
  stop = () => false,
  onVisibleChange = () => {},
  onHiddenChange = () => {},
  schedule = setInterval,
  unschedule = clearInterval,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  base = typeof location === 'undefined' ? 'http://localhost' : location.origin,
  documentRef = typeof document === 'undefined' ? null : document,
} = {}) {
  let since = now()
  let visible = null
  let inflight = false
  let stopped = false
  let failures = 0
  let nextProbeAt = 0

  // Resolves true when this call performed a beat, false when one was already
  // in flight, so callers can await progress without overlapping probes.
  const beat = () => {
    if (inflight || stopped) return Promise.resolve(false)
    inflight = true
    return probeOrigin(request, { timeoutMs, setTimer, clearTimer, base })
      .catch(() => false)
      .then((ok) => {
        inflight = false
        if (stopped) return true
        if (ok) {
          failures = 0
          nextProbeAt = 0
          if (visible === true) return true
          visible = true
          since = now()
          onVisibleChange({ at: since })
        } else {
          failures = Math.min(failures + 1, 3)
          nextProbeAt = now() + intervalMs * 2 ** failures
          if (visible !== false) {
            visible = false
            onHiddenChange()
          }
        }
        return true
      })
  }

  // The interval is created/cleared around visibility so a backgrounded tab
  // costs nothing: every beat is a real request against the origin.
  let timer = null
  // Without a document (tests, non-DOM harnesses) there is no visibility to
  // consult, so the heartbeat runs as if the page were visible — the same
  // behaviour as before the visibility gate existed.
  const running = () => !documentRef || documentRef.visibilityState === 'visible'

  const startTimer = () => {
    if (timer === null && !stopped) timer = schedule(() => {
      if (now() >= nextProbeAt) beat()
    }, intervalMs)
  }
  const stopTimer = () => {
    if (timer === null) return
    unschedule(timer)
    timer = null
  }

  const onVisibilityChange = () => {
    if (running()) {
      // Timers are throttled in a hidden tab, so re-check as soon as it is shown.
      startTimer()
      beat()
    } else {
      stopTimer()
    }
  }

  if (documentRef?.addEventListener) {
    documentRef.addEventListener('visibilitychange', onVisibilityChange)
  }
  if (running()) {
    startTimer()
    beat()
  }

  return {
    beat,
    stop() {
      if (stopped) return
      stopped = true
      stopTimer()
      documentRef?.removeEventListener?.('visibilitychange', onVisibilityChange)
      stop()
    },
  }
}
