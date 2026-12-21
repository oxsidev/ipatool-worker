<template>
  <div class="home-page page-shell">
    <div class="home-page__fixed px-5">
      <h1 class="home-page__title">
        首页
      </h1>
      <div class="home-page__search-wrap">
        <MobileInput
          v-model="searchQuery"
          placeholder="搜索应用名称或输入 App ID..."
          :loading="searching"
          :disabled="accountManager.accounts.value.length === 0"
          clearable
          size="large"
          class="search-input search-input--fused-top"
          @input="handleSearch"
          @keyup.enter="handleSearch"
        >
          <template #prefix>
            <Search class="search-input__icon" />
          </template>
        </MobileInput>
        <AccountSelector
          v-model="selectedAccount"
          class="account-picker-fused"
          :accounts="accountManager.accounts.value"
          :account-regions="accountRegionsMap"
          :default-email="defaultEmail"
          :default-feedback="defaultFeedback"
          @add-account="$emit('navigate-settings')"
          @select="onAccountSelect"
          @set-default="onSetDefault"
        />
        <p
          v-if="accountManager.accounts.value.length"
          class="region-scope"
          role="status"
        >
          {{ regionScopeText }}
        </p>
      </div>
    </div>

    <div class="home-page__results">
      <div class="home-page__results-inner px-5">
        <RetryNote
          v-if="searchError"
          :message="searchError"
          retryable
          :retrying="searching"
          @retry="retrySearch"
        />
        <details class="ipa-favorites">
          <summary>收藏（{{ favorites.length }}）</summary>
          <p v-if="!favorites.length">还没有收藏</p>
          <ul v-else>
            <li v-for="item in favorites" :key="JSON.stringify([item.trackId, item.versionId])">
              <MobileButton :disabled="checkingFavorite || downloading" @click="openFavorite(item)">
                {{ item.trackName }}{{ item.versionId ? ` · 版本 ID ${item.versionId}` : '' }}
              </MobileButton>
              <MobileButton @click="saveFavorite(item, item.versionId)">取消收藏</MobileButton>
            </li>
          </ul>
        </details>
        <p v-if="favoriteFeedback" role="status">{{ favoriteFeedback }}</p>
        <!-- 搜索结果计数 -->
        <p
          v-if="searchResults.length > 0 && !searching"
          class="search-results-count"
        >
          找到 {{ searchResults.length }} 个结果
        </p>

        <!-- 搜索结果卡片列表 -->
        <div
          v-if="searchResults.length > 0"
          class="search-results-list"
        >
          <div
            v-for="app in searchResults"
            :key="app.trackId"
            class="result-item"
            @click="selectApp(app)"
          >
            <img
              :src="app.artworkUrl100 || app.artworkUrl60"
              class="result-item__icon"
            >
            <div class="result-item__info">
              <h3 class="result-item__name">{{ app.trackName }}</h3>
              <p class="result-item__dev">{{ app.artistName }}</p>
              <div class="result-item__meta">
                <span class="result-item__tag">{{ getCategory(app) }}</span>
                <span class="result-item__tag">{{ regionLabel(app.storeRegion) }}</span>
                <span class="result-item__tag">v{{ app.version }}</span>
                <span class="result-item__tag">{{ getSizeLabel(app) }}</span>
                <span class="result-item__tag result-item__tag--price">{{ getPriceLabel(app) }}</span>
              </div>
            </div>
          </div>
        </div>

        <!-- 搜索中状态 -->
        <div
          v-if="searching && searchResults.length === 0"
          class="empty-state-home"
        >
          <div class="empty-state-home__icon">
            🔍
          </div>
          <p class="empty-state-home__title">
            搜索中…
          </p>
        </div>

        <!-- 空状态 -->
        <div
          v-if="searchResults.length === 0 && !selectedApp && !searching && !searchQuery.trim()"
          class="empty-state-home"
        >
          <div class="empty-state-home__icon">
            📋
          </div>
          <p class="empty-state-home__title">
            搜索应用或输入 App ID
          </p>
          <p class="empty-state-home__desc">
            选中应用后可下载、签名并生成安装链接
          </p>
        </div>

        <DownloadHistoryPanel
          :items="historyItems"
          :phase="historyPhase"
          @clear="clearHistory"
        />
      </div>
    </div>

    <!-- Version Sheet — 与自托管版一致，selectedApp 非 null 即打开 -->
    <Transition name="sheet-fade">
      <div
        v-if="selectedApp"
        class="download-sheet-overlay"
        @click.self="clearSelectedApp"
      >
        <Transition name="sheet-slide">
          <div
            v-if="selectedApp"
            class="download-sheet"
          >
            <div
              class="download-sheet__handle"
              @click="clearSelectedApp"
            />
            <div class="download-sheet__header">
              <img
                v-if="selectedApp.artworkUrl100 || selectedApp.artworkUrl60"
                :src="selectedApp.artworkUrl100 || selectedApp.artworkUrl60"
                :alt="selectedApp.trackName"
                class="download-sheet__icon"
              >
              <div class="download-sheet__app">
                <h2>{{ selectedApp.trackName }}</h2>
                <p>{{ selectedApp.artistName }}</p>
              </div>
              <button
                class="download-sheet__close"
                @click="clearSelectedApp"
              >
                ×
              </button>
            </div>

            <div class="download-sheet__body">
              <!-- 版本选择 — 与自托管版一致 -->
              <VersionSelectList
                :app="selectedApp"
                :preset-version-id="favoriteVersionId"
                @version-change="onVersionChange"
              />

              <div class="favorite-actions">
                <MobileButton @click="saveFavorite(selectedApp)">
                  {{ hasFavorite(selectedApp) ? '取消收藏应用' : '收藏应用' }}
                </MobileButton>
                <MobileButton
                  v-if="selectedVersionId"
                  @click="saveFavorite(selectedApp, selectedVersionId)"
                >
                  {{ hasFavorite(selectedApp, selectedVersionId) ? '取消收藏版本' : '收藏此版本' }}
                </MobileButton>
              </div>
              <p v-if="favoriteFeedback" role="status">{{ favoriteFeedback }}</p>

              <p
                v-if="!selectedAccount && accountManager.accounts.value.length === 0"
                class="sheet-hint"
              >
                请先在设置中添加 Apple 账号
              </p>

              <PurchaseStatusCard
                :status="purchaseView"
                :phase="purchasePhase"
                :records="purchaseRecords"
                :disabled="!selectedAccount || downloading"
                @check="checkPurchase"
                @open-store="openAppStore"
              />

              <!-- 进度面板 -->
              <div
                v-if="showProgress"
                class="status-panel"
              >
                <div class="progress-head">
                  <span class="progress-head__stage">{{ progressStage }}</span>
                  <span class="progress-head__percent">{{ Math.round(progressPercent) }}%</span>
                </div>
                <ProgressBar :value="progressPercent" />
                <AppleLoginRetry
                  :retry="retry"
                  @cancel="cancelLogin"
                />
                <!-- 下载中途需要验证码：在同一张下载面板里完成第二步，然后继续原下载 -->
                <template v-if="authStep === 'credentials'">
                  <MobileInput
                    v-model="authPassword"
                    type="password"
                    label="第 1 步 · Apple ID 密码"
                    autocomplete="off"
                    @keyup.enter="submitAuthPassword"
                  />
                  <MobileButton
                    :disabled="!authPassword"
                    @click="submitAuthPassword"
                  >
                    继续登录
                  </MobileButton>
                  <MobileButton
                    type="default"
                    @click="onCancelCode"
                  >
                    取消
                  </MobileButton>
                </template>
                <AppleCodeStep
                  v-else-if="authStep === 'code'"
                  :email="selectedAccount"
                  :error="authError"
                  :busy="authBusy"
                  :remaining="authAttemptsLeft"
                  @submit="onCodeSubmit"
                  @cancel="onCancelCode"
                />
                <pre
                  v-if="logs"
                  class="progress-log"
                >{{ logs }}</pre>
              </div>

              <!-- 下载结果面板 -->
              <div
                v-if="downloadResult"
                class="status-panel status-panel--success"
              >
                <div class="status-panel__title">
                  ✅ 下载完成
                </div>
                <div class="result-title">
                  {{ downloadResult.title }} v{{ downloadResult.version }}
                </div>
                <div class="result-meta">
                  Bundle ID: <code>{{ downloadResult.bundleId }}</code>
                </div>
                <div class="status-panel__hint">
                  Asset ID: {{ downloadResult.assetId.slice(0, 8) }}…
                </div>
                <p
                  v-if="credentialWarning"
                  class="status-panel__warn"
                  role="status"
                >
                  {{ credentialWarning }}
                </p>
              </div>

              <!-- 错误面板：失败后原地重试，不是死胡同 -->
              <div
                v-if="downloadError"
                class="status-panel status-panel--danger"
              >
                <div class="status-panel__title">
                  下载失败<template v-if="downloadErrorStage">
                    · {{ downloadErrorStage }}
                  </template>
                </div>
                <div class="status-panel__text">
                  {{ downloadError }}
                </div>
                <p class="status-panel__hint">
                  已停止，未生成残缺链接
                </p>
                <MobileButton
                  type="primary"
                  size="medium"
                  block
                  :disabled="offline"
                  @click="retryDownload"
                >
                  {{ offline ? '当前离线，网络恢复后重试' : '重试下载' }}
                </MobileButton>
              </div>
            </div>

            <!-- Sheet Actions — 下载 + 安装并排，与自托管版一致 -->
            <div class="download-sheet__actions">
              <!-- 下载完成后：只显示安装按钮 -->
              <template v-if="downloadResult && downloadResult.installUrl">
                <a
                  class="install-link install-link--action"
                  :href="downloadResult.itmsServicesUrl || downloadResult.installUrl"
                >
                  📲 安装应用
                </a>
              </template>
              <!-- 下载中：禁用状态按钮 -->
              <template v-else-if="downloading">
                <MobileButton
                  type="primary"
                  size="large"
                  block
                  disabled
                  loading
                >
                  下载中…
                </MobileButton>
              </template>
              <!-- 正常：只显示下载按钮（安装按钮在下载完成后才出现） -->
              <template v-else>
                <MobileButton
                  type="primary"
                  size="large"
                  block
                  :disabled="!canDownload || offline"
                  @click="startDownload"
                >
                  {{ offline ? '当前离线，恢复后可下载' : '下载' }}
                </MobileButton>
              </template>
            </div>
          </div>
        </Transition>
      </div>
    </Transition>
  </div>
