import test from 'node:test'
import assert from 'node:assert/strict'
import { encryptAccount, importAccounts, previewRestore } from '../utils/accountBackup.js'
import { backupToKv, kvEnabledSetting, readKvEnabled } from '../utils/kvBackup.js'

test('KV starts disabled and reading the setting does not send any requests', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', () => { throw new Error('unexpected network request') })
  for (const value of [undefined, false, 'true', true]) {
    const enabled = await readKvEnabled(async key => {
      assert.equal(key, kvEnabledSetting)
      return value
    })
    assert.equal(enabled, value === true)
  }
  assert.equal(fetch.mock.callCount(), 0)
})

test('KV backup batch refuses more than 100 accounts before loading credentials', async () => {
  await assert.rejects(backupToKv(Array(101).fill('test@example.com'), () => {
    assert.fail('unexpected credential read')
  }, 'test master'), /100/)
})

test('KV restore fetches only selected files and an incorrect master password imports zero accounts', async () => {
  const account = { email: 'test@example.com', region: 'US', password: 'test credential' }
  const encrypted = await encryptAccount(account, 'correct test master')
  const { format, version, email, region, updatedAt } = encrypted
  const file = { format, version, email, region, updatedAt }
  const records = [{ name: 'selected', file }, { name: 'unselected', file }]
  const loadFile = async name => {
    assert.equal(name, 'selected')
    return encrypted
  }
  const wrong = await previewRestore(records, new Set(['selected']), 'incorrect test master', loadFile)
  assert.equal(wrong.failures.length, 1)
  await importAccounts(wrong.entries, () => assert.fail('unexpected import'))
  assert.deepEqual(wrong.entries, [])
  const right = await previewRestore(records, new Set(['selected']), 'correct test master', loadFile)
  assert.deepEqual(right.entries, [account])
  assert.deepEqual(right.failures, [])
})
