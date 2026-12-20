<template>
  <div v-if="retry" class="flex flex-wrap items-center gap-2">
    <span role="status">第 {{ retry.retry }} / {{ retry.maxRetries }} 次重试{{ seconds ? `，剩余 ${seconds} 秒` : '，正在登录' }}</span>
    <button
      type="button"
      class="rounded border px-3 py-1 active:scale-95"
      @click="$emit('cancel')"
    >
      取消登录
    </button>
  </div>
</template>

<script setup>
import { ref, watchEffect } from 'vue'

const props = defineProps({ retry: Object })
defineEmits(['cancel'])
const seconds = ref(0)

watchEffect((onCleanup) => {
  const retryAt = props.retry?.retryAt
  if (retryAt == null) return
  const update = () => { seconds.value = Math.max(0, Math.ceil((retryAt - Date.now()) / 1000)) }
  update()
  // The label is whole seconds, so a 100 ms tick only re-rendered the same
  // number nine times out of ten.
  const timer = setInterval(update, 1000)
  onCleanup(() => clearInterval(timer))
})
</script>