</template>

<script setup>
import AppleLoginRetry from './AppleLoginRetry.vue'
import AppleCodeStep from './AppleCodeStep.vue'
import { useAppleLoginRetry } from '../composables/useAppleLoginRetry.js'
import { ref, computed, reactive, onMounted, onScopeDispose, watch } from 'vue'
import AccountSelector from './AccountSelector.vue'
import DownloadHistoryPanel from './DownloadHistoryPanel.vue'
import PurchaseStatusCard from './PurchaseStatusCard.vue'
import VersionSelectList from './VersionSelectList.vue'
import MobileInput from './MobileInput.vue'
import MobileButton from './MobileButton.vue'
import ProgressBar from './ProgressBar.vue'
import { useAppleAccountManager } from '../composables/useAppleAccountManager.js'
import { runPipeline } from '../utils/ipaPipeline.js'
import { MAX_CODE_ATTEMPTS, isCompleteCode } from '../utils/appleLoginFlow.js'
import { Store, lookupApp, searchApps } from '../utils/appleApi.js'
import { Search } from './icons.js'
import RetryNote from './RetryNote.vue'
import { useConnectivity } from '../composables/useConnectivity.js'
import { OFFLINE_ERROR } from '../utils/connectivity.js'
import { hydrate, writeDraft } from '../utils/formDraft.js'
import { appendLog, STAGE_LABELS } from '../utils/pipelineStages.js'
import {
  bindAccountRegion,
  readDefaultAccount,
  resolveSelectedAccount,
  writeDefaultAccount,
} from '../utils/accountSelection.js'
import { describeLoginFailure, loginFailureText } from '../utils/loginFailureDetail.js'
import { catalogRequests, formatRegionLabel } from '../utils/regionIdentity.js'
import {
  classifyPurchaseStatus,
  listPurchaseRecords,
  purchaseAttemptPlan,
  rememberPurchaseRecord,
} from '../utils/purchaseStatus.js'
import {
  appendDownloadHistory,
  clearDownloadHistory,
  listDownloadHistory,
} from '../utils/downloadHistory.js'
import { readFavorites, sameFavorite, toggleFavorite } from '../utils/ipaFavorites.js'
import { appleAvailability, availabilityHint, catalogAvailability } from '../utils/appAvailability.js'

