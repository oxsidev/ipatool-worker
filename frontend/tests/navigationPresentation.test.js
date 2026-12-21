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
