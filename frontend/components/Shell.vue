<template>
  <div class="shell">
    <header class="shell-brand">
      <span
        class="shell-brand__mark"
        aria-hidden="true"
      >i</span>
      ipaTool
    </header>
    <AccountSelector
      class="shell-account"
      :model-value="selectedAccount"
      :accounts="accountManager.accounts.value"
      :account-regions="accountRegionsMap"
      :default-email="defaultEmail"
      :default-feedback="defaultFeedback"
      :selection-feedback="selectionFeedback"
      :read-error="accountManager.readError.value"
      :loading="accountManager.loading.value"
      :busy="busy"
      @add-account="selectTab('settings')"
      @select="selectAccount"
      @set-default="setDefault"
    />
    <nav
      class="shell-nav"
      aria-label="主导航"
    >
      <button
        v-for="tab in tabs"
        :key="tab.id"
        class="shell-link"
        :aria-current="activeTab === tab.id && !subPage ? 'page' : undefined"
        @click="selectTab(tab.id)"
      >
        <SvgIcon
          class="shell-link__icon"
          :icon="tab.icon"
        />
        <span>{{ tab.label }}</span>
      </button>
    </nav>
    <button
      class="shell-logout shell-link"
      :disabled="loggingOut"
      @click="emit('logout')"
    >
      {{ loggingOut ? '退出中…' : '登出' }}
    </button>
    <main class="shell-main">
      <div class="subpage-host">
        <AppearanceShell
          v-if="subPage === 'appearance'"
          key="appearance"
          @back="subPage = null"
        />

        <div
          v-else
          key="tabs"
          class="tab-host"
        >
          <KeepAlive>
            <component
              :is="currentTab"
              :key="activeTab"
              :logging-out="loggingOut"
              v-bind="activeTab !== 'archive' ? { accountSelection } : {}"
              @logout="emit('logout')"
              @navigate-settings="selectTab('settings')"
              @navigate-to-appearance="subPage = 'appearance'"
            />
          </KeepAlive>
        </div>
      </div>
    </main>
  </div>
</template>

<script setup>
import { defineAsyncComponent, ref, computed, onMounted, onUnmounted } from 'vue'
import AccountSelector from './AccountSelector.vue'
import { useAppleAccountManager } from '../composables/useAppleAccountManager.js'
import { useAccountSelection } from '../composables/useAccountSelection.js'
import SvgIcon from './SvgIcon.vue'
import homeIcon from '../assets/icons/home.svg?raw'
import bookmarkIcon from '../assets/icons/bookmark.svg?raw'
import settingsIcon from '../assets/icons/settings.svg?raw'

defineProps({ loggingOut: Boolean })
const emit = defineEmits(['logout'])
const accountManager = useAppleAccountManager()
const accountSelection = useAccountSelection(accountManager)
const {
  selectedAccount, accountRegionsMap, defaultEmail, defaultFeedback,
  selectionFeedback, busy, selectAccount, setDefault,
} = accountSelection

const Download = defineAsyncComponent(() => import('./DownloadShell.vue'))
const Archive = defineAsyncComponent(() => import('./ArchiveShell.vue'))
const SettingsShell = defineAsyncComponent(() => import('./SettingsShell.vue'))
const AppearanceShell = defineAsyncComponent(() => import('./AppearanceShell.vue'))

const tabs = [
  { id: 'download', label: '首页', icon: homeIcon },
  { id: 'archive', label: '存档', icon: bookmarkIcon },
  { id: 'settings', label: '设置', icon: settingsIcon },
]

const activeTab = ref('download')
const subPage = ref(null)

const currentTab = computed(() => {
  switch (activeTab.value) {
    case 'archive': return Archive
    case 'settings': return SettingsShell
    default: return Download
  }
})

function selectTab(tabId) {
  subPage.value = null
  activeTab.value = tabId
}

function prefetchAsyncChunks() {
  const tasks = [
    () => import('./ArchiveShell.vue'),
    () => import('./SettingsShell.vue'),
  ]
  for (const task of tasks) {
    try {
      task().catch(() => {})
    } catch {
      // best-effort prefetch only
    }
  }
}

let prefetchTimer = null

onMounted(() => {
  prefetchTimer = setTimeout(prefetchAsyncChunks, 300)
})

onUnmounted(() => {
  // Logging out unmounts the shell; a pending prefetch would fetch two chunks
  // for a page the user no longer has.
  if (prefetchTimer !== null) clearTimeout(prefetchTimer)
})
</script>

<style scoped>
.shell {
  --workspace-gutter: clamp(20px, 4vw, 56px);
  display: grid;
  grid-template: "brand main" auto "account main" auto "nav main" minmax(0, 1fr) "logout main" auto / 224px minmax(0, 1fr);
  height: 100%;
  min-height: 0;
  background: var(--color-surface);
}

.shell-brand {
  grid-area: brand;
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 28px 22px;
  font-size: 20px;
  font-weight: 700;
}

.shell-brand__mark {
  display: grid;
  place-items: center;
  width: 36px;
  height: 36px;
  border-radius: 12px;
  color: white;
  background: var(--color-primary);
}

.shell-account {
  grid-area: account;
  margin: 0 12px 12px;
}

.shell-nav {
  grid-area: nav;
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding-inline: 12px;
  overflow: auto;
}

.shell-link {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 12px;
  min-height: 44px;
  border-radius: 12px;
  color: var(--color-text-muted);
  font-weight: 600;
  text-align: start;
}

.shell-link:hover,
.shell-link:active {
  background: var(--color-bg);
  color: var(--color-text);
}

.shell-link[aria-current="page"] {
  background: var(--color-primary-soft);
  color: var(--color-primary);
}

.shell-link__icon {
  width: 20px;
  height: 20px;
}

.shell-logout {
  grid-area: logout;
  margin: 12px 12px max(16px, env(safe-area-inset-bottom));
}

.shell-logout:disabled {
  opacity: .6;
  cursor: wait;
}

.shell-main {
  grid-area: main;
  background: var(--color-bg);
  border-inline-start: 1px solid var(--color-border);
}

.shell-main,
.subpage-host,
.tab-host {
  display: flex;
  flex: 1;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
}

@media (max-width: 767px), (max-width: 900px) and (max-height: 500px) {
  .shell {
    --workspace-gutter: 16px;
    grid-template: "brand logout" auto "account account" auto "main main" minmax(0, 1fr) "nav nav" auto / minmax(0, 1fr) auto;
  }

  .shell-brand {
    padding: 5px 16px;
    font-size: 17px;
  }

  .shell-brand__mark {
    width: 28px;
    height: 28px;
    border-radius: 9px;
  }

  .shell-account { margin: 0 12px 6px; }

  .shell-logout {
    margin: 0 8px;
  }

  .shell-main {
    border-inline-start: 0;
    border-block-start: 1px solid var(--color-border);
  }

  .shell-nav {
    flex-direction: row;
    justify-content: space-around;
    padding: 4px 8px max(4px, env(safe-area-inset-bottom));
    border-top: 1px solid var(--color-border);
  }

  .shell-nav .shell-link {
    justify-content: center;
    flex: 1;
    gap: 6px;
    padding-inline: 4px;
    font-size: 13px;
    white-space: nowrap;
  }
}
</style>