defineEmits(['navigate-settings'])

const { retry, start: startLogin, cancel: cancelLogin } = useAppleLoginRetry()
const accountManager = useAppleAccountManager()
const selectedAccount = ref('')
const defaultEmail = ref(readDefaultAccount(localStorage))
const defaultFeedback = ref({ email: '', phase: 'idle', text: '' })
const currentRegion = ref('')
const selectedApp = ref(null)
const selectedVersionId = ref('')
const downloading = ref(false)
const showProgress = ref(false)
const progressPercent = ref(0)
const progressStage = ref('')
const logs = ref('')
/** Non-fatal notice shown next to the result (e.g. a token that failed to save). */
const credentialWarning = ref('')
const downloadResult = ref(null)
const downloadError = ref('')
// Stage that failed, so the panel can say which step died instead of a bare
// "下载失败". '' when the error has no stage information.
const downloadErrorStage = ref('')
const purchaseRequired = ref(false)
const purchaseView = ref(null)
const purchasePhase = ref('idle')
const purchaseRecords = ref([])
const historyItems = ref([])
const historyPhase = ref('idle')

// 搜索状态（输入保留在会话草稿里，刷新或回到前台后可继续）
const SEARCH_DRAFT = 'download-search'
const searchQuery = ref(hydrate({ query: '' }, SEARCH_DRAFT).query)
const searching = ref(false)
const searchError = ref('')
const searchResults = ref([])
const lastTerm = ref('')
// 搜索请求序号：迟到的旧响应不许覆盖新结果
let searchToken = 0
const { online } = useConnectivity()
const offline = computed(() => !online.value)

const favorites = ref(readFavorites(window.localStorage))
const favoriteFeedback = ref('')
const checkingFavorite = ref(false)
const favoriteVersionId = ref('')

// 下载/购买中途需要验证码时，这里就是第二步：pipeline 暂停，等这一格填完再继续。
const authStep = ref('')
const authError = ref('')
const authPassword = ref('')
const authBusy = ref(false)
const authAttempts = ref(0)
const authAttemptsLeft = computed(() => Math.max(0, MAX_CODE_ATTEMPTS - authAttempts.value))
/** 正在等待验证码的 pipeline 调用；只有一处，重入即忽略 */
let authWaiter = null

function resetAuthStep() {
  authStep.value = ''
  authError.value = ''
  authAttempts.value = 0
  authPassword.value = ''
  authBusy.value = false
}

/**
 * pipeline 通过 onAuthRequired 停在这里。resolve 出去的验证码只用于这一次
 * 登录/购买重放，不进草稿、不进日志。
 */
function requestAuthCode({ step, attempts = 0, error = '' }) {
  if (authWaiter) return Promise.reject(new Error('已经在等待 Apple 验证'))
  authStep.value = step
  authError.value = error
  authAttempts.value = attempts
  authBusy.value = false
  return new Promise((resolve, reject) => {
    authWaiter = { resolve, reject }
  })
}

function settleAuthCode(value) {
  const waiter = authWaiter
  authWaiter = null
  authBusy.value = true
  if (waiter) waiter.resolve(value)
}

function submitAuthPassword() {
  if (!authPassword.value || !authWaiter) return
  settleAuthCode(authPassword.value)
  authPassword.value = ''
  authStep.value = ''
}

function onCodeSubmit(code) {
  if (!isCompleteCode(code)) {
    authError.value = '请输入受信任设备上收到的 6 位验证码'
    return
  }
  authError.value = ''
  settleAuthCode(code)
}

