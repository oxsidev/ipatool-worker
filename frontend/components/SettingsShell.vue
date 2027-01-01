<template>
  <div class="settings-page">
    <div class="settings-page__fixed">
      <h1 class="page-title">
        设置
      </h1>
    </div>

    <div class="settings-page__scroll">
      <div class="settings-page__scroll-inner">
        <p class="section-label">
          账户
        </p>
        <div class="settings-card">
          <div class="settings-row">
            <div class="sr-left">
              <div class="sr-icon sr-icon--neutral">
                👤
              </div>
              <div class="sr-label">
                登录用户名
              </div>
            </div>
            <div class="sr-right">
              <span>{{ appStore.authState.user?.username || '—' }}</span>
            </div>
          </div>
        </div>

        <p class="section-label">
          凭据加密
        </p>
        <div class="settings-card settings-card--copy">
          <div class="settings-row settings-row--copy">
            <div class="sr-left sr-left--copy">
              <div class="sr-icon sr-icon--success">
                🔐
              </div>
              <div>
                <div class="sr-label">
                  AES-256-GCM
                  <InfoHint
                    align="start"
                    label="凭据存储说明"
                    :lines="['Apple 账号凭据加密后保存在当前浏览器，密钥自动管理']"
                  />
                </div>
                <p
                  class="sr-status"
                  :class="encryptionReady ? 'sr-status--success' : 'sr-status--warning'"
                >
                  <StatusDot
                    :tone="encryptionError ? 'danger' : (encryptionReady ? 'success' : 'warning')"
                    :label="encryptionError || (encryptionReady ? '凭据加密可用' : '正在初始化加密密钥')"
                  />
                  {{ encryptionError || (encryptionReady ? '加密已就绪' : '初始化中…') }}
                </p>
                <MobileButton
                  v-if="encryptionError"
                  size="small"
                  :loading="accountManager.loading.value"
                  @click="refreshState"
                >
                  重试
                </MobileButton>
              </div>
            </div>
          </div>
        </div>

        <p class="section-label">
          Apple ID 账号
        </p>
        <div
          v-if="encryptionReady"
          class="settings-card"
        >
          <div v-if="accountManager.readError.value || accountReadError">
            <p role="alert">{{ accountManager.readError.value || accountReadError }}</p>
            <MobileButton
              size="small"
              :loading="accountManager.loading.value"
              @click="refreshState"
            >
              重试
            </MobileButton>
          </div>
          <p v-else-if="!appleEmails.length" role="status">暂无本地账号，请添加或从备份恢复</p>
          <div
            v-for="email in appleEmails"
            :key="email"
            class="settings-row settings-row--account"
          >
            <div class="sr-left">
              <div class="sr-icon sr-icon--apple">
                🍎
              </div>
              <div class="sr-copy-block">
                <div class="sr-label">
                  {{ email }}
                </div>
                <div class="sr-region">
                  {{ regionText(email) }}
                </div>
              </div>
            </div>
            <div class="sr-right">
              <button
                type="button"
                class="sr-btn sr-btn--default"
                :disabled="defaultEmail === email"
                @click.stop="onSetDefault(email)"
              >
                {{ defaultButtonText(email) }}
              </button>
              <button
                type="button"
                class="sr-btn sr-btn--delete"
                :aria-label="`删除 ${email}`"
                :disabled="Boolean(deletingEmail)"
                @click.stop="onDeleteAccount(email)"
              >
                {{ deletingEmail === email ? '删除中…' : '✕' }}
              </button>
            </div>
          </div>

          <button
            v-if="!showAddForm"
            class="settings-row settings-row--interactive"
            @click="showAddForm = true"
          >
            <div class="sr-left">
              <div class="sr-icon sr-icon--add">
                +
              </div>
              <div class="sr-label sr-label--brand">
                添加账号
              </div>
            </div>
            <div class="sr-right">
              <span class="sr-arrow">›</span>
            </div>
          </button>

          <div
            v-else
            class="add-account-form"
          >
            <MobileInput
              ref="emailInput"
              v-model="addForm.email"
              autocomplete="username"
              @keyup.enter="onAddAccount()"
              type="email"
              label="Apple ID"
              placeholder="example@icloud.com"
              :disabled="addForm.verifying || codeStep"
            />
            <MobileInput
              ref="passwordInput"
              v-model="addForm.password"
              autocomplete="current-password"
              @keyup.enter="onAddAccount()"
              type="password"
              label="Apple ID 密码"
              placeholder="请输入 Apple ID 密码"
              :disabled="addForm.verifying || codeStep"
            >
              <template #label-info>
                <InfoHint
                  label="两步登录说明"
                  :lines="[
                    '请使用 Apple ID 账号密码，App 专用密码无法登录 App Store',
                    '需要二次验证时，Apple 会把验证码推送到该账号的受信任设备，界面会切到第 2 步',
                    '密码只保存在当前浏览器本地，验证码不会保存',
                  ]"
                />
              </template>
            </MobileInput>

            <InfoHint
              v-if="codeStep && loginState.challengeDiagnostic"
              label="验证码请求详情"
              :lines="[loginState.challengeDiagnostic]"
            />

            <!-- 第 2 步：只输入验证码，不要求重新输入密码 -->
            <AppleCodeStep
              v-if="codeStep"
              :email="loginState.email"
              :error="addForm.error"
              :busy="addForm.verifying"
              :remaining="codeAttemptsLeft"
              @submit="onCodeSubmit"
              @cancel="onCancelCode"
            />

            <div
              v-else
              class="add-account-form__actions"
            >
              <MobileButton
                type="primary"
                size="small"
                :loading="addForm.verifying"
                @click="onAddAccount()"
              >
                {{ addForm.verifying ? '登录中…' : '下一步' }}
              </MobileButton>
              <MobileButton
                v-if="!retry"
                type="default"
                size="small"
                @click="onCancelAdd"
              >
                取消
              </MobileButton>
            </div>

            <AppleLoginRetry
              :retry="retry"
              @cancel="onCancelAdd"
            />
            <RetryNote
              v-if="addForm.error && !codeStep"
              :message="addForm.error"
              :tone="addForm.retryable ? 'warning' : 'error'"
              :retryable="addForm.retryable"
              :retrying="addForm.verifying"
              @retry="onAddAccount()"
            />
          </div>
          <p v-if="addForm.success" class="add-account-form__success" role="status">
            {{ addForm.success }}
          </p>
          <RetryNote
            v-if="lastLoginDiagnostic && !addForm.error"
            :message="`上次登录：${lastLoginDiagnostic}`"
            tone="warning"
          />
        </div>

        <p class="section-label">
          WebDAV 账号备份
        </p>
        <div class="settings-card">
          <AccountBackup
            :ready="encryptionReady"
            @restored="refreshRestoredAccounts"
          />
        </div>

        <p class="section-label">
          KV 账号备份
        </p>
        <div class="settings-card">
          <AccountBackup
            kv
            :ready="encryptionReady"
            @restored="refreshRestoredAccounts"
          />
        </div>

        <p class="section-label">
          外观
        </p>
        <div class="settings-card">
          <button
            class="settings-row settings-row--interactive"
            @click="emit('navigate-to-appearance')"
          >
            <div class="sr-left">
              <div class="sr-icon sr-icon--appearance">
                🌙
              </div>
              <div class="sr-label">
                外观配置
              </div>
            </div>
            <div class="sr-right">
              <span>{{ darkModeLabel }}</span>
              <span class="sr-arrow">›</span>
            </div>
          </button>
        </div>

        <p class="section-label">
          安全
        </p>
        <div class="settings-card">
          <button
            class="settings-row settings-row--interactive"
            :disabled="loggingOut"
            @click="emit('logout')"
          >
            <div class="sr-left">
              <div class="sr-icon sr-icon--danger">
                🚪
              </div>
              <div class="sr-label sr-label--danger">
                {{ loggingOut ? '退出中…' : '退出登录' }}
              </div>
            </div>
            <div class="sr-right">
              <span class="sr-arrow">›</span>
            </div>
          </button>
        </div>

        <p class="section-label section-label--about">
          关于
        </p>
        <div class="settings-card settings-card--about">
          <div class="settings-row">
            <div class="sr-left">
              <div class="sr-icon sr-icon--neutral">
                ℹ️
              </div>
              <div class="sr-label">
                版本号
              </div>
            </div>
            <div class="sr-right">
              <span>{{ appVersion }}</span>
            </div>
          </div>
          <div class="settings-row">
            <div class="sr-left">
              <div class="sr-icon sr-icon--neutral">
                🧬
              </div>
              <div class="sr-label">
                上游基线
              </div>
            </div>
            <div class="sr-right">
              <span>基于上游 v{{ upstreamVersion }}</span>
            </div>
          </div>
          <div class="settings-row">
            <div class="sr-left">
              <div class="sr-icon sr-icon--neutral">
                ☁️
              </div>
              <div class="sr-label">
                部署形态
              </div>
            </div>
            <div class="sr-right sr-right--wrap">
              <span>Cloudflare Worker + R2</span>
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup>
import AppleLoginRetry from './AppleLoginRetry.vue'
import AppleCodeStep from './AppleCodeStep.vue'
import { useAppleLoginRetry } from '../composables/useAppleLoginRetry.js'
/* global __APP_VERSION__, __APP_UPSTREAM_VERSION__ */
import { computed, onBeforeUnmount, onDeactivated, onMounted, reactive, ref, watch } from 'vue'
import { useAppStore } from '@/stores/app'
import { useAppleAccountManager } from '../composables/useAppleAccountManager.js'
import AccountBackup from './AccountBackup.vue'
import MobileInput from './MobileInput.vue'
import MobileButton from './MobileButton.vue'
import InfoHint from './InfoHint.vue'
import RetryNote from './RetryNote.vue'
import StatusDot from './StatusDot.vue'
import { useConnectivity } from '../composables/useConnectivity.js'
import { OFFLINE_ERROR } from '../utils/connectivity.js'
import { clearDraft, hydrate, pick, writeDraft } from '../utils/formDraft.js'
import {
  deleteAppleAccount,
  saveAppleAccount,
  loadAppleAccount,
  isUnlocked,
} from '../utils/credentials.js'
import { readSettingsLoginDiagnostic, writeSettingsLoginDiagnostic } from '../utils/settingsLoginDiagnostic.js'
import { runWithDeadline } from '../utils/requestReliability.js'
import { Store } from '../utils/appleApi.js'
import {
  LOGIN_STEPS,
  MAX_CODE_ATTEMPTS,
  cancelLogin as cancelLoginState,
  initialLoginState,
  restartLogin,
  submitLogin,
} from '../utils/appleLoginFlow.js'
import { Confirm } from './MobileConfirm.vue'
import { Toast } from './MobileToast.vue'
import { identifyStoreRegion, formatRegionLabel } from '../utils/regionIdentity.js'
import { forgetDefaultAccount } from '../utils/accountSelection.js'
import { useDark } from '../composables/useDark'

