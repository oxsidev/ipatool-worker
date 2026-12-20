import { onScopeDispose, shallowRef } from 'vue'

export function useAppleLoginRetry() {
  const retry = shallowRef(null)
  let controller

  function start() {
    controller = new AbortController()
    return {
      signal: controller.signal,
      onRetry: (value) => { retry.value = value },
    }
  }

  function cancel() {
    controller?.abort()
    retry.value = null
  }

  onScopeDispose(cancel)
  return { retry, start, cancel }
}