/** 取消第二步：结束这次下载，不保存半成品 token，也不在后台继续购买 */
function onCancelCode() {
  const waiter = authWaiter
  authWaiter = null
  authStep.value = ''
  authError.value = ''
  downloadError.value = '已取消验证码验证，本次下载已停止'
  downloadErrorStage.value = ''
  cancelLogin()
  if (waiter) {
    const error = new Error('已取消验证码验证')
    error.cancelled = true
    waiter.reject(error)
  }
}

onScopeDispose(() => {
  if (authWaiter) onCancelCode()
})

function hasFavorite(app, versionId = '') {
  return favorites.value.some(item => sameFavorite(item, { trackId: app.trackId, versionId }))
}

function saveFavorite(app, versionId = '') {
  const removing = hasFavorite(app, versionId)
  try {
    favorites.value = toggleFavorite(window.localStorage, favorites.value, app, versionId)
    favoriteFeedback.value = removing ? '已取消收藏' : '已收藏'
  } catch {
    favoriteFeedback.value = '无法保存收藏，请检查浏览器存储设置'
  }
}

async function openFavorite(item) {
  const region = currentRegion.value
  const account = selectedAccount.value
  if (!account || !accountManager.unlocked.value) {
    favoriteFeedback.value = '请先解锁并选择 Apple 账号'
    return
  }
  if (catalogRequests(region).length !== 1) {
    favoriteFeedback.value = '账号地区未识别，已停止查询'
    return
  }
  checkingFavorite.value = true
  favoriteFeedback.value = `正在查询 ${formatRegionLabel(region)} App Store…`
  try {
    const results = await lookupApp(item.trackId, region)
    if (account !== selectedAccount.value || region !== currentRegion.value) {
      favoriteFeedback.value = '账号地区已变化，请重新打开收藏'
      return
    }
    const match = results.filter(app => String(app.trackId) === item.trackId)
    if (catalogAvailability(match, true) === 'unavailable') {
      favoriteFeedback.value = availabilityHint(region)
      return
    }
    selectApp(match[0], item.versionId)
  } catch {
    favoriteFeedback.value = 'Apple 查询失败，请稍后重试'
  } finally {
    checkingFavorite.value = false
  }
}

// 构建 accountRegions 供 AccountSelector 显示
const accountRegionsMap = reactive({})
async function loadAllAccountRegions() {
  for (const email of accountManager.accounts.value) {
    try {
      const creds = await accountManager.getAccountCredentials(email)
      accountRegionsMap[email] = creds?.region || ''
    } catch {
      accountRegionsMap[email] = ''
    }
  }
  if (selectedAccount.value) applyRegion(selectedAccount.value, { research: false })
}

const canDownload = computed(() => {
  return selectedAccount.value && selectedApp.value && accountManager.unlocked.value && !downloading.value
})

const regionScopeText = computed(() => {
  if (!selectedAccount.value) return '请选择账号后再查询'
  if (!currentRegion.value) return '区域范围未识别，已停止查询'
  return `区域范围 ${formatRegionLabel(currentRegion.value)}，只查询该区`
})

function regionLabel(region) {
  return formatRegionLabel(region)
}

function refreshPurchaseRecords() {
  const appId = String(selectedApp.value?.trackId || '')
  purchaseRecords.value = listPurchaseRecords(localStorage).filter((record) => !appId || record.appId === appId)
}

function refreshHistory() {
  historyItems.value = listDownloadHistory(localStorage)
}

function resetPurchaseView() {
  purchaseRequired.value = false
  purchaseView.value = null
  purchasePhase.value = 'idle'
}

function applyRegion(email, { research }) {
  currentRegion.value = bindAccountRegion(email, accountRegionsMap).region
  if (research && searchQuery.value.trim()) handleSearch()
}

function onSetDefault(email) {
  defaultFeedback.value = { email, phase: 'saving', text: '处理中' }
  try {
    defaultEmail.value = writeDefaultAccount(email, accountManager.accounts.value, localStorage)
    defaultFeedback.value = { email, phase: 'success', text: '已设为默认' }
  } catch {
    defaultFeedback.value = { email, phase: 'error', text: '设置失败' }
  }
}

onMounted(async () => {
  await accountManager.refreshState()
  await loadAllAccountRegions()
  refreshHistory()
  refreshPurchaseRecords()
})

async function onAccountSelect(email) {
  selectedAccount.value = email
  resetPurchaseView()
  applyRegion(email, { research: true })
}

watch(() => accountManager.accounts.value, (accounts) => {
  if (!accounts.length) {
    selectedAccount.value = ''
    applyRegion('', { research: false })
    return
  }
  const next = resolveSelectedAccount({
    accounts,
    defaultEmail: defaultEmail.value || readDefaultAccount(localStorage),
    current: selectedAccount.value,
  })
  if (next !== selectedAccount.value) {
    selectedAccount.value = next
    applyRegion(next, { research: false })
  }
}, { immediate: true })

// ===== 搜索逻辑 — 内联，与自托管版一致 =====
let searchDebounce = null

function handleSearch() {
  clearTimeout(searchDebounce)
  const term = searchQuery.value.trim()
  writeDraft(SEARCH_DRAFT, { query: searchQuery.value })
  if (!term) {
    searchResults.value = []
    searchError.value = ''
    lastTerm.value = ''
    return
  }
  if (/^\d+$/.test(term)) {
    doSearch(term)
    return
  }
  searchDebounce = setTimeout(() => doSearch(term), 400)
}

// 失败后点「重试」重跑上一次的关键词，而不是让用户重新输入
function retrySearch() {
  const term = lastTerm.value || searchQuery.value.trim()
  if (term) doSearch(term)
}