const props = defineProps({ loggingOut: Boolean, accountSelection: { type: Object, required: true } })
const emit = defineEmits(['logout', 'navigate-to-appearance'])
const appStore = useAppStore()
const { darkModeLabel } = useDark()
const { retry, start: startLogin, cancel: abortLogin } = useAppleLoginRetry()
const accountManager = useAppleAccountManager()
const accountReadError = ref('')
const appVersion = typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : 'dev'
const upstreamVersion = typeof __APP_UPSTREAM_VERSION__ !== 'undefined' ? __APP_UPSTREAM_VERSION__ : 'dev'

const encryptionReady = ref(false)
const encryptionError = ref('')
const appleEmails = accountManager.accounts
const ADD_DRAFT = 'settings-add-account'
// 只记住邮箱：Apple 密码与二次验证码不进任何持久存储，只存在于本页内存里。
const savedDraft = hydrate({ email: '' }, ADD_DRAFT)
// 刷新或离线重进设置页时，把已填的邮箱还原并展开表单
const showAddForm = ref(Boolean(savedDraft.email))
const { online } = useConnectivity()
const offline = computed(() => !online.value)
const accountRegions = ref({})
const { defaultEmail, defaultFeedback, setDefault: onSetDefault } = props.accountSelection
const deletingEmail = ref('')
const emailInput = ref(null)
const passwordInput = ref(null)
const activeLogin = ref(null)
const addForm = reactive({
  email: savedDraft.email,
  password: '',
  get verifying() { return activeLogin.value !== null },
  error: '',
  retryable: false,
  success: ''
})
// 两步登录的状态机：第一步账号密码，第二步只填验证码。密码与验证码只在这两个
// 对象里，不写草稿、不进 localStorage。
const loginState = ref(initialLoginState())
const lastLoginDiagnostic = ref(readSettingsLoginDiagnostic())

