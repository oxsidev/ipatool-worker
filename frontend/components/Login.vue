<template>
  <div class="login-shell flex items-center justify-center bg-surface-page dark:bg-surface-dark-page px-5 py-10">
    <div class="w-full max-w-[420px]">
      <!-- Brand Area -->
      <div class="mb-8 flex flex-col items-center text-center">
        <div class="brand-icon">
          i
        </div>
        <h1 class="mb-1 text-[20px] font-bold text-txt dark:text-txt-dark">
          ipaTool
        </h1>
        <p class="text-[14px] text-txt-secondary dark:text-txt-dark-secondary">
          IPA 下载 · 签名 · 管理
        </p>
      </div>

      <form
        class="login-form space-y-3"
        @submit.prevent="handleLogin"
      >
        <MobileInput
          v-model="loginForm.username"
          label="用户名"
          required
          autocomplete="username"
          placeholder="请输入用户名"
          :error="loginErrors.username"
          @keyup.enter="handleLogin"
        />

        <MobileInput
          v-model="loginForm.password"
          type="password"
          label="密码"
          required
          autocomplete="current-password"
          placeholder="请输入密码"
          :error="loginErrors.password"
          @keyup.enter="handleLogin"
        />

        <button
          type="submit"
          class="hidden"
          aria-hidden="true"
        />

        <button
          type="button"
          class="login-btn"
          :disabled="loginLoading"
          @click="handleLogin"
        >
          {{ buttonLabel }}
        </button>
      </form>

      <!-- 失败与离线都留一个重试入口，而不是死胡同。
           离线本身已由顶部状态条说明，这里只提示「网络恢复后会自动重试」 -->
      <RetryNote
        v-if="loginError && !failedWhileOffline"
        :message="loginError"
        retryable
        :retrying="loginLoading"
        class="mt-3"
        @retry="handleLogin"
      />
      <p
        v-else-if="loginError"
        class="login-auto-retry"
        role="status"
      >
        {{ loginError }} · 网络恢复后自动重试
      </p>

      <div class="mt-6 text-center">
        <p class="mb-2 text-[12px] text-txt-tertiary dark:text-txt-dark-tertiary">
          首次登录需要修改初始密码
        </p>
        <p class="text-[12px] text-txt-tertiary dark:text-txt-dark-tertiary">
          v{{ appVersion }}
        </p>
      </div>
    </div>
  </div>
</template>

<script setup>
/* global __APP_VERSION__ */
import { computed, reactive, ref, watch } from 'vue'
import { useAppStore } from '@/stores/app'
import MobileInput from './MobileInput.vue'
import RetryNote from './RetryNote.vue'
import { Toast } from './MobileToast.vue'
import { useConnectivity } from '../composables/useConnectivity.js'
import { clearDraft, hydrate, pick, writeDraft } from '../utils/formDraft.js'
import { OFFLINE_ERROR } from '../utils/connectivity.js'

const emit = defineEmits(['login-success'])
const appStore = useAppStore()
const appVersion = typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : 'dev'
const { online } = useConnectivity()

const DRAFT_KEY = 'login'

const loginLoading = ref(false)
const loginError = ref('')
const failedWhileOffline = ref(false)

// 登录失败（含离线）后保留输入，并给出重试入口
const loginForm = reactive(hydrate({ username: '', password: '' }, DRAFT_KEY))

watch(loginForm, (value) => {
  writeDraft(DRAFT_KEY, pick(value, ['username', 'password']))
})

const offline = computed(() => !online.value)
const buttonLabel = computed(() => (loginLoading.value ? '登录中...' : '登录'))

const loginErrors = reactive({
  username: '',
  password: ''
})

function clearLoginErrors() {
  loginErrors.username = ''
  loginErrors.password = ''
}

function validateLoginForm() {
  clearLoginErrors()
  if (!loginForm.username) {
    loginErrors.username = '请输入用户名'
    throw new Error('请输入用户名')
  }
  if (!loginForm.password) {
    loginErrors.password = '请输入密码'
    throw new Error('请输入密码')
  }
}

const handleLogin = async () => {
  if (loginLoading.value) return
  loginError.value = ''
  clearLoginErrors()
  try {
    validateLoginForm()
    if (offline.value) {
      failedWhileOffline.value = true
      loginError.value = OFFLINE_ERROR
      return
    }
    loginLoading.value = true
    await appStore.loginAdmin(loginForm.username, loginForm.password)
    clearDraft(DRAFT_KEY)
    failedWhileOffline.value = false
    Toast.success('登录成功')
    emit('login-success')
  } catch (e) {
    if (e?.status === 429) {
      loginError.value = `登录尝试过多，请 ${e.retryAfter || 60} 秒后重试`
    } else if (e?.offline) {
      failedWhileOffline.value = true
      loginError.value = OFFLINE_ERROR
    } else {
      loginError.value = e?.message || '登录失败'
    }
    Toast.error(loginError.value)
  } finally {
    loginLoading.value = false
  }
}

// 网络恢复后自动重试被离线拦下的那次登录
watch(online, (isOnline, wasOnline) => {
  if (isOnline && !wasOnline && failedWhileOffline.value) {
    failedWhileOffline.value = false
    loginError.value = ''
    handleLogin()
  }
})
</script>

<style scoped>
.login-shell {
  min-height: 100%;
  overflow-y: auto;
  overscroll-behavior: contain;
  -webkit-overflow-scrolling: touch;
  padding-bottom: max(40px, var(--kb-inset-bottom, 0px));
  -webkit-tap-highlight-color: transparent;
}

.login-auto-retry {
  margin: 12px 0 0;
  font-size: var(--font-size-label, 13px);
  color: var(--color-text-muted, #6e6e80);
  text-align: center;
}

.brand-icon {
  width: 64px;
  height: 64px;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--radius-xl);
  background: var(--color-primary);
  color: var(--color-text-inverse);
  font-size: 28px;
  font-weight: 700;
  margin-bottom: var(--space-3);
}

.login-btn {
  width: 100%;
  /* iOS 触控目标 ≥ 44px */
  min-height: max(var(--size-control-lg), 48px);
  padding: 14px;
  border-radius: var(--radius-xl);
  border: none;
  background: var(--color-primary);
  color: var(--color-text-inverse);
  font-size: var(--font-size-section);
  font-weight: 600;
  cursor: pointer;
  margin-top: 8px;
  transition: background 0.15s ease, transform 0.15s ease;
  -webkit-tap-highlight-color: transparent;
}
.login-btn:active:not(:disabled) {
  background: var(--color-primary-hover, #0e8c6b);
  transform: scale(0.98);
}
.login-btn:disabled {
  background: var(--color-text-disabled, #d1d5db);
  cursor: not-allowed;
}
</style>