async function doSearch(term) {
  lastTerm.value = term
  const token = ++searchToken
  if (offline.value) {
    searchError.value = OFFLINE_ERROR
    searchResults.value = []
    searching.value = false
    return
  }
  searchError.value = ''
  const requests = catalogRequests(currentRegion.value)
  if (requests.length !== 1) {
    searchResults.value = []
    searchError.value = '账号地区未识别，已停止查询'
    searching.value = false
    return
  }
  searching.value = true
  searchResults.value = []
  const country = requests[0].country
  try {
    const rows = /^\d+$/.test(term)
      ? await lookupApp(term, country)
      : await searchApps(term, country, 12)
    if (token !== searchToken) return
    searchResults.value = (rows || []).map((app) => ({ ...app, storeRegion: country }))
    if (/^\d+$/.test(term)) {
      const known = favorites.value.some(item => item.trackId === term)
      const availability = catalogAvailability(rows, known)
      if (availability === 'unavailable') searchError.value = availabilityHint(country)
      if (availability === 'not-found') {
        searchError.value = `当前地区（${formatRegionLabel(country)}）未找到该 App ID，请核对 ID 和账号地区`
      }
    }
  } catch (e) {
    if (token !== searchToken) return
    searchError.value = (e.offline || e.code === 'network'
      ? OFFLINE_ERROR
      : e.message || 'Apple 搜索失败，请稍后重试').replace(/[。.!！]+$/, '')
    searchResults.value = []
  } finally {
    if (token === searchToken) searching.value = false
  }
}

// 网络恢复后把因离线而失败的搜索补上
watch(online, (isOnline, wasOnline) => {
  if (isOnline && !wasOnline && searchError.value === OFFLINE_ERROR && lastTerm.value) retrySearch()
})

function selectApp(app, versionId = '') {
  if (downloading.value) return
  resetAuthStep()
  favoriteFeedback.value = ''
  favoriteVersionId.value = versionId
  selectedVersionId.value = versionId
  selectedApp.value = app
  downloadResult.value = null
  downloadError.value = ''
  showProgress.value = false
  resetPurchaseView()
  refreshPurchaseRecords()
}

function clearSelectedApp() {
  if (downloading.value) return
  selectedApp.value = null
}

function onVersionChange(versionId) {
  selectedVersionId.value = versionId
}

function openAppStore() {
  const trackId = selectedApp.value?.trackId
  if (trackId) {
    window.open(`https://apps.apple.com/app/id${trackId}`, '_blank')
  }
}

// Helper 函数
function getCategory(app) {
  return app.primaryGenreName || app.kind || ''
}

function getSizeLabel(app) {
  const bytes = app.fileSizeBytes
  if (!bytes) return ''
  const mb = bytes / (1024 * 1024)
  return mb >= 1 ? `${mb.toFixed(1)} MB` : `${(bytes / 1024).toFixed(0)} KB`
}

function getPriceLabel(app) {
  if (!app.formattedPrice || app.formattedPrice === '0.00' || app.formattedPrice === 'Free') return '免费'
  return app.formattedPrice
}

function retryDownload() {
  if (downloading.value) return
  resetAuthStep()
  downloadError.value = ''
  downloadErrorStage.value = ''
  startDownload()
}

function rememberOutcome(state) {
  const app = selectedApp.value
  if (!app || (state !== 'purchased' && state !== 'not-purchased')) return
  try {
    rememberPurchaseRecord({
      appName: app.trackName || '未知应用',
      appId: String(app.trackId || ''),
      version: app.version || '',
      accountRegion: currentRegion.value,
      state,
    }, localStorage)
    refreshPurchaseRecords()
  } catch {
    // A local record is optional. The download result still stands.
  }
}

function recordDownload(resultCode, version, failure) {
  const app = selectedApp.value
  if (!app?.trackName) return
  try {
    historyItems.value = appendDownloadHistory({
      appName: app.trackName,
      version: version || app.version || '',
      accountRegion: currentRegion.value,
      result: resultCode,
      ...failure,
    }, localStorage)
  } catch {
    historyPhase.value = 'error'
  }
}

async function checkPurchase() {
  if (purchaseAttemptPlan({ automatic: false, inFlight: purchasePhase.value === 'loading' }) !== 'once') return
  if (!selectedApp.value || !selectedAccount.value) return
  purchasePhase.value = 'loading'
  purchaseRequired.value = false
  try {
    const creds = await accountManager.getAccountCredentials(selectedAccount.value)
    if (!creds?.dsPersonId || !creds?.passwordToken) {
      purchaseView.value = classifyPurchaseStatus({ failureType: '2042', customerMessage: '登录已过期' })
      purchasePhase.value = 'error'
      return
    }
    const store = new Store()
    let result
    try {
      result = await store.downloadProduct(
        String(selectedApp.value.trackId),
        selectedVersionId.value || undefined,
        {
          dsPersonId: creds.dsPersonId,
          passwordToken: creds.passwordToken,
          region: creds.region || currentRegion.value,
        },
      )
    } catch (error) {
      result = {
        _state: 'failure',
        status: error.status,
        code: error.code,
        network: error.network,
        customerMessage: error.message,
      }
    }
    const status = classifyPurchaseStatus(result)
    purchaseView.value = status
    purchaseRequired.value = status.state === 'not-purchased'
    if (status.state === 'purchased' || status.state === 'not-purchased') rememberOutcome(status.state)
    purchasePhase.value = status.state === 'unknown' || status.state === 'session-expired' ? 'error' : 'success'
  } catch (error) {
    purchaseView.value = classifyPurchaseStatus({
      customerMessage: error.message,
      code: error.code,
      network: error.network,
    })
    purchasePhase.value = 'error'
  }
}

