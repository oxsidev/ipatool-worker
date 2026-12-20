<template>
  <section
    class="purchase-card"
    :class="status ? `purchase-card--${status.state}` : ''"
  >
    <div class="purchase-card__head">
      <h3 class="purchase-card__title">
        购买状态
      </h3>
      <MobileButton
        type="primary"
        size="small"
        :loading="phase === 'loading'"
        :disabled="disabled || phase === 'loading'"
        @click="$emit('check')"
      >
        {{ buttonText }}
      </MobileButton>
    </div>

    <p
      class="purchase-card__status"
      role="status"
    >
      {{ status?.title || '尚未检测' }}
    </p>
    <p
      v-if="status"
      class="purchase-card__copy"
    >
      {{ status.message }}，{{ status.nextStep }}
    </p>
    <p
      v-else
      class="purchase-card__copy"
    >
      检测一次即可，失败后不会自动重试
    </p>

    <MobileButton
      v-if="status?.state === 'not-purchased'"
      type="default"
      size="small"
      block
      @click="$emit('open-store')"
    >
      前往 App Store 购买
    </MobileButton>

    <div class="purchase-card__records">
      <h4 class="purchase-card__subtitle">
        购买记录
      </h4>
      <p
        v-if="records.length === 0"
        class="purchase-card__copy"
      >
        暂无购买记录
      </p>
      <ul
        v-else
        class="purchase-card__list"
      >
        <li
          v-for="record in records"
          :key="record.id"
        >
          <span>{{ record.appName }}</span>
          <span>{{ record.version ? `v${record.version}` : '版本未知' }}</span>
          <span>{{ record.accountRegion || '地区未识别' }}</span>
          <span>{{ stateLabel(record.state) }}</span>
          <span>{{ formatTime(record.time) }}</span>
        </li>
      </ul>
      <p class="purchase-card__hint">
        购买记录只读，不会自动重试购买
      </p>
    </div>
  </section>
</template>

<script setup>
import { computed } from 'vue'
import MobileButton from './MobileButton.vue'

const props = defineProps({
  status: { type: Object, default: null },
  phase: { type: String, default: 'idle' },
  records: { type: Array, default: () => [] },
  disabled: { type: Boolean, default: false },
})

defineEmits(['check', 'open-store'])

const buttonText = computed(() => {
  if (props.phase === 'loading') return '检测中…'
  if (props.phase === 'success') return '检测完成'
  if (props.phase === 'error') return '检测失败'
  return '检测购买状态'
})

function stateLabel(state) {
  if (state === 'purchased') return '已购买'
  if (state === 'not-purchased') return '确实未购买'
  return '未知'
}

function formatTime(value) {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '时间未知'
  return date.toLocaleString('zh-CN', { hour12: false })
}
</script>

<style scoped>
.purchase-card {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  padding: var(--space-4);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-card);
  background: var(--color-surface-muted);
}

.purchase-card--not-purchased {
  border-color: var(--color-warning-border);
  background: var(--color-warning-bg);
}

.purchase-card--session-expired,
.purchase-card--unknown {
  border-color: var(--color-danger-border);
  background: var(--color-danger-bg);
}

.purchase-card--purchased {
  border-color: var(--color-success-border);
}

.purchase-card__head,
.purchase-card__list li {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
  flex-wrap: wrap;
}

.purchase-card__title,
.purchase-card__subtitle {
  margin: 0;
  color: var(--color-text);
  font-size: var(--font-size-label);
  font-weight: 700;
}

.purchase-card__status {
  margin: 0;
  color: var(--color-text);
  font-size: var(--font-size-body, 14px);
  font-weight: 650;
}

.purchase-card__copy,
.purchase-card__hint {
  margin: 0;
  color: var(--color-text-muted);
  font-size: var(--font-size-caption);
}

.purchase-card__list {
  margin: 0;
  padding: 0;
  list-style: none;
}

.purchase-card__list li {
  justify-content: flex-start;
  padding: 6px 0;
  border-top: 1px solid var(--color-border);
  color: var(--color-text);
  font-size: var(--font-size-caption);
}
</style>
