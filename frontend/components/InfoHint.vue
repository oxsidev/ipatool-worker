<template>
  <!-- ⓘ 气泡：把长说明从行内折进点击气泡，桌面悬停、移动点按 -->
  <span
    class="info-hint"
    :class="{ 'info-hint--start': align === 'start' }"
    @mouseenter="show"
    @mouseleave="scheduleHide"
  >
    <button
      type="button"
      class="info-hint__trigger"
      :class="{ 'is-open': open }"
      :aria-label="label"
      :aria-expanded="open"
      :title="label"
      @click="open ? close() : show()"
    >ⓘ</button>
    <span
      v-if="open"
      class="info-hint__bubble"
      role="tooltip"
    >
      <slot />
      <span
        v-for="line in lines"
        :key="line"
        class="info-hint__line"
      >{{ line }}</span>
    </span>
  </span>
</template>

<script setup>
// 长说明折进 ⓘ 气泡；文本用默认插槽或 lines 数组传入，每条一行
import { onBeforeUnmount, ref } from 'vue'

const open = ref(false)
let closeTimer = null

const show = () => {
  clearTimeout(closeTimer)
  open.value = true
}

// 移开后留一点时间让指针进入气泡再关闭
const scheduleHide = () => {
  clearTimeout(closeTimer)
  closeTimer = setTimeout(() => { open.value = false }, 160)
}

const close = () => {
  clearTimeout(closeTimer)
  open.value = false
}

onBeforeUnmount(() => clearTimeout(closeTimer))

defineProps({
  label: {
    type: String,
    default: '查看说明',
  },
  lines: {
    type: Array,
    default: () => [],
  },
  align: {
    type: String,
    default: 'end',
    validator: (value) => ['start', 'end'].includes(value),
  },
})
</script>

<style scoped>
.info-hint {
  position: relative;
  display: inline-flex;
  margin: 0;
  flex-shrink: 0;
}

.info-hint__trigger {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  /* 触控目标 44px，视觉仍是小图标 */
  width: 44px;
  height: 44px;
  margin: -14px -12px -14px 0;
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--color-text-tertiary, #a1a1aa);
  font-size: 14px;
  line-height: 1;
  cursor: pointer;
  -webkit-tap-highlight-color: transparent;
}

.info-hint--start .info-hint__trigger {
  margin: -14px 0 -14px -12px;
}

.info-hint__trigger.is-open,
.info-hint__trigger:hover {
  color: var(--color-primary, #10a37f);
}

.info-hint__bubble {
  position: absolute;
  top: calc(100% + 2px);
  right: 0;
  z-index: 30;
  width: min(240px, calc(100vw - 48px));
  padding: var(--space-2, 8px) var(--space-3, 12px);
  border: 1px solid var(--color-border, #e5e5e7);
  border-radius: var(--radius-md, 10px);
  background: var(--color-surface, #fff);
  color: var(--color-text, #0d0d0d);
  font-size: var(--font-size-caption, 12px);
  line-height: 1.5;
  font-weight: 400;
  text-align: left;
  white-space: normal;
  box-shadow: 0 6px 20px rgba(0, 0, 0, 0.08);
}

.info-hint--start .info-hint__bubble {
  left: 0;
  right: auto;
}

.info-hint__line {
  display: block;
}

.info-hint__line + .info-hint__line {
  margin-top: 4px;
}

.dark .info-hint__bubble {
  background: var(--color-surface-muted, #27272a);
  border-color: var(--color-border, #3f3f46);
  color: var(--color-text, #f5f5f5);
  box-shadow: none;
}
</style>