async function clearHistory() {
  if (historyPhase.value === 'loading') return
  historyPhase.value = 'loading'
  try {
    clearDownloadHistory(localStorage)
    historyItems.value = []
    historyPhase.value = 'success'
  } catch {
    historyPhase.value = 'error'
  }
}

async function startDownload() {
  if (!canDownload.value || downloading.value) return
  if (offline.value) {
    downloadError.value = OFFLINE_ERROR
    downloadErrorStage.value = ''
    return
  }
  downloadError.value = ''
  downloadErrorStage.value = ''
  credentialWarning.value = ''
  downloadResult.value = null
  resetPurchaseView()
  downloading.value = true
  showProgress.value = true
  progressPercent.value = 0
  progressStage.value = '准备中…'
  logs.value = ''
  const login = startLogin()
  let historyResult = 'failed'
  let historyVersion = ''
  let historyFailure

  try {
    const email = selectedAccount.value
    const creds = await accountManager.getAccountCredentials(email)
    if (!creds) throw new Error('无法读取账号凭据，请刷新页面重试')
    const appId = String(selectedApp.value.trackId)
    const appVerId = selectedVersionId.value || undefined

    const result = await runPipeline({
      email: creds.email,
      applePassword: creds.password,
      accountRegion: creds.region || currentRegion.value,
      appPrice: selectedApp.value.price,
      login,
      // 首登或 2034/2042 重登需要验证码时，pipeline 停在这里，面板就地进入第 2 步
      onAuthRequired: requestAuthCode,
      appIdentifier: appId,
      appVerId,
      savedAuth: creds.dsPersonId && creds.passwordToken ? {
        dsPersonId: creds.dsPersonId,
        passwordToken: creds.passwordToken,
        region: creds.region || currentRegion.value,
      } : null,
      onAuthUpdated: async (newAuth) => {
        try {
          await accountManager.updateAccountCredentials(email, {
            dsPersonId: newAuth.dsPersonId,
            passwordToken: newAuth.passwordToken,
            region: newAuth.region || creds.region,
          })
          if (newAuth.region) {
            accountRegionsMap[email] = newAuth.region
            if (selectedAccount.value === email) currentRegion.value = bindAccountRegion(email, accountRegionsMap).region
          }
        } catch {
          // The download can still finish, but the refreshed token was not
          // saved: say so instead of letting the next run silently re-login.
          credentialWarning.value = '登录凭据未能保存，下次下载可能需要重新登录'
        }
      },
      onStage: ({ stage, progress, message }) => {
        if (stage !== 'apple-auth') resetAuthStep()
        progressPercent.value = progress * 100
        progressStage.value = message
        logs.value = appendLog(logs.value, `[${stage}] ${message}`)
      },
    })
    downloadResult.value = result
    progressStage.value = '完成'
    progressPercent.value = 100
    historyResult = 'success'
    historyVersion = result.version || ''
    rememberOutcome('purchased')
  } catch (e) {
    const status = e.appleResult ? classifyPurchaseStatus(e.appleResult) : null
    // In the download chain 2034 is a dead session, even though a bare 2034
    // answers "已购买" on the read-only purchase check.
    const view = e.purchaseState === 'session-expired' && (!status || status.state === 'purchased')
      ? classifyPurchaseStatus({
          failureType: '2042',
          customerMessage: e.appleResult?.customerMessage || e.message || '登录状态已失效',
        })
      : status
    if (login.signal.aborted || e.cancelled) {
      showProgress.value = false
      downloadError.value = '已取消 Apple 登录'
      historyResult = 'cancelled'
    } else if (['authorize', 'purchase', 'download-url'].includes(e.stage) && appleAvailability(e.appleResult) === 'unavailable') {
      downloadErrorStage.value = e.stageLabel || ''
      downloadError.value = availabilityHint(currentRegion.value || '未识别')
      progressStage.value = `${downloadErrorStage.value || '下载'}失败`
      historyResult = 'failed'
    } else if (view && view.state !== 'purchased' && (e.purchaseState || e.purchaseRequired)) {
      purchaseView.value = view
      purchaseRequired.value = view.state === 'not-purchased'
      purchasePhase.value = view.state === 'unknown' || view.state === 'session-expired' ? 'error' : 'success'
      rememberOutcome(view.state)
      historyResult = view.state === 'not-purchased' || view.state === 'session-expired' || view.state === 'unknown'
        ? view.state
        : 'failed'
      downloadError.value = e.message
      downloadErrorStage.value = ''
      progressStage.value = `${e.stageLabel || '下载'}失败`
    } else if (e.stage === 'authorize' || e.appleResult?.needsMfa || e.appleResult?.loginFailure === 'mfa') {
      downloadErrorStage.value = e.stageLabel || ''
      const source = e.appleResult || { customerMessage: e.message }
      const detail = describeLoginFailure(source)
      downloadError.value = detail.kind === 'unknown'
        ? (e.message || '下载失败').replace(/[。.!！]+$/, '')
        : loginFailureText(source)
      progressStage.value = `${downloadErrorStage.value || '下载'}失败`
      historyResult = detail.kind === 'expired' || detail.kind === 'locked' || detail.kind === 'mfa'
        ? 'session-expired'
        : 'failed'
    } else {
      downloadErrorStage.value = e.stageLabel || ''
      downloadError.value = (e.offline || e.code === 'network'
        ? OFFLINE_ERROR
        : e.message || '下载失败').replace(/[。.!！]+$/, '')
      // Leave the progress panel showing the stage that failed so the log and
      // the error panel agree on where it stopped.
      progressStage.value = `${downloadErrorStage.value || '下载'}失败`
    }
    const stage = e.stage || 'authorize'
    downloadErrorStage.value = STAGE_LABELS[stage]
    const code = String(e.appleResult?.failureType ?? e.appleResult?.metrics?.messageCode ?? '')
    const statusCode = e.appleResult?.httpStatus ?? e.status ?? e.cause?.status
    const details = [
      /^-?\d+$/.test(code) ? `Apple failureType ${code}` : '',
      statusCode >= 400 && !downloadError.value.includes(`HTTP ${statusCode}`) ? `HTTP ${statusCode}` : '',
    ].filter(Boolean).join('，')
    if (details) downloadError.value += `（${details}）`
    historyFailure = { stage, reason: downloadError.value }
  } finally {
    resetAuthStep()
    recordDownload(historyResult, historyVersion, historyFailure)
    downloading.value = false
    if (authWaiter) {
      // The download ended while the code step was open: stop waiting instead
      // of leaving a promise (and its credentials) hanging.
      const waiter = authWaiter
      authWaiter = null
      authStep.value = ''
      waiter.reject(new Error('下载已结束'))
    }
  }
}
</script>

