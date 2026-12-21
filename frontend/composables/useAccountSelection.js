import { computed, ref, watch } from 'vue'
import { bindAccountRegion, readDefaultAccount, resolveSelectedAccount, writeDefaultAccount } from '../utils/accountSelection.js'

export function useAccountSelection(manager, storage = localStorage) {
  const accountRegionsMap = ref({})
  const choice = ref('')
  const defaultFeedback = ref({ email: '', phase: 'idle' })
  const defaultEmail = ref('')
  const selectionFeedback = ref('')
  const switching = ref(false)
  const downloading = ref(false)
  const checkingPurchase = ref(false)
  const busy = computed(() => switching.value || downloading.value || checkingPurchase.value)
  const selectedAccount = computed(() => resolveSelectedAccount({
    accounts: manager.accounts.value,
    defaultEmail: defaultEmail.value,
    current: choice.value,
  }))
  const currentRegion = computed(() => bindAccountRegion(selectedAccount.value, accountRegionsMap.value).region)
  let regionRevision = 0

  function setRegion(email, region) {
    regionRevision++
    accountRegionsMap.value = { ...accountRegionsMap.value, [email]: region }
  }

  watch(manager.accounts, async (accounts, _, onCleanup) => {
    defaultEmail.value = readDefaultAccount(storage)
    choice.value = selectedAccount.value
    defaultFeedback.value = { email: '', phase: 'idle' }
    let stale = false
    onCleanup(() => { stale = true })
    const revision = regionRevision
    const entries = await Promise.all(accounts.map(async email => {
      try {
        const credentials = await manager.getAccountCredentials(email)
        return [email, credentials?.region || '']
      } catch (error) {
        if (!stale) selectionFeedback.value = error.message
        return [email, '']
      }
    }))
    if (stale) return
    const regions = Object.fromEntries(entries)
    if (revision !== regionRevision) {
      // A switch or token refresh read newer credentials while this was pending
      Object.assign(regions, accountRegionsMap.value)
    }
    accountRegionsMap.value = regions
  }, { immediate: true })

  async function selectAccount(email) {
    if (busy.value || !manager.accounts.value.includes(email)) return
    if (email === selectedAccount.value) {
      selectionFeedback.value = '当前已使用此账号'
      return
    }
    switching.value = true
    selectionFeedback.value = '正在切换账号…'
    try {
      const credentials = await manager.getAccountCredentials(email)
      const { region } = bindAccountRegion(email, { [email]: credentials?.region })
      if (!region || !manager.accounts.value.includes(email)) throw new Error()
      setRegion(email, region)
      choice.value = email
      selectionFeedback.value = '已切换账号'
    } catch (error) {
      selectionFeedback.value = error.message || '切换失败，无法确认账号地区'
    } finally {
      switching.value = false
    }
  }

  function setDefault(email) {
    try {
      defaultEmail.value = writeDefaultAccount(email, manager.accounts.value, storage)
      defaultFeedback.value = { email, phase: 'success' }
    } catch {
      defaultFeedback.value = { email, phase: 'error' }
    }
  }

  return {
    selectedAccount, currentRegion, accountRegionsMap, defaultEmail, defaultFeedback,
    selectionFeedback, busy, downloading, checkingPurchase, selectAccount, setDefault, setRegion,
  }
}
