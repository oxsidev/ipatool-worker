<template>
  <!-- 第二步：只输入 6 位验证码。账号只用于确认，不要求重新输入密码 -->
  <section
    class="code-step"
    role="group"
    aria-label="输入验证码"
  >
    <div class="code-step__head">
      <h3 class="code-step__title">
        第 2 步 · 输入验证码
      </h3>
      <InfoHint
        label="验证码说明"
        :lines="[
          'Apple 已把 6 位验证码推送到该账号的受信任设备',
          '验证码只用于完成这次登录，不会保存在本地',
          '连续输错次数达到上限或挑战过期后，需要从第一步重新登录',
        ]"
      />
    </div>

    <p
      v-if="email"
      class="code-step__account"
    >
      账号 {{ email }}
    </p>

    <MobileInput
      v-model="code"
      type="text"
      label="6 位验证码"
      placeholder="受信任设备上收到的验证码"
      autocomplete="one-time-code"
      inputmode="numeric"
      maxlength="6"
      :disabled="busy"
      :error="error"
      @keyup.enter="submit"
    />

    <p
      class="code-step__remaining"
      role="status"
    >
      还可尝试 {{ remaining }} 次验证码
    </p>

    <div class="code-step__actions">
      <MobileButton
        type="primary"
        size="medium"
        :disabled="!complete || busy"
        :loading="busy"
        @click="submit"
      >
        {{ busy ? '验证中…' : '完成登录' }}
      </MobileButton>
      <MobileButton
        type="default"
        size="medium"
        :disabled="busy"
        @click="$emit('cancel')"
      >
        取消
      </MobileButton>
    </div>
  </section>
</template>

<script setup>
import { computed, ref } from 'vue'
import MobileButton from './MobileButton.vue'
import MobileInput from './MobileInput.vue'
import InfoHint from './InfoHint.vue'
import { isCompleteCode, normalizeCode } from '../utils/appleLoginFlow.js'

const props = defineProps({
  email: { type: String, default: '' },
  error: { type: String, default: '' },
  busy: { type: Boolean, default: false },
  remaining: { type: Number, default: 3 },
})

const emit = defineEmits(['submit', 'cancel'])

const code = ref('')
const complete = computed(() => isCompleteCode(code.value))

function submit() {
  if (!complete.value || props.busy) return
  emit('submit', normalizeCode(code.value))
  // The code is spent either way; the next attempt needs a fresh one.
  code.value = ''
}
</script>

<style scoped>
.code-step {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  padding: var(--space-4);
  border: 1px solid var(--color-primary-soft);
  border-radius: var(--radius-xl);
  background: var(--color-surface);
}

.code-step__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
}

.code-step__title {
  margin: 0;
  color: var(--color-text);
  font-size: var(--font-size-section);
  font-weight: 700;
}

.code-step__account {
  margin: 0;
  color: var(--color-text-muted);
  font-size: var(--font-size-caption);
  word-break: break-all;
}

.code-step__remaining {
  margin: 0;
  color: var(--color-text-muted);
  font-size: var(--font-size-caption);
}

.code-step__actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
}
</style>
