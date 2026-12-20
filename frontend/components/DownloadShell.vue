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
          @add-account="$emit('navigate-settings')"
          @select="onAccountSelect"
        />
      </div>
    </div>

    <div class="home-page__results">
      <div class="home-page__results-inner px-5">
        <p
          v-if="searchError"
          role="alert"
        >
          {{ searchError }}
        </p>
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
            暂无进行中的任务
          </p>
          <p class="empty-state-home__desc">
            搜索应用开始使用
          </p>
        </div>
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

              <!-- 购买提示 -->
              <div
                v-if="purchaseRequired"
                class="status-panel status-panel--warning"
              >
                <div class="status-panel__title">
                  ⚠️ 需要购买
                </div>
                <p class="status-panel__text">
                  {{ purchaseMessage }}
                </p>
                <MobileButton
                  type="primary"
                  size="medium"
                  block
                  @click="openAppStore"
                >
                  前往 App Store 购买
                </MobileButton>
                <p class="status-panel__hint">
                  购买后请返回重新尝试下载
                </p>
              </div>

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
                <AppleLoginRetry :retry="retry" @cancel="cancelLogin" />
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
              </div>

              <!-- 错误面板 -->
              <div
                v-if="downloadError && !purchaseRequired"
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
                  已停止，未生成残缺链接 · 可重试
                </p>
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
                  :disabled="!canDownload"
                  @click="startDownload"
                >
                  下载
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
import { useAppleLoginRetry } from '../composables/useAppleLoginRetry.js'
import { ref, computed, reactive, onMounted, watch } from 'vue'
import AccountSelector from './AccountSelector.vue'
import VersionSelectList from './VersionSelectList.vue'
import MobileInput from './MobileInput.vue'
import MobileButton from './MobileButton.vue'
import ProgressBar from './ProgressBar.vue'
import { useAppleAccountManager } from '../composables/useAppleAccountManager.js'
import { runPipeline } from '../utils/ipaPipeline.js'
import { lookupApp, searchApps } from '../utils/appleApi.js'
import { Search } from './icons.js'
import { readFavorites, sameFavorite, toggleFavorite } from '../utils/ipaFavorites.js'
import { appleAvailability, availabilityHint, catalogAvailability } from '../utils/appAvailability.js'

defineEmits(['navigate-settings'])

const { retry, start: startLogin, cancel: cancelLogin } = useAppleLoginRetry()
const accountManager = useAppleAccountManager()
const selectedAccount = ref('')
const currentRegion = ref('US')
const selectedApp = ref(null)
const selectedVersionId = ref('')
const downloading = ref(false)
const showProgress = ref(false)
const progressPercent = ref(0)
const progressStage = ref('')
const logs = ref('')
const downloadResult = ref(null)
const downloadError = ref('')
// Stage that failed, so the panel can say which step died instead of a bare
// "下载失败". '' when the error has no stage information.
const downloadErrorStage = ref('')
const purchaseRequired = ref(false)
const purchaseMessage = ref('')

// 搜索状态
const searchQuery = ref('')
const searching = ref(false)
const searchError = ref('')
const searchResults = ref([])

const favorites = ref(readFavorites(window.localStorage))
const favoriteFeedback = ref('')
const checkingFavorite = ref(false)
const favoriteVersionId = ref('')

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
  checkingFavorite.value = true
  favoriteFeedback.value = `正在查询 ${region} 区 App Store…`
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
      if (creds?.region) accountRegionsMap[email] = creds.region
    } catch { /* ignore */ }
  }
}

const canDownload = computed(() => {
  return selectedAccount.value && selectedApp.value && accountManager.unlocked.value && !downloading.value
})

onMounted(async () => {
  await accountManager.refreshState()
  await loadAllAccountRegions()
})

async function onAccountSelect(email) {
  selectedAccount.value = email
  try {
    const creds = await accountManager.getAccountCredentials(email)
    if (creds) currentRegion.value = creds.region || 'US'
  } catch {
    currentRegion.value = 'US'
  }
}

// 自动选择第一个账号
watch(() => accountManager.accounts.value, (accounts) => {
  if (accounts.length > 0 && !selectedAccount.value) {
    selectedAccount.value = accounts[0]
    onAccountSelect(accounts[0])
  }
}, { immediate: true })

// ===== 搜索逻辑 — 内联，与自托管版一致 =====
let searchDebounce = null

function handleSearch() {
  clearTimeout(searchDebounce)
  const term = searchQuery.value.trim()
  if (!term) {
    searchResults.value = []
    return
  }
  if (/^\d+$/.test(term)) {
    doSearch(term)
    return
  }
  searchDebounce = setTimeout(() => doSearch(term), 400)
}

