<template>
  <!-- 状态圆点：放在名称前面，悬停（桌面）或点按（移动）显示状态说明 -->
  <span
    class="status-dot"
    :class="[`status-dot--${tone}`, { 'is-static': !label }]"
    :role="label ? 'img' : undefined"
    :aria-label="label || undefined"
    :title="label || undefined"
    tabindex="-1"
  >
    <span class="status-dot__dot" aria-hidden="true" />
    <span
      v-if="label"
      class="status-dot__tip"
      role="tooltip"
    >{{ label }}</span>
  </span>
</template>

<script setup>
defineProps({
  // 状态语义：success 已就绪 / warning 待处理 / danger 失败 / neutral 未知
  tone: {
    type: String,
    default: 'neutral',
    validator: (value) => ['success', 'warning', 'danger', 'neutral'].includes(value),
  },
  label: {
    type: String,
    default: '',
  },
})
</script>

<style scoped>
.status-dot {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  flex-shrink: 0;
  -webkit-tap-highlight-color: transparent;
}

.status-dot__dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--color-text-tertiary, #c0c0c0);
}

.status-dot--success .status-dot__dot {
  background: var(--color-success, #34c759);
}

.status-dot--warning .status-dot__dot {
  background: var(--color-warning, #f59e0b);
}

.status-dot--danger .status-dot__dot {
  background: var(--color-danger, #ef4444);
}

.status-dot__tip {
  position: absolute;
  left: 50%;
  bottom: calc(100% + 6px);
  z-index: 20;
  transform: translateX(-50%) translateY(2px);
  padding: 4px 8px;
  border-radius: var(--radius-md, 8px);
  background: var(--color-text, #0d0d0d);
  color: var(--color-text-inverse, #fff);
  font-size: var(--font-size-caption, 12px);
  font-weight: 400;
  line-height: 1.4;
  white-space: nowrap;
  opacity: 0;
  pointer-events: none;
  transition: opacity 0.15s ease, transform 0.15s ease;
}

/* 桌面：悬停或键盘聚焦时显示 */
@media (hover: hover) and (pointer: fine) {
  .status-dot:hover .status-dot__tip {
    opacity: 1;
    transform: translateX(-50%) translateY(0);
  }
}

/* 移动：点按（focus）显示，与 title 提示互补 */
.status-dot:focus .status-dot__tip {
  opacity: 1;
  transform: translateX(-50%) translateY(0);
}

.dark .status-dot__tip {
  background: var(--color-surface-muted, #27272a);
  color: var(--color-text, #f5f5f5);
  border: 1px solid var(--color-border, #3f3f46);
}

@media (prefers-reduced-motion: reduce) {
  .status-dot__tip {
    transition: none;
  }
}
</style>
