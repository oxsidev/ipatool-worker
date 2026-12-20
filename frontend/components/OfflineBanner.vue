<template>
  <!-- 离线 / 弱网状态条：桌面与移动共用，挂在 App 根部，两个视口尺寸一致 -->
  <Transition name="net-banner">
    <div
      v-if="visible"
      class="net-banner"
      :class="[`net-banner--${state}`, { 'is-floating': floating }]"
      role="status"
      aria-live="polite"
    >
      <span class="net-banner__dot" aria-hidden="true" />
      <div class="net-banner__text">
        <span class="net-banner__title">{{ title }}</span>
        <span class="net-banner__detail">{{ detail }}</span>
      </div>
      <button
        type="button"
        class="net-banner__action"
        :disabled="checking"
        @click="onAction"
      >
        {{ actionLabel }}
      </button>
    </div>
  </Transition>
</template>

<script setup>
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { OFFLINE, STATE_TEXT } from '../utils/connectivity.js'
import { useConnectivity } from '../composables/useConnectivity.js'

const emit = defineEmits(['reconnected'])

const { state, weak, checking, verify } = useConnectivity()

const visible = computed(() => state.value !== 'online')
// Desktop shows the bar floating under the tab row; mobile pins it full width
// under the safe area, above the page title. Landscape phones are wider than
// 768px but still run the mobile layout (Shell switches at 768), so decide by
// the same rule: a real desktop pointer and a wide viewport.
const isDesktop = () => typeof window !== 'undefined' && window.innerWidth >= 768 &&
  (window.matchMedia?.('(pointer: fine)').matches ?? false)

const floating = ref(isDesktop())

const updateViewport = () => {
  floating.value = isDesktop()
}

onMounted(() => window.addEventListener('resize', updateViewport))
onUnmounted(() => window.removeEventListener('resize', updateViewport))

const title = computed(() => {
  if (checking.value) return state.value === OFFLINE ? '正在重新连接' : '正在检查网络'
  return STATE_TEXT[state.value]?.title || ''
})

const detail = computed(() => (state.value === OFFLINE
  ? STATE_TEXT[OFFLINE].detail
  : STATE_TEXT.weak.detail))

const actionLabel = computed(() => {
  if (checking.value) return '检查中…'
  return weak.value ? '重新检查' : '重试'
})

async function onAction() {
  await verify()
  if (state.value === 'online') emit('reconnected')
}
</script>

<style scoped>
.net-banner {
  display: flex;
  align-items: center;
  gap: var(--space-3, 12px);
  padding: 10px var(--space-4, 16px);
  border-bottom: 1px solid var(--color-warning-border, rgba(245, 158, 11, 0.3));
  background: var(--color-warning-bg, rgba(245, 158, 11, 0.1));
  color: var(--color-text, #0d0d0d);
  flex-shrink: 0;
}

.net-banner--offline {
  border-bottom-color: var(--color-danger-border, rgba(239, 68, 68, 0.3));
  background: var(--color-danger-soft, rgba(239, 68, 68, 0.12));
}

.net-banner.is-floating {
  border-radius: var(--radius-lg, 12px);
  border: 1px solid var(--color-warning-border, rgba(245, 158, 11, 0.3));
  margin: 8px var(--space-5, 20px) 0;
}

.net-banner--offline.is-floating {
  border-color: var(--color-danger-border, rgba(239, 68, 68, 0.3));
}

.net-banner__dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  flex-shrink: 0;
  background: var(--color-warning, #f59e0b);
}

.net-banner--offline .net-banner__dot {
  background: var(--color-danger, #ef4444);
}

.net-banner__text {
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
  flex: 1;
}

.net-banner__title {
  font-size: var(--font-size-label, 13px);
  font-weight: 600;
  line-height: 1.35;
}

.net-banner__detail {
  font-size: var(--font-size-caption, 12px);
  color: var(--color-text-muted, #6e6e80);
  line-height: 1.35;
}

.net-banner__action {
  flex-shrink: 0;
  min-height: var(--size-control-md, 44px);
  min-width: 44px;
  padding: 0 var(--space-3, 12px);
  border: 1px solid var(--color-border, #e5e5e7);
  border-radius: var(--radius-lg, 10px);
  background: var(--color-surface, #fff);
  color: var(--color-text, #0d0d0d);
  font-size: var(--font-size-label, 13px);
  font-weight: 600;
  cursor: pointer;
  -webkit-tap-highlight-color: transparent;
}

.net-banner__action:active:not(:disabled) {
  transform: scale(0.97);
}

.net-banner__action:disabled {
  opacity: 0.6;
  cursor: progress;
}

.dark .net-banner__action {
  background: var(--color-surface, #18181b);
  border-color: var(--color-border, #3f3f46);
  color: var(--color-text, #f5f5f5);
}

.net-banner-enter-active,
.net-banner-leave-active {
  transition: opacity 0.2s ease, transform 0.2s ease;
}

.net-banner-enter-from,
.net-banner-leave-to {
  opacity: 0;
  transform: translateY(-8px);
}

@media (max-width: 480px) {
  .net-banner__detail {
    display: none;
  }
}

/* 横屏手机：一行放下标题与按钮，省出可视高度 */
@media (max-height: 480px) {
  .net-banner {
    padding: 4px var(--space-4, 16px);
    gap: var(--space-2, 8px);
  }

  .net-banner__detail {
    display: none;
  }

  .net-banner__action {
    min-height: 36px;
  }
}

@media (prefers-reduced-motion: reduce) {
  .net-banner-enter-active,
  .net-banner-leave-active {
    transition: none;
  }
}
</style>