function rememberLoginDiagnostic(diagnostic) {
  lastLoginDiagnostic.value = diagnostic
  writeSettingsLoginDiagnostic(diagnostic)
}
const codeStep = computed(() => loginState.value.step === LOGIN_STEPS.code && loginState.value.challengeActive)
const codeAttemptsLeft = computed(() => Math.max(0, MAX_CODE_ATTEMPTS - loginState.value.codeAttempts))

watch(() => addForm.email, () => {
  writeDraft(ADD_DRAFT, pick(addForm, ['email']))
})

function regionText(email) {
  return formatRegionLabel(accountRegions.value[email])
}

function defaultButtonText(email) {
  const feedback = defaultFeedback.value
  if (feedback.email === email && feedback.phase === 'error') return '设置失败'
  if (feedback.email === email && feedback.phase === 'success') return '已设为默认'
  if (defaultEmail.value === email) return '已是默认'
  return '设为默认'
}

watch(appleEmails, async (emails, _, onCleanup) => {
  let stale = false
  onCleanup(() => { stale = true })
  const results = await Promise.all(emails.map(async email => {
    try {
      return [email, (await loadAppleAccount(email))?.region || '']
    } catch {
      return [email, '无法解密']
    }
  }))
  if (stale) return
  accountRegions.value = Object.fromEntries(results)
  accountReadError.value = results.some(([, region]) => region === '无法解密')
    ? '部分本地账号无法读取或解密，原始记录已保留' : ''
}, { immediate: true })

