<template>
  <!-- 可重试错误：失败后给出重试入口，而不是死胡同 -->
  <div
    v-if="message"
    class="retry-note"
    :class="`retry-note--${tone}`"
    :role="tone === 'error' ? 'alert' : 'status'"
  >
    <span class="retry-note__text">{{ message }}</span>
    <button
      v-if="retryable"
      type="button"
      class="retry-note__action"
      :disabled="retrying"
      @click="emit('retry')"
    >
      {{ retrying ? '重试中…' : retryLabel }}
    </button>
  </div>
</template>

<script setup>
defineProps({
  message: {
    type: String,
    default: '',
  },
  retryable: {
    type: Boolean,
    default: false,
  },
  retrying: {
    type: Boolean,
    default: false,
  },
  retryLabel: {
    type: String,
    default: '重试',
  },
  // info 普通提示 / error 失败 / warning 需要用户处理
  tone: {
    type: String,
    default: 'error',
    validator: (value) => ['info', 'error', 'warning'].includes(value),
  },
})

const emit = defineEmits(['retry'])
</script>

<style scoped>
.retry-note {
  display: flex;
  align-items: center;
  gap: var(--space-3, 12px);
  flex-wrap: wrap;
  padding: var(--space-2, 8px) var(--space-3, 12px);
  border: 1px solid var(--color-border-light, #f0f0f0);
  border-radius: var(--radius-md, 10px);
  background: var(--color-surface-muted, #f7f7f8);
}

.retry-note--error {
  border-color: var(--color-danger-border, rgba(239, 68, 68, 0.3));
  background: var(--color-danger-soft, rgba(239, 68, 68, 0.1));
}

.retry-note--warning {
  border-color: var(--color-warning-border, rgba(245, 158, 11, 0.3));
  background: var(--color-warning-bg, rgba(245, 158, 11, 0.1));
}

.retry-note__text {
  flex: 1;
  min-width: 0;
  font-size: var(--font-size-label, 13px);
  line-height: 1.45;
  color: var(--color-text, #0d0d0d);
  overflow-wrap: anywhere;
}

.retry-note__action {
  flex-shrink: 0;
  /* iOS 触控目标 ≥ 44px */
  min-height: var(--size-control-md, 44px);
  min-width: 64px;
  padding: 0 var(--space-3, 12px);
  border: 1px solid var(--color-border, #e5e5e7);
  border-radius: var(--radius-md, 10px);
  background: var(--color-surface, #fff);
  color: var(--color-primary, #10a37f);
  font-size: var(--font-size-label, 13px);
  font-weight: 600;
  cursor: pointer;
  -webkit-tap-highlight-color: transparent;
  transition: transform 0.15s ease, opacity 0.15s ease;
}

.retry-note__action:active:not(:disabled) {
  transform: scale(0.97);
}

.retry-note__action:disabled {
  opacity: 0.6;
  cursor: progress;
}

.dark .retry-note {
  background: var(--color-surface-muted, #27272a);
  border-color: var(--color-border, #3f3f46);
}

.dark .retry-note--error {
  background: rgba(239, 68, 68, 0.12);
  border-color: rgba(239, 68, 68, 0.3);
}

.dark .retry-note--warning {
  background: rgba(245, 158, 11, 0.1);
  border-color: rgba(245, 158, 11, 0.3);
}

.dark .retry-note__text {
  color: var(--color-text, #f5f5f5);
}

.dark .retry-note__action {
  background: var(--color-surface, #18181b);
  border-color: var(--color-border, #3f3f46);
  color: var(--color-primary, #34d399);
}
</style>
