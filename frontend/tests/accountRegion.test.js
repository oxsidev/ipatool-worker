import test from 'node:test'
import assert from 'node:assert/strict'
import { STORAGE_KEYS } from '../utils/storage.js'
import {
  bindAccountRegion,
  forgetDefaultAccount,
  readDefaultAccount,
  resolveSelectedAccount,
  writeDefaultAccount,
} from '../utils/accountSelection.js'
import { describeLoginFailure } from '../utils/loginFailureDetail.js'
import {
  catalogRequests,
  identifyStoreRegion,
  normalizeStorefront,
  regionFromHeaders,
} from '../utils/regionIdentity.js'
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

function memoryStorage(initial = {}) {
  const data = { ...initial }
  return {
    getItem: (key) => (Object.prototype.hasOwnProperty.call(data, key) ? data[key] : null),
    setItem: (key, value) => { data[key] = String(value) },
    removeItem: (key) => { delete data[key] },
    data,
  }
}

function assertOpenEnded(text) {
  assert.equal(/[。.!！]$/.test(text), false, text)
}

test('default account is remembered and preferred over the first account', () => {
  const storage = memoryStorage()
  const accounts = ['cn@icloud.com', 'us@icloud.com']
  assert.equal(resolveSelectedAccount({ accounts }), 'cn@icloud.com')
  assert.equal(writeDefaultAccount('us@icloud.com', accounts, storage), 'us@icloud.com')
  assert.equal(readDefaultAccount(storage), 'us@icloud.com')
  assert.equal(storage.data[STORAGE_KEYS.DEFAULT_APPLE_ACCOUNT], 'us@icloud.com')
  assert.equal(resolveSelectedAccount({ accounts, defaultEmail: readDefaultAccount(storage) }), 'us@icloud.com')
  assert.equal(
    resolveSelectedAccount({ accounts, defaultEmail: 'us@icloud.com', current: 'cn@icloud.com' }),
    'cn@icloud.com',
  )
  assert.throws(() => writeDefaultAccount('other@icloud.com', accounts, storage), { code: 'unknown-account' })
  forgetDefaultAccount('us@icloud.com', storage)
  assert.equal(readDefaultAccount(storage), '')
  assert.equal(JSON.stringify(storage.data).includes('password'), false)
})

test('account selection preserves a restored IndexedDB key with surrounding whitespace', () => {
  const email = ' restored@example.com '
  const accounts = [email]
  const storage = memoryStorage()
  assert.equal(resolveSelectedAccount({ accounts }), email)
  assert.equal(writeDefaultAccount(email, accounts, storage), email)
  assert.equal(readDefaultAccount(storage), email)
  assert.equal(bindAccountRegion(email, { [email]: 'GB' }).region, 'GB')
  forgetDefaultAccount(email, storage)
  assert.equal(readDefaultAccount(storage), '')
})

test('switching accounts switches only that account region', () => {
  const regions = { 'cn@icloud.com': 'CN', 'us@icloud.com': 'us' }
  const cn = bindAccountRegion('cn@icloud.com', regions)
  const us = bindAccountRegion('us@icloud.com', regions)
  assert.deepEqual(cn.countries, ['CN'])
  assert.deepEqual(us.countries, ['US'])
  assert.equal(cn.region, 'CN')
  assert.notDeepEqual(cn.countries, us.countries)
  assert.deepEqual(bindAccountRegion('empty@icloud.com', {}).countries, [])
})

test('storefront headers and account info identify one region without scanning others', () => {
  assert.equal(normalizeStorefront('143465-19,29'), 'CN')
  assert.equal(normalizeStorefront('143441-1,29'), 'US')
  assert.equal(normalizeStorefront('UK'), 'GB')
  const fromAccount = identifyStoreRegion({
    accountInfo: { countryCode: 'JP', storefront: '143441' },
    headers: { 'x-apple-store-front': '143465-19,29' },
  })
  assert.equal(fromAccount.region, 'JP')
  assert.equal(fromAccount.source, 'account')
  assert.deepEqual(fromAccount.countries, ['JP'])
  const fromHeader = identifyStoreRegion({ headers: { 'x-set-apple-store-front': '143462-9,29' } })
  assert.equal(fromHeader.region, 'JP')
  assert.equal(fromHeader.source, 'storefront')
  const mismatch = identifyStoreRegion({
    accountRegion: 'CN',
    app: { country: 'US', trackName: 'Example' },
  })
  assert.equal(mismatch.mismatch, true)
  assert.deepEqual(mismatch.countries, ['CN'])
  assert.deepEqual(catalogRequests('CN', ['US', 'JP', 'HK']), [{ country: 'CN' }])
  assert.deepEqual(catalogRequests(''), [])
  assert.deepEqual(catalogRequests('not-a-region'), [])
})

test('login failures for expiry, lock, verification, and region each have their own next step', () => {
  const cases = [
    [{ failureType: '2042', customerMessage: 'Sign in to the iTunes Store' }, 'expired', '登录已过期'],
    [{ customerMessage: 'Apple account locked' }, 'locked', '账号已锁定'],
    [{ failureType: '-1006', customerMessage: '需要验证码' }, 'mfa', '需要验证码'],
    [{ customerMessage: 'This Apple ID is not valid for use in the US store' }, 'region', '区域不符'],
  ]
  const texts = cases.map(([input, kind, title]) => {
    const detail = describeLoginFailure(input)
    assert.equal(detail.kind, kind)
    assert.equal(detail.title, title)
    assert.ok(detail.nextStep)
    assertOpenEnded(detail.title)
    assertOpenEnded(detail.message)
    assertOpenEnded(detail.nextStep)
    return `${detail.message}|${detail.nextStep}`
  })
  assert.equal(new Set(texts).size, texts.length)
})