<style scoped>
.ipa-favorites {
  margin-block: 12px;
}
.ipa-favorites li,
.favorite-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-block: 8px;
}

.home-page {
  flex: 1;
  min-height: 0;
  overflow: hidden;
  display: flex;
  flex-direction: column;
}

.home-page__fixed {
  flex-shrink: 0;
  padding-top: max(var(--space-5), env(safe-area-inset-top));
  background: var(--color-bg);
}

.home-page__title {
  margin: 0 0 var(--space-4);
  color: var(--color-text);
  font-size: var(--font-size-title);
  font-weight: 700;
  line-height: 1.2;
}

.home-page__search-wrap {
  margin-bottom: var(--space-3);
}

/* 搜索框融合样式 — 与自托管版一致 */
.search-input--fused-top :deep(.mobile-input__wrapper) {
  border-radius: 14px 14px 0 0;
}

.search-input :deep(.mobile-input__wrapper.is-focused) {
  border-color: var(--color-primary) !important;
  box-shadow: var(--shadow-search-focus);
}

.search-input :deep(.mobile-input__prefix svg),
.search-input :deep(.mobile-input__prefix i) {
  width: 18px;
  height: 18px;
}

.search-input__icon {
  color: var(--color-text-muted);
}

.region-scope {
  margin: var(--space-2) 0 0;
  color: var(--color-text);
  font-size: var(--font-size-caption);
  font-weight: 600;
}

.account-picker-fused {
  margin-top: -1px;
}

.home-page__results {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  overflow-x: hidden;
  /* iOS 惯性滚动 + 不把页面滚动链带到底层 */
  overscroll-behavior-y: contain;
  -webkit-overflow-scrolling: touch;
}

.home-page__results-inner {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  padding-top: var(--space-2);
  padding-bottom: 24px;
}

/* 搜索结果计数 */
.search-results-count {
  margin: 0;
  font-size: var(--font-size-caption);
  color: var(--color-text-muted);
}

/* 搜索结果列表 */
.search-results-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding-bottom: 4px;
}

/* 搜索结果卡片 */
.result-item {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 12px;
  border-radius: 14px;
  background: var(--color-surface-muted);
  border: 1px solid var(--color-border);
  cursor: pointer;
  transition: background 0.2s ease;
}

.result-item:active {
  background: var(--color-border-light);
}

.result-item__icon {
  width: 52px;
  height: 52px;
  border-radius: 12px;
  flex-shrink: 0;
  object-fit: cover;
}

.result-item__info {
  min-width: 0;
  flex: 1;
  min-width: 0;
}

