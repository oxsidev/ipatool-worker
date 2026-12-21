import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { parse } from 'vue/compiler-sfc'
import { nextTick, ref } from 'vue'

async function component(name) {
  const source = await readFile(new URL('../components/' + name + '.vue', import.meta.url), 'utf8')
  const { descriptor, errors } = parse(source)
  assert.deepEqual(errors, [])
  return descriptor
}

test('the shell renders one picker for both layouts, with defaults and an add-account action', async () => {
  const shell = await component('Shell')
  const picker = await component('AccountSelector')
  assert.equal((shell.template.content.match(/<AccountSelector\b/g) || []).length, 1)
  assert.match(shell.template.content, /@add-account="selectTab\('settings'\)"/)
  assert.match(picker.template.content, /v-for="email in accounts"/)
  assert.match(picker.template.content, /email === defaultEmail/)
  assert.match(picker.template.content, /@click="pickAccount\(email\)"/)
  assert.match(picker.template.content, /v-if="!accounts.length"[\s\S]*?@click="addAccount"/)
  assert.match(picker.scriptSetup.content, /emit\('add-account'\)/)
  const home = await component('DownloadShell')
  assert.doesNotMatch(home.template.content, /<AccountSelector/)
  assert.match(home.template.content, /regionScopeText/)
  assert.match(home.scriptSetup.content, /props.accountSelection/)
})

test('account selection shares the search region, persists defaults and preserves scope on failure', async () => {
  const { useAccountSelection } = await import('../composables/useAccountSelection.js')
  const values = new Map()
  const storage = { getItem: key => values.get(key), setItem: (key, value) => values.set(key, value) }
  const accounts = ref([])
  const regions = { 'first@example.test': 'US', 'second@example.test': 'JP' }
  const manager = { accounts, getAccountCredentials: async email => ({ region: regions[email] }) }
  const state = useAccountSelection(manager, storage)
  assert.equal(state.selectedAccount.value, '')
  assert.equal(state.currentRegion.value, '')
  accounts.value = [...Object.keys(regions), 'unknown@example.test']
  await nextTick()
  await state.selectAccount('second@example.test')
  assert.equal(state.selectedAccount.value, 'second@example.test')
  assert.equal(state.currentRegion.value, 'JP')
  await state.selectAccount('unknown@example.test')
  assert.equal(state.selectedAccount.value, 'second@example.test')
  assert.equal(state.currentRegion.value, 'JP')
  assert.match(state.selectionFeedback.value, /失败/)
  state.setDefault('first@example.test')
  assert.equal(state.defaultEmail.value, 'first@example.test')
  assert.ok([...values.values()].includes('first@example.test'))
  assert.equal(state.selectedAccount.value, 'second@example.test')
  accounts.value = []
  await nextTick()
  assert.equal(state.selectedAccount.value, '')
  assert.equal(state.currentRegion.value, '')
})