test('purchase status distinguishes unknown, signed-out, and not purchased', () => {
  assert.equal(classifyPurchaseStatus({ code: 'timeout', network: true }).state, 'unknown')
  assert.equal(classifyPurchaseStatus({ customerMessage: 'temporary glitch' }).state, 'unknown')
  const signedOut = classifyPurchaseStatus({ failureType: 2042, customerMessage: 'Sign in to the iTunes Store' })
  assert.equal(signedOut.state, 'session-expired')
  assert.equal(signedOut.title, '登录已过期')
  const missing = classifyPurchaseStatus({ failureType: '9610', customerMessage: 'license not found' })
  assert.equal(missing.state, 'not-purchased')
  assert.equal(missing.title, '确实未购买')
  assert.equal(classifyPurchaseStatus({ failureType: '2034' }).state, 'session-expired')
  assert.equal(classifyPurchaseStatus({ _state: 'success', songList: [{}] }).state, 'purchased')
  const wrongStore = classifyPurchaseStatus({ customerMessage: 'account not in this store' })
  assert.equal(wrongStore.state, 'unknown')
  assert.equal(wrongStore.title, '区域不符')
  assert.notEqual(wrongStore.state, 'not-purchased')
  assert.equal(purchaseAttemptPlan({ automatic: true }), 'stop')
  assert.equal(purchaseAttemptPlan({ inFlight: true }), 'stop')
  assert.equal(purchaseAttemptPlan({ automatic: false, inFlight: false }), 'once')
  for (const status of [signedOut, missing, classifyPurchaseStatus(null)]) {
    assertOpenEnded(status.title)
    assertOpenEnded(status.message)
    assertOpenEnded(status.nextStep)
  }
})

test('purchase records are local, readable, and contain no secrets', () => {
  const storage = memoryStorage()
  rememberPurchaseRecord({
    appName: 'WeChat',
    appId: '414478124',
    version: '8.0.0',
    accountRegion: 'cn',
    state: 'not-purchased',
    password: 'secret',
    passwordToken: 'tok',
    cookie: 'c',
  }, storage, () => '2026-01-01T00:00:00.000Z')
  const [record] = listPurchaseRecords(storage)
  assert.equal(record.appName, 'WeChat')
  assert.equal(record.accountRegion, 'CN')
  assert.equal(record.state, 'not-purchased')
  assert.equal(record.password, undefined)
  const raw = storage.data[STORAGE_KEYS.PURCHASE_RECORDS]
  assert.equal(raw.includes('secret'), false)
  assert.equal(raw.includes('password'), false)
  assert.equal(raw.includes('cookie'), false)
  assert.throws(() => rememberPurchaseRecord({ appName: 'X', state: 'unknown' }, storage))
})

test('download history stores, lists, and clears without credentials', () => {
  const storage = memoryStorage()
  assert.deepEqual(listDownloadHistory(storage), [])
  appendDownloadHistory({
    appName: 'WeChat',
    version: '8.0.1',
    accountRegion: 'CN',
    time: '2026-01-02T00:00:00.000Z',
    result: 'success',
    password: 'secret',
    token: 'tok',
    cookie: 'c',
    dsPersonId: 'ds',
    passwordToken: 'pt',
  }, storage)
  appendDownloadHistory({
    appName: 'Maps',
    version: '1',
    accountRegion: 'US',
    result: 'failed',
    stage: 'cdn-fetch',
    reason: '访问被拒绝（HTTP 403）',
  }, storage, () => '2026-01-03T00:00:00.000Z')
  const listed = listDownloadHistory(storage)
  assert.equal(listed.length, 2)
  assert.equal(listed[0].appName, 'Maps')
  assert.equal(listed[0].result, 'failed')
  assert.equal(listed[0].stage, 'cdn-fetch')
  assert.equal(listed[0].reason, '访问被拒绝（HTTP 403）')
  assert.equal(listed[1].reason, undefined)
  assert.equal(listed[1].appName, 'WeChat')
  assert.equal(listed[1].version, '8.0.1')
  assert.equal(listed[1].accountRegion, 'CN')
  assert.equal(listed[1].password, undefined)
  const raw = storage.data[STORAGE_KEYS.DOWNLOAD_HISTORY]
  for (const secret of ['secret', 'password', 'token', 'cookie', 'dsPersonId', 'passwordToken']) {
    assert.equal(raw.includes(secret), false, secret)
  }
  clearDownloadHistory(storage)
  assert.deepEqual(listDownloadHistory(storage), [])
  assert.equal(storage.data[STORAGE_KEYS.DOWNLOAD_HISTORY], undefined)
})

test('reads Apple storefront headers whatever case the Worker delivers', () => {
  // /apple/proxy rebuilds the headers with Headers.forEach(), which lower-cases
  // every name. A case-sensitive lookup silently returned '' for every login.
  assert.equal(regionFromHeaders({ 'x-apple-store-front': '143441-1,29' }), 'US')
  assert.equal(regionFromHeaders({ 'X-Apple-Store-Front': '143465-19,29' }), 'CN')
  assert.equal(regionFromHeaders({ 'X-Set-Apple-Store-Front': '143465' }), 'CN')
  assert.equal(regionFromHeaders({}), '')
  assert.equal(regionFromHeaders(null), '')
})

test('a storefront only seen in a lower-cased header still picks the store', () => {
  const identified = identifyStoreRegion({
    accountInfo: {},
    headerRegion: '',
    headers: { 'x-apple-store-front': '143441-1,29' },
  })
  assert.equal(identified.region, 'US')
  assert.equal(identified.source, 'storefront')
})
