<template>
  <div
    id="app"
    :class="{ dark: isDark }"
    class="app-root h-[100dvh] min-h-[100svh] overflow-hidden bg-surface-page text-txt transition-colors duration-200 dark:bg-surface-dark-page dark:text-txt-dark"
  >
    <!-- 离线 / 弱网状态条：登录前后都在，桌面与移动共用 -->
    <div class="app-banner-slot">
      <OfflineBanner />
    </div>

    <div
      v-if="authState === 'loading' || authState === 'error'"
      class="flex h-full items-center justify-center overflow-hidden"
    >
      <div class="text-label text-txt-secondary dark:text-txt-dark-secondary">
        <template v-if="authState === 'loading'">正在检查管理员会话…</template>
        <template v-else>
          <p role="alert">无法检查管理员会话</p>
          <MobileButton @click="checkAuth">重试</MobileButton>
        </template>
      </div>
    </div>

    <Login
      v-else-if="authState === 'unauthenticated'"
      class="app-view"
      @login-success="onLoginSuccess"
    />

    <template v-else>
      <div class="app-view mx-auto w-full max-w-[960px] overflow-hidden">
        <Shell
          :logging-out="loggingOut"
          @logout="handleLogout"
        />
      </div>
    </template>
  </div>
</template>

<script setup>
import { defineAsyncComponent, onMounted, onUnmounted, ref } from 'vue'

import MobileButton from './components/MobileButton.vue'
import { Confirm } from './components/MobileConfirm.vue'
import { Toast } from './components/MobileToast.vue'
import { useDark } from './composables/useDark'
import OfflineBanner from './components/OfflineBanner.vue'
import { useAppStore } from './stores/app'
import { useKeyboardAware } from './composables/useKeyboardAware'
import { STORAGE_KEYS } from './utils/storage.js'
import { applyAccentColor } from './utils/theme'

const Shell = defineAsyncComponent(() => import('./components/Shell.vue'))
const Login = defineAsyncComponent(() => import('./components/Login.vue'))

const { isDark } = useDark()
const appStore = useAppStore()

const authState = ref('loading')
const loggingOut = ref(false)

useKeyboardAware()

const lockRootViewport = () => {
  document.documentElement.style.overflow = 'hidden'
  document.body.style.overflow = 'hidden'
  document.body.style.overscrollBehavior = 'none'
}

const unlockRootViewport = () => {
  document.documentElement.style.overflow = ''
  document.body.style.overflow = ''
  document.body.style.overscrollBehavior = ''
}

async function checkAuth() {
  authState.value = 'loading'
  try {
    authState.value = await appStore.checkAuth() ? 'authenticated' : 'unauthenticated'
  } catch {
    authState.value = 'error'
  }
}

function onLoginSuccess() {
  authState.value = 'authenticated'
}

function onSessionExpired() {
  if (authState.value !== 'authenticated' || loggingOut.value) return
  appStore.setAuthUser(null)
  authState.value = 'unauthenticated'
  Toast.error('管理员会话已过期，请重新登录')
}

async function handleLogout() {
  if (loggingOut.value) return
  loggingOut.value = true
  try {
    const ok = await Confirm.show({
      title: '退出确认',
      message: '确定要退出登录吗？',
      confirmText: '退出',
      cancelText: '取消',
      type: 'danger',
    })
    if (!ok) return
    await appStore.logoutAdmin()
    authState.value = 'unauthenticated'
    Toast.success('已退出登录')
  } catch {
    Toast.error('退出失败，请重试')
  } finally {
    loggingOut.value = false
  }
}

onMounted(() => {
  const savedAccentColor = localStorage.getItem(STORAGE_KEYS.ACCENT_COLOR)
  if (savedAccentColor) {
    applyAccentColor(savedAccentColor)
  }
  lockRootViewport()
  window.addEventListener('admin-session-expired', onSessionExpired)
  checkAuth()
})

onUnmounted(() => {
  window.removeEventListener('admin-session-expired', onSessionExpired)
  unlockRootViewport()
})
</script>

<style scoped>
:global(html),
:global(body),
:global(#app) {
  height: 100%;
  overflow: hidden;
  overscroll-behavior: none;
}

.app-root {
  display: flex;
  flex-direction: column;
  /* 安全区留白只加一次，子页面不再重复处理 */
  padding-top: env(safe-area-inset-top, 0px);
}

.app-banner-slot:empty {
  display: none;
}

.app-view {
  flex: 1;
  min-height: 0;
}

#app {
  isolation: isolate;
}
</style>