async function refreshRestoredAccounts() {
  // Always start a list read after the import commits, even if a focus
  // refresh had already started before the first restored write.
  await accountManager.refreshAccounts().catch(() => {})
}

async function refreshState() {
  encryptionError.value = ''
  try {
    await accountManager.refreshState()
    encryptionReady.value = isUnlocked()
  } catch {
    encryptionError.value = accountManager.readError.value || '无法初始化本地凭据加密'
  }
}

async function onDeleteAccount(email) {
  if (deletingEmail.value) return
  deletingEmail.value = email
  try {
    if (!await Confirm.show({ title: '删除账号', message: `删除 ${email}？`, type: 'danger' })) return
    if (!await Confirm.show({
      title: '再次确认删除本地账号',
      message: '删除后需要重新添加或从备份恢复',
    })) return
    await deleteAppleAccount(email)
    Toast.success('Apple 账号已删除')
    try {
      forgetDefaultAccount(email, localStorage)
    } catch {
      // The default is only a preference. The account deletion has committed.
    }
    await accountManager.refreshAccounts().catch(() => {})
  } catch {
    Toast.error('无法删除本地账号，请重试')
  } finally {
    deletingEmail.value = ''
  }
}

function resetAddForm() {
  loginStore = undefined
  showAddForm.value = false
  addForm.email = ''
  addForm.password = ''
  addForm.error = ''
  addForm.retryable = false
  addForm.success = ''
  loginState.value = initialLoginState()
  clearDraft(ADD_DRAFT)
}

/** 取消第二步：丢掉半成品登录，不保存任何账号或 token，回到第一步 */
function onCancelAdd() {
  if (addForm.verifying || codeStep.value) onCancelCode()
  else resetAddForm()
}

let loginStore

function onCancelCode() {
  const phase = codeStep.value ? '验证码步骤' : '密码步骤'
  const diagnostic = `Apple ${phase}已取消（HTTP —，Apple —，cancelled）`
  rememberLoginDiagnostic(diagnostic)
  activeLogin.value = null
  abortLogin()
  loginStore = undefined
  addForm.password = ''
  loginState.value = cancelLoginState(loginState.value)
  addForm.error = diagnostic
  addForm.retryable = false
  addForm.success = ''
}

function onCodeSubmit(code) {
  onAddAccount(code)
}

