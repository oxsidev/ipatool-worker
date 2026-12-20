<template>
  <div
    ref="root"
    class="acct-sel"
    @keydown.esc.stop="open = false"
    :class="{ 'account-select-bar--fused-bottom': accounts.length > 0 }"
  >
    <div
      v-if="accounts.length === 0"
      class="acct-alert"
    >
      <div class="acct-alert__icon">
        <SvgIcon
          class="acct-alert__svg"
          :icon="alertTriangleIcon"
        />
      </div>
      <div class="acct-alert__content">
        <div class="acct-alert__title">
          暂无已保存的 Apple 账号
        </div>
        <p class="acct-alert__desc">
          请先在设置中添加 Apple ID，然后才能下载应用
        </p>
        <MobileButton
          type="primary"
          size="small"
          plain
          class="mt-2"
          @click="$emit('add-account')"
        >
          前往设置添加
        </MobileButton>
      </div>
    </div>

    <div
      v-else
      class="acct-menu-host"
    >
      <div
        v-if="accounts.length === 1"
        class="acct-chip"
      >
        <span class="acct-chip__dot" />
        <span class="acct-chip__content">
          <span class="acct-chip__email">{{ displayEmail }}</span>
          <span class="acct-chip__region">{{ regionText(displayEmail) }}</span>
          <span
            v-if="displayEmail === defaultEmail"
            class="acct-chip__badge"
          >默认</span>
        </span>
        <button
          type="button"
          class="acct-default"
          :disabled="defaultBusy(accounts[0])"
          @click="onSetDefault(accounts[0])"
        >
          {{ defaultButtonText(accounts[0]) }}
        </button>
      </div>
      <button
        v-else
        type="button"
        class="acct-chip acct-chip--clickable"
        :aria-expanded="String(open)"
        @click="onChipClick"
      >
        <span class="acct-chip__dot" />
        <span class="acct-chip__content">
          <span class="acct-chip__email">{{ displayEmail }}</span>
          <span class="acct-chip__region">{{ regionText(displayEmail) }}</span>
          <span
            v-if="displayEmail === defaultEmail"
            class="acct-chip__badge"
          >默认</span>
        </span>
        <span class="acct-chip__arrow">
          <SvgIcon
            class="acct-chip__chevron"
            :icon="chevronDownIcon"
          />
        </span>
      </button>

      <div
        v-if="open && accounts.length > 1"
        class="acct-menu"
        role="listbox"
        @click.stop
      >
        <div
          v-for="email in accounts"
          :key="email"
          class="acct-menu__row"
          role="option"
          :aria-selected="email === selectedEmail"
        >
          <button
            type="button"
            class="acct-menu__pick"
            @click="pickAccount(email)"
          >
            <span class="acct-menu__email">{{ email }}</span>
            <span class="acct-menu__region">{{ regionText(email) }}</span>
          </button>
          <button
            type="button"
            class="acct-default"
            :disabled="defaultBusy(email)"
            @click="onSetDefault(email)"
          >
            {{ defaultButtonText(email) }}
          </button>
          <SvgIcon
            v-if="email === selectedEmail"
            class="acct-menu__check"
            :icon="checkIcon"
          />
        </div>
      </div>
    </div>
  </div>
</template>

<script setup>
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import MobileButton from './MobileButton.vue'
import SvgIcon from './SvgIcon.vue'
import { formatRegionLabel } from '../utils/regionIdentity.js'
import alertTriangleIcon from '../assets/icons/alert-triangle.svg?raw'
import chevronDownIcon from '../assets/icons/chevron-down.svg?raw'
import checkIcon from '../assets/icons/check.svg?raw'

const props = defineProps({
  accounts: { type: Array, default: () => [] },
  modelValue: { type: String, default: '' },
  accountRegions: { type: Object, default: () => ({}) },
  defaultEmail: { type: String, default: '' },
  defaultFeedback: { type: Object, default: () => ({ email: '', phase: 'idle', text: '' }) },
})

const emit = defineEmits(['update:modelValue', 'add-account', 'select', 'set-default'])

const root = ref(null)
const open = ref(false)
const selectedEmail = ref(props.modelValue)

const displayEmail = computed(() => selectedEmail.value || props.accounts[0] || '')

watch(() => props.modelValue, (value) => {
  selectedEmail.value = value || ''
})

watch(() => props.accounts, (accounts) => {
  if (selectedEmail.value && !accounts.includes(selectedEmail.value)) {
    selectedEmail.value = ''
    open.value = false
    emit('update:modelValue', '')
  }
})

function regionText(email) {
  if (!email) return '地区未识别'
  return formatRegionLabel(props.accountRegions?.[email])
}

function defaultBusy(email) {
  return props.defaultFeedback?.email === email && props.defaultFeedback?.phase === 'saving'
}

function defaultButtonText(email) {
  const feedback = props.defaultFeedback || {}
  if (feedback.email === email && feedback.phase === 'saving') return '处理中'
  if (feedback.email === email && feedback.phase === 'error') return '设置失败'
  if (feedback.email === email && feedback.phase === 'success') return '已设为默认'
  if (props.defaultEmail === email) return '已是默认'
  return '设为默认'
}

