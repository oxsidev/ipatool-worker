<template>
  <section class="history-panel">
    <div class="history-panel__head">
      <h2 class="history-panel__title">
        下载历史
      </h2>
      <MobileButton
        type="danger"
        size="small"
        plain
        :loading="phase === 'loading'"
        :disabled="phase === 'loading' || (items.length === 0 && phase !== 'error')"
        @click="$emit('clear')"
      >
        {{ buttonText }}
      </MobileButton>
    </div>
    <p
      class="history-panel__status"
      role="status"
    >
      {{ statusText }}
    </p>
    <ul
      v-if="items.length"
      class="history-panel__list"
    >
      <li
        v-for="item in items"
        :key="item.id"
      >
        <span class="history-panel__name">{{ item.appName }}</span>
        <span>{{ item.version ? `v${item.version}` : '版本未知' }}</span>
        <span>{{ item.accountRegion || '地区未识别' }}</span>
        <span>{{ formatTime(item.time) }}</span>
        <span class="history-panel__result">
          <StatusDot :tone="item.result === 'success' ? 'success' : item.result === 'cancelled' ? 'neutral' : 'danger'" />
          {{ resultLabel(item.result) }}
        </span>
        <span v-if="item.reason">{{ STAGE_LABELS[item.stage] || '阶段未记录' }}：{{ item.reason }}</span>
      </li>
    </ul>
  </section>
</template>

<script setup>
import { computed } from 'vue'
import { STAGE_LABELS } from '../utils/pipelineStages.js'
import StatusDot from './StatusDot.vue'
import MobileButton from './MobileButton.vue'

const props = defineProps({
  items: { type: Array, default: () => [] },
  phase: { type: String, default: 'idle' },
})

defineEmits(['clear'])

const cleared = computed(() => props.phase === 'success' && props.items.length === 0)

const buttonText = computed(() => {
  if (props.phase === 'loading') return '清除中…'
  if (cleared.value) return '已清除'
  if (props.phase === 'error') return '清除失败'
  return '清除历史'
})

const statusText = computed(() => {
  if (props.phase === 'loading') return '正在清除下载历史'
  if (cleared.value) return '下载历史已清除'
  if (props.phase === 'error') return '清除失败，请再试一次'
  if (!props.items.length) return '暂无下载历史'
  return `共 ${props.items.length} 条，不含密码或令牌`
})

function resultLabel(result) {
  return {
    success: '成功',
    failed: '失败',
    'not-purchased': '确实未购买',
    'session-expired': '登录失效',
    cancelled: '已取消',
    unknown: '未知',
  }[result] || '未知'
}

function formatTime(value) {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '时间未知'
  return date.toLocaleString('zh-CN', { hour12: false })
}
</script>

<style scoped>
.history-panel {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  padding: var(--space-3);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-card);
  background: var(--color-surface);
}

.history-panel__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
}

.history-panel__title {
  margin: 0;
  color: var(--color-text);
  font-size: var(--font-size-label);
  font-weight: 700;
}

.history-panel__status {
  margin: 0;
  color: var(--color-text-muted);
  font-size: var(--font-size-caption);
}

.history-panel__list {
  margin: 0;
  padding: 0;
  list-style: none;
}

.history-panel__list li {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 10px;
  align-items: center;
  min-height: 48px;
  padding: 8px 0;
  border-top: 1px solid var(--color-border);
  color: var(--color-text-muted);
  font-size: var(--font-size-caption);
}

.history-panel__result {
  display: inline-flex;
  align-items: center;
  gap: 5px;
}

.history-panel__name {
  flex: 0 0 min(10rem, 45%);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--color-text);
  font-weight: 600;
}
</style>