async function onAddAccount(code = '') {
  if (activeLogin.value) return
  const attempt = Symbol()
  activeLogin.value = attempt
  let login
  const phase = codeStep.value ? '验证码步骤' : '密码步骤'

  try {
    addForm.error = ''
    addForm.retryable = false
    addForm.success = ''
    const state = loginState.value
    if (!codeStep.value) {
      // Autofill and direct DOM fills can update the controls without firing input.
      addForm.email = emailInput.value?.readValue() ?? addForm.email
      const password = passwordInput.value?.readValue() ?? addForm.password
      if (!addForm.email.trim() || !password.trim()) {
        addForm.error = 'Apple 密码步骤：请输入 Apple ID 和密码（HTTP —，Apple —，validation）'
        rememberLoginDiagnostic(addForm.error)
        return
      }
      addForm.password = password
    }
    if (offline.value) {
      addForm.error = `Apple ${phase}：${OFFLINE_ERROR}（HTTP —，Apple —，network）`
      rememberLoginDiagnostic(addForm.error)
      addForm.retryable = true
      return
    }

    login = startLogin()
    if (!codeStep.value) loginStore = new Store()
    const next = await submitLogin({ ...state, email: codeStep.value ? state.email : addForm.email.trim() }, {
      store: loginStore,
      password: addForm.password,
      code,
      signal: login.signal,
      onRetry: login.onRetry,
    })
    login.signal.throwIfAborted()
    loginState.value = next

    if (next.step !== LOGIN_STEPS.done) {
      // 需要验证码是正常的一步，不是登录失败：界面切到第 2 步。
      addForm.error = next.error
      if (next.diagnostic) rememberLoginDiagnostic(next.diagnostic)
      addForm.retryable = Boolean(next.retryable)
      if (next.step === LOGIN_STEPS.failed && !next.retryable) addForm.password = ''
      return
    }

    const result = next.auth
    const identified = identifyStoreRegion({
      accountInfo: result.accountInfo,
      headerRegion: result.region,
    })
    try {
      await runWithDeadline(signal => saveAppleAccount({
        email: next.email,
        password: addForm.password,
        dsPersonId: result.dsPersonId,
        passwordToken: result.passwordToken,
        region: identified.region || result.region || '',
      }, { signal }), 10_000, login.signal)
    } catch (error) {
      login.signal.throwIfAborted()
      // Apple accepted the login but the browser refused to store it; saying
      // "added" here would promise an account that will not be there later.
      loginState.value = restartLogin(next)
      addForm.error = error?.code === 'timeout'
        ? 'Apple 本地保存步骤失败：账号验证成功，但本地保存超时（HTTP —，Apple —，timeout）'
        : 'Apple 本地保存步骤失败：账号验证成功，但无法确认本地保存，请重试（HTTP —，Apple —，storage）'
      rememberLoginDiagnostic(addForm.error)
      addForm.retryable = false
      return
    }

    resetAddForm()
    rememberLoginDiagnostic('')
    addForm.success = '账号已添加'
    Toast.success('Apple 账号已添加')
    void runWithDeadline(() => accountManager.refreshAccounts(), 10_000).catch(error => {
      accountReadError.value = error?.code === 'timeout'
        ? '账号已添加，但本地列表刷新超时（timeout），请重新打开设置'
        : '账号已添加，但无法刷新本地账号列表（storage），请重新打开设置'
    })
  } catch {
    if (login?.signal.aborted) return
    addForm.error = `Apple ${phase}失败：无法完成登录（HTTP —，Apple —，unknown）`
    rememberLoginDiagnostic(addForm.error)
    addForm.retryable = false
    loginState.value = restartLogin(loginState.value)
  } finally {
    if (activeLogin.value === attempt) activeLogin.value = null
  }
}

function cancelActiveLogin() {
  if (addForm.verifying || codeStep.value) onCancelCode()
}

onDeactivated(cancelActiveLogin)
onBeforeUnmount(cancelActiveLogin)

onMounted(async () => {
  await refreshState()
})
</script>

<style scoped>
.page-title {
  margin: 0;
  color: var(--color-text);
  font-size: clamp(24px, 3vw, 36px);
  font-weight: 700;
  line-height: 1.3;
}

.settings-page {
  flex: 1;
  min-height: 0;
  overflow: hidden;
  display: flex;
  flex-direction: column;
  font-size: var(--font-size-md);
}

.settings-page__fixed {
  flex-shrink: 0;
  padding: clamp(14px, 3vh, 32px) var(--workspace-gutter);
  background: var(--color-bg);
}

.settings-page__scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
}

.settings-page__scroll-inner {
  padding: 0 var(--workspace-gutter) 24px;
}

.section-label {
  margin: 0 0 6px;
  color: var(--color-text-muted);
  font-size: var(--font-size-caption);
  font-weight: 500;
  letter-spacing: 0.5px;
  text-transform: uppercase;
}

.section-label:not(:first-child) {
  margin-top: var(--space-5);
}

