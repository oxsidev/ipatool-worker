import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { parse } from 'vue/compiler-sfc'

async function readComponent(name) {
  const source = await readFile(new URL('../components/' + name + '.vue', import.meta.url), 'utf8')
  const { descriptor, errors } = parse(source)
  assert.deepEqual(errors, [])
  return descriptor
}

test('the workspace shares navigation and keeps its existing destinations', async () => {
  const shell = await readComponent('Shell')
  const template = shell.template.content
  assert.equal((template.match(/v-for="tab in tabs"/g) || []).length, 1)
  assert.match(template, /<nav[^>]*aria-label="主导航"/)
  assert.match(template, /:aria-current=/)
  assert.match(template, /@logout="emit\('logout'\)"/)
  assert.match(template, /@navigate-settings="selectTab\('settings'\)"/)
  assert.match(template, /@navigate-to-appearance="subPage = 'appearance'"/)
  for (const component of ['DownloadShell', 'ArchiveShell', 'SettingsShell', 'AppearanceShell']) {
    assert.ok(shell.scriptSetup.content.includes(component + '.vue'))
  }
})

test('app results and version rows can be activated from the keyboard', async () => {
  const download = await readComponent('DownloadShell')
  const versions = await readComponent('VersionSelectList')
  assert.match(download.template.content, /<button[^>]*v-for="app in searchResults"[^>]*@click="selectApp\(app\)"/)
  assert.match(versions.template.content, /<button[^>]*v-for="ver in versions"[^>]*:aria-pressed[^>]*@click="selectVersion\(ver.id\)"/)
})

test('Settings keeps the previous login diagnostic and success visible with the form closed', async () => {
  const { template, scriptSetup } = await readComponent('SettingsShell')
  assert.match(template.content, /<\/div>\s*<p v-if="addForm.success"[\s\S]*v-if="lastLoginDiagnostic && !addForm.error"/)
  assert.match(scriptSetup.content, /ref\(readSettingsLoginDiagnostic\(\)\)/)
  assert.match(scriptSetup.content, /onDeactivated\(cancelActiveLogin\)/)
  assert.match(scriptSetup.content, /onBeforeUnmount\(cancelActiveLogin\)/)
})

test('Settings can read a retained diagnostic after remount and clear it after success', async (t) => {
  const { readSettingsLoginDiagnostic, writeSettingsLoginDiagnostic } =
    await import('../utils/settingsLoginDiagnostic.js')
  const entries = new Map()
  globalThis.localStorage = {
    getItem: (key) => entries.get(key),
    setItem: (key, value) => entries.set(key, value),
    removeItem: (key) => entries.delete(key),
  }
  t.after(() => { delete globalThis.localStorage })
  const message = 'Apple 密码步骤失败（HTTP 404，Apple —，unknown）'
  writeSettingsLoginDiagnostic(message)
  assert.equal(readSettingsLoginDiagnostic(), message)
  assert.deepEqual([...entries.values()], [message])
  writeSettingsLoginDiagnostic('')
  assert.equal(readSettingsLoginDiagnostic(), '')
})

test('Settings can submit credentials even when autofill emitted no input event', async () => {
  const { template, scriptSetup } = await readComponent('SettingsShell')
  const button = template.content.match(/<MobileButton[^>]+@click="onAddAccount\(\)"[^>]*>/)?.[0]
  assert.ok(button, 'the credential click must call the handler without forwarding the event')
  assert.match(button, /:loading="addForm.verifying"/)
  assert.doesNotMatch(button, /:disabled/)
  assert.match(scriptSetup.content, /emailInput\.value\?\.readValue\(\)/)
  assert.match(scriptSetup.content, /passwordInput\.value\?\.readValue\(\)/)
  assert.match(scriptSetup.content, /!password\.trim\(\)/)
  const input = await readComponent('MobileInput')
  assert.match(input.scriptSetup.content, /readValue: \(\) => inputRef\.value\?\.value/)
})