.result-item__name {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  color: var(--color-text);
  line-height: 1.3;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.result-item__dev {
  margin: 0;
  font-size: 12px;
  color: var(--color-text-muted);
  margin-top: 1px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.result-item__meta {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 2px;
}

.result-item__tag {
  display: inline-flex;
  align-items: center;
  padding: 1px 8px;
  border-radius: 99px;
  font-size: 11px;
  line-height: 18px;
  font-weight: 500;
  background: var(--color-border-light);
  color: var(--color-text-muted);
  white-space: nowrap;
}

.result-item__tag--price {
  background: var(--color-success-bg, rgba(52, 199, 89, 0.1));
  color: var(--color-success, #34c759);
}

/* 空状态 */
.empty-state-home {
  min-height: 240px;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  text-align: center;
  color: var(--color-text-muted);
}

.empty-state-home__icon {
  font-size: 32px;
  margin-bottom: var(--space-2);
}

.empty-state-home__title {
  margin: 0;
  font-size: var(--font-size-body);
  font-weight: 600;
  color: var(--color-text);
}

.empty-state-home__desc {
  margin: var(--space-1) 0 0;
  font-size: var(--font-size-caption);
  color: var(--color-text-muted);
}

/* 状态面板（Sheet 内使用） */
.status-panel {
  border: 1px solid var(--color-border);
  border-radius: var(--radius-xl);
  background: var(--color-surface-muted);
  padding: var(--space-4);
  display: flex;
  flex-direction: column;
  gap: var(--space-2-5);
}

.status-panel--success {
  border-color: var(--color-success-border);
}

.status-panel--warning {
  border-color: var(--color-warning-border);
  background: var(--color-warning-bg);
}

.status-panel--danger {
  border-color: var(--color-danger-border);
  background: var(--color-danger-bg);
}

.status-panel__title,
.result-title {
  font-size: var(--font-size-body);
  font-weight: 700;
  color: var(--color-text);
}

.status-panel__text,
.result-meta {
  font-size: var(--font-size-label);
  color: var(--color-text-muted);
}

.status-panel__hint {
  font-size: var(--font-size-caption);
  color: var(--color-text-muted);
}

/* Non-fatal notice: the download succeeded but something next to it did not. */
.status-panel__warn {
  font-size: var(--font-size-caption);
  color: var(--color-warning, #b45309);
}

.progress-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
}

.progress-head__stage {
  font-size: var(--font-size-label);
  font-weight: 600;
  color: var(--color-text);
}

.progress-head__percent {
  font-size: var(--font-size-label);
  color: var(--color-text-muted);
}

.progress-log {
  max-height: 128px;
  overflow-y: auto;
  margin: 0;
  white-space: pre-wrap;
  word-break: break-all;
  font-size: var(--font-size-caption);
  color: var(--color-text-muted);
}

.install-link {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 40px;
  border-radius: var(--radius-lg);
  background: var(--color-success);
  color: var(--color-text-inverse);
  font-size: var(--font-size-label);
  font-weight: 600;
  text-decoration: none;
}

.install-link--action {
  display: flex;
  width: 100%;
  text-align: center;
}

/* Sheet */
.download-sheet-overlay {
  position: fixed;
  inset: 0;
  z-index: 900;
  /* fixed 元素忽略父级 padding，这里自己让出底部标签栏 */
  padding-bottom: var(--shell-tabbar-offset, 0px);
  background: var(--overlay-sheet);
  display: flex;
  align-items: flex-end;
  justify-content: center;
}

.download-sheet {
  width: 100%;
  max-width: 600px;
  /* 横屏（高度 ~390）时也留住标题和操作行 */
  max-height: min(85dvh, 720px);
  display: flex;
  flex-direction: column;
  overflow: hidden;
  border-radius: var(--radius-sheet) var(--radius-sheet) 0 0;
  background: var(--color-surface);
  box-shadow: var(--shadow-sheet);
}

.download-sheet__handle {
  width: 36px;
  /* 拖动条本身细，但可点区域够大 */
  height: 4px;
  margin: var(--space-3) auto var(--space-2);
  border-radius: var(--radius-xs);
  background: var(--color-border-divider);
  cursor: pointer;
  flex-shrink: 0;
}

.download-sheet__header {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  padding: var(--space-2) var(--space-4) var(--space-4);
  flex-shrink: 0;
}

.download-sheet__icon {
  width: 48px;
  height: 48px;
  border-radius: 12px;
  flex-shrink: 0;
}

.download-sheet__app {
  flex: 1;
  min-width: 0;
}

.download-sheet__app h2 {
  margin: 0;
  font-size: var(--font-size-section);
  font-weight: 700;
  color: var(--color-text);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.download-sheet__app p {
  margin: var(--space-0-5) 0 0;
  font-size: var(--font-size-label);
  color: var(--color-text-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.download-sheet__close {
  /* 触控目标 ≥ 44px */
  width: var(--size-control-md, 44px);
  height: var(--size-control-md, 44px);
  flex-shrink: 0;
  border: 0;
  border-radius: var(--radius-full);
  background: var(--color-surface-muted);
  color: var(--color-text-muted);
  font-size: 22px;
  line-height: 1;
  cursor: pointer;
}

.download-sheet__body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  overflow-x: hidden;
  overscroll-behavior-y: contain;
  -webkit-overflow-scrolling: touch;
  padding: 0 var(--space-4) var(--space-4);
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}

.sheet-hint {
  margin: 0;
  color: var(--color-text-muted);
  font-size: var(--font-size-caption);
}

.download-sheet__actions {
  flex-shrink: 0;
  padding: var(--space-3) var(--space-4) calc(var(--space-4) + env(safe-area-inset-bottom));
  border-top: 1px solid var(--color-border-light);
  background: var(--color-surface);
}

/* 下载 + 安装并排按钮行 */
.download-sheet__btn-row {
  display: flex;
  gap: var(--space-3);
}
.download-sheet__btn-row > * {
  flex: 1;
}

.sheet-fade-enter-active,
.sheet-fade-leave-active {
  transition: opacity 0.2s ease;
}
.sheet-fade-enter-from,
.sheet-fade-leave-to {
  opacity: 0;
}
.sheet-slide-enter-active,
.sheet-slide-leave-active {
  transition: transform 0.3s cubic-bezier(0.32, 0.72, 0, 1);
}
.sheet-slide-enter-from,
.sheet-slide-leave-to {
  transform: translateY(100%);
}

/* ===== Dark mode ===== */
.dark .home-page__fixed {
  background: var(--color-bg);
}
.dark .download-sheet,
.dark .download-sheet__actions {
  background: var(--color-surface);
}
.dark .result-item {
  background: var(--color-surface);
  border-color: var(--color-surface-muted);
}
.dark .result-item:active {
  background: var(--color-surface-muted);
}
.dark .result-item__tag {
  background: var(--color-surface-muted);
  color: var(--color-text-muted);
}
</style>
