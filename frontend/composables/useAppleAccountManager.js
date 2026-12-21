// Singleton composable: all components share the same IndexedDB-backed
// Apple account state. Use as useAppleAccountManager() anywhere.

import { ref, computed } from 'vue'
import {
  isMasterPinSet,
  isUnlocked,
  unlockMasterPin,
  setMasterPin,
  lockMasterPin,
  listAppleAccounts,
  saveAppleAccount,
  loadAppleAccount,
  deleteAppleAccount,
  ensureInitialized,
} from '../utils/credentials.js'
// -- module-level singleton state --
const accounts = ref([])
const unlocked = ref(false)
const hasPin = ref(false)
const loading = ref(false)
const readError = ref('')

let _stateInitialized = false

export function useAppleAccountManager() {
  // -- computed --
  const accountsCount = computed(() => accounts.value.length)
  const isReady = computed(() => hasPin.value && unlocked.value)

  // -- actions --
  async function refreshState() {
    loading.value = true
    try {
      // ensureInitialized auto-generates key on first visit,
      // or restores it on subsequent visits. User never sees a PIN.
      await ensureInitialized()
      hasPin.value = await isMasterPinSet()
      unlocked.value = isUnlocked()
      if (unlocked.value) await refreshAccounts()
    } catch (error) {
      readError.value ||= '无法读取本地凭据密钥，原始记录已保留'
      throw error
    } finally {
      loading.value = false
      _stateInitialized = true
    }
  }

  async function refreshAccounts() {
    try {
      accounts.value = await listAppleAccounts()
      readError.value = ''
    } catch (error) {
      readError.value = '无法读取本地账号列表，原始记录已保留'
      throw error
    }
  }

  async function setupPin(pin) {
    await setMasterPin(pin)
    await refreshState()
  }

  async function unlock(pin) {
    await unlockMasterPin(pin)
    await refreshState()
  }

  function lock() {
    lockMasterPin()
    unlocked.value = false
    accounts.value = []
  }

  async function getAccountCredentials(email) {
    try {
      return await loadAppleAccount(email)
    } catch (cause) {
      throw new Error('无法读取或解密此本地账号，原始记录已保留', { cause })
    }
  }

  async function removeAccount(email) {
    await deleteAppleAccount(email)
    await refreshAccounts()
  }

  /**
   * Update saved credentials (dsPersonId / passwordToken / region)
   * without changing the password. Used after a fresh Apple auth to
   * persist updated session tokens so they can be reused later.
   */
  async function updateAccountCredentials(email, updates) {
    const existing = await loadAppleAccount(email)
    if (!existing) throw new Error('账号不存在')
    await saveAppleAccount({
      email,
      password: existing.password,
      dsPersonId: updates.dsPersonId ?? existing.dsPersonId,
      passwordToken: updates.passwordToken ?? existing.passwordToken,
      region: updates.region ?? existing.region,
    })
  }

  // auto-init first use
  if (!_stateInitialized) void refreshState().catch(() => {})

  return {
    accounts,
    unlocked,
    hasPin,
    loading,
    readError,
    accountsCount,
    isReady,
    refreshState,
    refreshAccounts,
    setupPin,
    unlock,
    lock,
    getAccountCredentials,
    removeAccount,
    updateAccountCredentials,
  }
}