.settings-card {
  overflow: hidden;
  margin-bottom: 20px;
  border: 1px solid var(--color-border);
  border-radius: var(--radius-xl);
  background: var(--color-surface);
}

.settings-card--about {
  margin-bottom: 40px;
}

.dark .settings-card {
  background: var(--color-surface);
  border-color: var(--color-surface-muted);
}

.settings-row {
  width: 100%;
  min-height: var(--size-control-lg);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
  padding: 12px 16px;
  border: 0;
  border-bottom: 1px solid var(--color-border);
  background: transparent;
  color: var(--color-text);
  text-align: left;
  text-decoration: none;
}

.settings-row:last-child {
  border-bottom: 0;
}

.settings-row--interactive {
  cursor: pointer;
}

.settings-row--interactive:active {
  background: var(--color-surface-hover);
}

.settings-row--copy {
  align-items: flex-start;
  padding-top: var(--space-3);
  padding-bottom: var(--space-3);
}

.sr-left,
.sr-right {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  min-width: 0;
}

.sr-left {
  flex: 1;
}

.sr-left--copy {
  align-items: flex-start;
}

.sr-right {
  flex-shrink: 0;
  justify-content: flex-end;
  color: var(--color-text-muted);
  font-size: var(--font-size-label);
}

.sr-right--wrap {
  max-width: 170px;
  text-align: right;
  white-space: normal;
}

.sr-icon {
  width: 32px;
  height: 32px;
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--radius-base);
  background: var(--color-bg-tag);
  color: var(--color-text-muted);
  font-size: 15px;
  font-weight: 700;
}

.sr-icon--success {
  background: var(--color-primary-soft);
  color: var(--color-primary);
}

.sr-icon--add,
.sr-icon--appearance {
  background: var(--color-surface-muted);
}

.sr-icon--danger {
  background: var(--color-danger-soft);
  color: var(--color-danger);
}

.sr-icon--apple,
.sr-icon--neutral {
  background: var(--color-bg-tag);
}

.sr-copy-block {
  min-width: 0;
}

.sr-label {
  overflow: hidden;
  color: var(--color-text);
  font-size: var(--font-size-section);
  font-weight: 500;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sr-region {
  color: var(--color-text-muted);
  font-size: var(--font-size-caption);
}

.sr-label--brand {
  color: var(--color-primary);
  font-weight: 600;
}

.sr-label--danger {
  color: var(--color-danger);
}

.sr-status {
  display: flex;
  align-items: center;
  gap: var(--space-1);
  margin: var(--space-2) 0 0;
  font-size: var(--font-size-caption);
  font-weight: 600;
}

.sr-status--success {
  color: var(--color-success);
}

.sr-status--warning {
  color: var(--color-warning);
}

.sr-arrow {
  color: var(--color-text-tertiary);
  font-size: 22px;
  line-height: 1;
}

.sr-btn {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  /* 视觉 36px，::before 把命中区域撑到 44px */
  width: 36px;
  height: 36px;
  margin: -4px -4px -4px 0;
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  background: var(--color-surface);
  color: var(--color-text-muted);
  font-size: 12px;
  -webkit-tap-highlight-color: transparent;
}

.sr-btn::before {
  content: '';
  position: absolute;
  inset: -4px;
}

.sr-btn--delete {
  color: var(--color-danger);
}

.sr-btn--default {
  width: auto;
  padding: 0 8px;
  color: var(--color-text);
  font-size: var(--font-size-caption);
}

.sr-btn--default:disabled {
  color: var(--color-text-muted);
}

.add-account-form {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  padding: var(--space-4);
  border-top: 1px solid var(--color-border-light);
  background: var(--color-surface);
}

.add-account-form__actions {
  display: flex;
  align-items: center;
  gap: var(--space-2);
}

.add-account-form__success {
  margin: 0;
  color: var(--color-success);
  font-size: var(--font-size-caption);
  font-weight: 600;
}

.dark .settings-page__fixed {
  background: var(--color-bg);
}

.dark .settings-row {
  border-bottom-color: var(--color-surface-muted);
}

.dark .settings-row--interactive:active {
  background: var(--color-surface-muted);
}

.dark .sr-icon--add,
.dark .sr-icon--appearance,
.dark .sr-icon--apple,
.dark .sr-icon--neutral {
  background: var(--color-surface-muted);
}

.dark .sr-icon--danger {
  background: rgba(239, 68, 68, 0.15);
}
</style>
