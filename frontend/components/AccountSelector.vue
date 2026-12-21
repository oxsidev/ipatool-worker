<template>
  <div
    ref="root"
    class="account-selector"
    @keydown.esc.stop="closePicker"
  >
    <button
      ref="trigger"
      type="button"
      class="account-trigger"
      :aria-expanded="open"
      @click="open = !open"
    >
      <span class="account-identity">
        <span class="account-email" :title="modelValue">{{ modelValue || emptyLabel }}</span>
        <span v-if="modelValue" class="account-region">{{ regionText(modelValue) }}</span>
      </span>
      <SvgIcon class="account-icon" :icon="chevronDownIcon" />
    </button>

    <div v-if="open" class="account-menu" aria-label="本地账号">
      <p v-if="readError" class="account-feedback" role="alert">{{ readError }}</p>
      <button
        v-if="!accounts.length"
        type="button"
        class="account-pick"
        :disabled="loading"
        @click="addAccount"
      >
        {{ readError ? '前往设置重试' : '前往设置添加' }}
      </button>
      <div v-for="email in accounts" :key="email" class="account-row">
        <button
          type="button"
          class="account-pick"
          :aria-pressed="email === modelValue"
          :disabled="busy"
          @click="pickAccount(email)"
        >
          <span class="account-identity">
            <span class="account-email" :title="email">{{ email }}</span>
            <span class="account-region">
              {{ regionText(email) }}
              <span v-if="email === defaultEmail" class="account-badge">默认</span>
            </span>
          </span>
        </button>
        <button
          v-if="email !== defaultEmail || defaultFeedback.email === email"
          type="button"
          class="account-default"
          :aria-label="`${defaultButtonText(email)} ${email}`"
          :disabled="email === defaultEmail"
          @click="$emit('set-default', email)"
        >
          {{ defaultButtonText(email) }}
        </button>
        <SvgIcon
          v-if="email === modelValue"
          class="account-icon account-check"
          :icon="checkIcon"
        />
      </div>
      <p v-if="busy" class="account-feedback">请等待当前操作完成</p>
    </div>
    <p v-if="selectionFeedback" class="account-feedback" role="status">{{ selectionFeedback }}</p>
  </div>
</template>

<script setup>
import { computed, onMounted, onUnmounted, ref } from 'vue'
import SvgIcon from './SvgIcon.vue'
import { formatRegionLabel } from '../utils/regionIdentity.js'
import chevronDownIcon from '../assets/icons/chevron-down.svg?raw'
import checkIcon from '../assets/icons/check.svg?raw'

const props = defineProps({
  accounts: { type: Array, default: () => [] },
  modelValue: { type: String, default: '' },
  accountRegions: { type: Object, default: () => ({}) },
  defaultEmail: { type: String, default: '' },
  defaultFeedback: { type: Object, default: () => ({}) },
  selectionFeedback: { type: String, default: '' },
  readError: { type: String, default: '' },
  loading: Boolean,
  busy: Boolean,
})

const emit = defineEmits(['add-account', 'select', 'set-default'])
const root = ref(null)
const trigger = ref(null)
const open = ref(false)
const emptyLabel = computed(() => {
  if (props.readError) return '本地账号读取失败'
  return props.loading ? '正在读取本地账号…' : '暂无本地账号'
})

function regionText(email) {
  return formatRegionLabel(props.accountRegions[email])
}

function defaultButtonText(email) {
  if (props.defaultFeedback.email === email) {
    if (props.defaultFeedback.phase === 'error') return '设置失败，重试'
    if (props.defaultFeedback.phase === 'success') return '已设为默认'
  }
  return '设为默认'
}

function closePicker() {
  open.value = false
  trigger.value?.focus()
}

function pickAccount(email) {
  closePicker()
  emit('select', email)
}

function addAccount() {
  closePicker()
  emit('add-account')
}

function onDocumentClick(event) {
  if (!root.value?.contains(event.target)) open.value = false
}

onMounted(() => document.addEventListener('click', onDocumentClick))
onUnmounted(() => document.removeEventListener('click', onDocumentClick))
</script>

<style scoped>
.account-selector {
  position: relative;
  min-width: 0;
  z-index: 30;
}

.account-trigger,
.account-pick,
.account-default {
  min-height: 44px;
  min-width: 44px;
  border-radius: var(--radius-control);
  text-align: start;
}

.account-trigger {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  width: 100%;
  padding: 6px 10px;
  background: var(--color-bg);
}

.account-trigger[aria-expanded="true"] .account-icon { transform: rotate(180deg); }

.account-identity {
  display: grid;
  min-width: 0;
}

.account-email {
  overflow: hidden;
  font-size: 13px;
  font-weight: 600;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.account-region,
.account-feedback {
  font-size: 12px;
  color: var(--color-text-muted);
}

.account-icon {
  width: 16px;
  height: 16px;
  flex: none;
}

.account-menu {
  position: absolute;
  inset-block-start: calc(100% + 4px);
  inset-inline-start: 0;
  width: min(320px, calc(100vw - 24px));
  max-height: min(55vh, 360px);
  overflow: auto;
  overscroll-behavior: contain;
  padding: 6px;
  border: 1px solid var(--color-border);
  border-radius: var(--radius-card);
  background: var(--color-surface);
  box-shadow: var(--shadow-elevated-hover);
}

.account-row {
  display: flex;
  align-items: center;
  gap: 4px;
}

.account-pick {
  flex: 1;
  padding: 6px 8px;
}

.account-default {
  padding: 4px 8px;
  font-size: 12px;
  color: var(--color-primary);
}

.account-trigger:hover,
.account-pick:hover,
.account-default:hover { background: var(--color-primary-soft); }

button:disabled { opacity: .65; cursor: default; }
.account-check { color: var(--color-success); }
.account-badge { margin-inline-start: 4px; color: var(--color-primary); }
.account-feedback { margin: 4px 0; }
</style>
