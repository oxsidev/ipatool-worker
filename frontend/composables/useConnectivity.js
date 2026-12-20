// Module-level connectivity state shared by the offline banner, the retry
// entries and every request that can fail because the device is unreachable.
//
// The state itself is decided by createConnectivity() in utils/connectivity.js;
// this composable feeds it three signals:
//   1. window online/offline events (optimistic, confirmed by a probe),
//   2. markRequestFailed() from a request that died with a network error,
//   3. markRequestSucceeded() from any request the Worker answered.

import { computed, ref } from 'vue'
import {
  OFFLINE,
  OFFLINE_ERROR,
  STALE_AFTER_MS,
  WEAK,
  createConnectivity,
  isOfflineError,
  probeOrigin,
  setRequestObservers,
  startHeartbeat,
} from '../utils/connectivity.js'

const browserOnline = ref(typeof navigator === 'undefined' || navigator.onLine !== false)
// When a request last reached the Worker; 0 = never in this session.
const confirmedAt = ref(0)
const state = ref(createConnectivity({ online: browserOnline.value }))
const checking = ref(false)
// Bumped when reachability changes, so views can reset their retry entries and
// tell the user their action is worth retrying.
const changeAt = ref(0)

let listenersAttached = false
let stopHeartbeat = null
// True between "a request failed" and the next successful request or probe, so
// a heartbeat answer cannot hide a failure it did not resolve.
let suspect = false

function observe() {
  const next = createConnectivity({
    online: browserOnline.value,
    confirmedAt: confirmedAt.value,
    staleAfter: STALE_AFTER_MS,
  })
  // A request that failed with a network error outranks the timestamps: only a
  // successful request or probe may leave "weak".
  state.value = suspect && next !== OFFLINE ? WEAK : next
  changeAt.value = Date.now()
}

export function markRequestSucceeded() {
  confirmedAt.value = Date.now()
  browserOnline.value = true
  suspect = false
  observe()
}

export function markRequestFailed() {
  if (suspect) return
  suspect = true
  observe()
}

// Run an operation and record what it proved about the network. A network error
// is rethrown with an offline-flagged code so callers can offer a retry entry.
// Views call this directly after any fetch settles.
setRequestObservers({ failed: () => markRequestFailed(), succeeded: () => markRequestSucceeded() })

export async function trackRequest(operation) {
  try {
    const result = await operation()
    markRequestSucceeded()
    return result
  } catch (error) {
    if (isOfflineError(error)) {
      markRequestFailed()
      throw offlineError(error.message)
    }
    throw error
  }
}

export function offlineError(message = OFFLINE_ERROR) {
  const error = new Error(message || OFFLINE_ERROR)
  error.code = 'network'
  error.offline = true
  return error
}

async function verify() {
  if (typeof fetch !== 'function' || checking.value) return
  checking.value = true
  try {
    const ok = await probeOrigin(fetch)
    // The probe only clears a failure state; a real request still owns the
    // transition to "healthy" and records itself through markRequestSucceeded.
    suspect = false
    if (ok) {
      confirmedAt.value = Date.now()
      browserOnline.value = true
    }
    observe()
  } finally {
    checking.value = false
  }
}

function onBrowserOnline() {
  browserOnline.value = true
  observe()
  verify()
}

function onBrowserOffline() {
  browserOnline.value = false
  suspect = false
  observe()
}

function onHeartbeatVisible({ at }) {
  browserOnline.value = true
  if (suspect) return
  confirmedAt.value = at
  observe()
}

function onHeartbeatHidden() {
  suspect = true
  observe()
}

function onVisibilityChange() {
  if (document.visibilityState === 'visible') verify()
}

function attach() {
  if (listenersAttached || typeof window === 'undefined') return
  listenersAttached = true
  window.addEventListener('online', onBrowserOnline)
  window.addEventListener('offline', onBrowserOffline)
  window.addEventListener('visibilitychange', onVisibilityChange)
  const controller = startHeartbeat({
    onVisibleChange: onHeartbeatVisible,
    onHiddenChange: onHeartbeatHidden,
  })
  stopHeartbeat = () => controller.stop()
  // A bfcache restore must not leave a second interval behind.
  window.addEventListener('pagehide', detach)
}

function detach() {
  if (!listenersAttached) return
  listenersAttached = false
  window.removeEventListener('online', onBrowserOnline)
  window.removeEventListener('offline', onBrowserOffline)
  window.removeEventListener('visibilitychange', onVisibilityChange)
  window.removeEventListener('pagehide', detach)
  stopHeartbeat?.()
  stopHeartbeat = null
}

// The app mounts once; the listeners live for the page.
export function useConnectivity() {
  attach()
  return {
    state: computed(() => state.value),
    online: computed(() => state.value !== OFFLINE),
    weak: computed(() => state.value === WEAK),
    checking,
    changeAt,
    verify,
    markRequestSucceeded,
    markRequestFailed,
  }
}

// Test seam: rebuild the state from explicit inputs without touching window.
export const __internals = { observe, browserOnline, confirmedAt, state }