function onChipClick() {
  if (props.accounts.length < 2) return
  open.value = !open.value
}

function closePicker() {
  open.value = false
}

function pickAccount(email) {
  selectedEmail.value = email
  open.value = false
  emit('update:modelValue', email)
  emit('select', email)
}

function onSetDefault(email) {
  if (!email || defaultBusy(email)) return
  emit('set-default', email)
}

function onDocumentClick(event) {
  if (!root.value?.contains(event.target)) open.value = false
}

onMounted(() => document.addEventListener('click', onDocumentClick))
onUnmounted(() => document.removeEventListener('click', onDocumentClick))
</script>

<style scoped>
.acct-sel {
  position: relative;
  width: 100%;
}

.account-select-bar--fused-bottom {
  border-top: none;
  margin-top: -1px;
  border-radius: 0 0 var(--radius-card) var(--radius-card);
  padding: 10px 12px;
  background: var(--color-bg-surface, var(--color-surface));
  border: 1px solid var(--color-border);
}

.acct-alert {
  display: flex;
  align-items: flex-start;
  gap: var(--space-3, 12px);
  padding: var(--space-3, 12px) var(--space-3-5, 14px);
  background: var(--color-warning-bg);
  border: 1px solid var(--color-warning-border);
  border-radius: var(--radius-card);
}

.acct-alert__icon { flex-shrink: 0; margin-top: 2px; }
.acct-alert__svg { width: 20px; height: 20px; color: var(--color-warning); }
.acct-alert__title { font-size: var(--font-size-body, 14px); font-weight: 600; color: var(--color-text); }
.acct-alert__desc { font-size: var(--font-size-caption, 12px); color: var(--color-text-muted); margin: var(--space-1, 4px) 0 0; }

.acct-menu-host { position: relative; }

.acct-chip {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  /* 触控目标 ≥ 44px */
  min-height: var(--size-control-md, 44px);
  padding: 5px 10px;
  border-radius: var(--radius-control);
  background: var(--color-surface-muted);
  border: none;
  min-width: 0;
  text-align: left;
  cursor: default;
  -webkit-tap-highlight-color: transparent;
  color: inherit;
}

.acct-chip--clickable { cursor: pointer; }
.acct-chip--clickable:hover { box-shadow: 0 0 0 1px var(--color-border); }

.acct-chip__dot {
  flex-shrink: 0;
  width: 6px;
  height: 6px;
  border-radius: var(--radius-full);
  background: var(--color-success);
}

.acct-chip__content {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  flex: 1;
  overflow: hidden;
}

.acct-chip__email {
  font-size: var(--font-size-caption);
  font-weight: 500;
  color: var(--color-text);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.acct-chip__region,
.acct-menu__region {
  font-size: var(--font-size-caption);
  color: var(--color-text-muted);
  white-space: nowrap;
  flex-shrink: 0;
}

.acct-chip__badge {
  flex-shrink: 0;
  padding: 0 6px;
  border-radius: var(--radius-full);
  background: var(--color-primary-soft);
  color: var(--color-primary);
  font-size: var(--font-size-caption);
  line-height: 18px;
}

.acct-chip__arrow {
  display: flex;
  flex-shrink: 0;
  color: var(--color-text-muted);
}
/* 展开时箭头转向，提示「向下展开」 */
.acct-chip__arrow {
  transition: transform 0.2s ease;
}
.acct-chip__arrow.is-open {
  transform: rotate(180deg);
}

.acct-chip__chevron { width: 16px; height: 16px; }

.acct-menu {
  position: absolute;
  top: calc(100% + 4px);
  left: 0;
  right: 0;
  z-index: 30;
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 6px;
  background: var(--color-surface);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-card);
  box-shadow: var(--shadow-elevated-hover);
  max-height: min(60vh, 420px);
  overflow-y: auto;
  overscroll-behavior: contain;
}

.acct-menu__row {
  display: flex;
  align-items: center;
  /* 触控目标 ≥ 44px */
  min-height: var(--size-control-md, 44px);
  gap: 8px;
  min-width: 0;
}

.acct-menu__pick {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  justify-content: center;
  gap: 2px;
  flex: 1;
  min-width: 0;
  /* 触控目标 ≥ 44px（含上下 8px 内距） */
  min-height: var(--size-control-md, 44px);
  padding: 8px;
  border: 0;
  border-radius: var(--radius-control);
  background: transparent;
  color: var(--color-text);
  text-align: left;
  cursor: pointer;
}

.acct-menu__pick:hover { background: var(--color-surface-muted); }

.acct-menu__email {
  max-width: 100%;
  overflow: hidden;
  font-size: var(--font-size-label);
  font-weight: 600;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.acct-menu__check {
  width: 16px;
  height: 16px;
  flex-shrink: 0;
  color: var(--color-success);
}

.acct-default {
  flex-shrink: 0;
  padding: 4px 8px;
  border: 1px solid var(--color-border);
  border-radius: var(--radius-control);
  background: var(--color-surface);
  color: var(--color-text);
  font-size: var(--font-size-caption);
  cursor: pointer;
}

.acct-default:disabled {
  cursor: default;
  color: var(--color-text-muted);
}
</style>