async function doSearch(term) {
  searching.value = true
  searchError.value = ''
  searchResults.value = []
  const region = currentRegion.value
  try {
    if (/^\d+$/.test(term)) {
      searchResults.value = await lookupApp(term, region)
      const known = favorites.value.some(item => item.trackId === term)
      const availability = catalogAvailability(searchResults.value, known)
      if (availability === 'unavailable') searchError.value = availabilityHint(region)
      if (availability === 'not-found') searchError.value = `当前地区（${region}）未找到该 App ID，请核对 ID 和账号地区`
    } else {
      searchResults.value = await searchApps(term, currentRegion.value, 12)
    }
  } catch (e) {
    searchError.value = e.message || 'Apple 搜索失败，请稍后重试'
    searchResults.value = []
  } finally {
    searching.value = false
  }
}

function selectApp(app, versionId = '') {
  favoriteFeedback.value = ''
  favoriteVersionId.value = versionId
  selectedVersionId.value = versionId
  selectedApp.value = app
  downloadResult.value = null
  downloadError.value = ''
  purchaseRequired.value = false
  purchaseMessage.value = ''
  showProgress.value = false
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

async function startDownload() {
  if (!canDownload.value) return
  downloadError.value = ''
  downloadErrorStage.value = ''
  downloadResult.value = null
  purchaseRequired.value = false
  purchaseMessage.value = ''
  downloading.value = true
  showProgress.value = true
  progressPercent.value = 0
  progressStage.value = '准备中…'
  logs.value = ''
  const login = startLogin()

  try {
    const email = selectedAccount.value
    const creds = await accountManager.getAccountCredentials(email)
    if (!creds) throw new Error('无法读取账号凭据，请刷新页面重试')
    const appId = String(selectedApp.value.trackId)
    const appVerId = selectedVersionId.value || undefined

    const result = await runPipeline({
      email: creds.email,
      applePassword: creds.password,
      mfa: '',
      login,
      appIdentifier: appId,
      appVerId,
      savedAuth: creds.dsPersonId && creds.passwordToken ? {
        dsPersonId: creds.dsPersonId,
        passwordToken: creds.passwordToken,
      } : null,
      onAuthUpdated: async (newAuth) => {
        try {
          await accountManager.updateAccountCredentials(email, {
            dsPersonId: newAuth.dsPersonId,
            passwordToken: newAuth.passwordToken,
            region: newAuth.region || creds.region,
          })
        } catch (e) {
          console.warn('更新凭据失败:', e)
        }
      },
      onStage: ({ stage, progress, message }) => {
        progressPercent.value = progress * 100
        progressStage.value = message
        logs.value += `[${stage}] ${message}\n`
      },
    })
    downloadResult.value = result
    progressStage.value = '完成！'
    progressPercent.value = 100
  } catch (e) {
    if (login.signal.aborted) {
      showProgress.value = false
      downloadError.value = '已取消 Apple 登录'
    } else if (['authorize', 'download-url'].includes(e.stage) && appleAvailability(e.appleResult) === 'unavailable') {
      downloadErrorStage.value = e.stageLabel || ''
      downloadError.value = availabilityHint(currentRegion.value)
      progressStage.value = `${downloadErrorStage.value || '下载'}失败`
    } else if (e.purchaseRequired) {
      purchaseRequired.value = true
      purchaseMessage.value = e.message
      downloadError.value = ''
      downloadErrorStage.value = ''
    } else if (e.appleResult?.loginFailure === 'mfa') {
      // Retryable login failures never replay an MFA prompt, so this account
      // has to be re-authorized from settings.
      downloadErrorStage.value = e.stageLabel || ''
      downloadError.value = 'Apple 账号需要二次验证，请到设置页重新登录该账号并提供验证码'
      progressStage.value = `${downloadErrorStage.value || '下载'}失败`
    } else {
      downloadErrorStage.value = e.stageLabel || ''
      downloadError.value = (e.message || '下载失败').replace(/[。.!！]+$/, '')
      // Leave the progress panel showing the stage that failed so the log and
      // the error panel agree on where it stopped.
      progressStage.value = `${downloadErrorStage.value || '下载'}失败`
    }
  } finally {
    downloading.value = false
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

.account-picker-fused {
  margin-top: -1px;
}

.home-page__results {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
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
  background: var(--overlay-sheet);
  display: flex;
  align-items: flex-end;
  justify-content: center;
}

.download-sheet {
  width: 100%;
  max-width: 600px;
  max-height: min(82vh, 720px);
  display: flex;
  flex-direction: column;
  overflow: hidden;
  border-radius: var(--radius-sheet) var(--radius-sheet) 0 0;
  background: var(--color-surface);
  box-shadow: var(--shadow-sheet);
}

.download-sheet__handle {
  width: 36px;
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
  width: var(--size-8);
  height: var(--size-8);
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
