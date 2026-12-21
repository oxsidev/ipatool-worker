import assert from 'node:assert/strict'
import test from 'node:test'
import { initialLoginState, submitLogin } from '../utils/appleLoginFlow.js'
import { Store, storefrontHeader } from '../utils/appleApi.js'
import { parsePlist, setXmlParser, buildPlist } from '../utils/plist.js'

/**
 * Minimal DOMParser stand-in for the Node test runner (the browser has a real
 * one). It understands the XML that plist.js needs to walk: elements,
 * attributes (ignored), text and self-closing tags.
 */
function decodeEntities(text) {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
    .replace(/&amp;/g, '&')
}

function parseXml(xml) {
  const document = { documentElement: null, childNodes: [] }
  const stack = [{ tagName: '#document', childNodes: document.childNodes, nodeType: 9 }]
  const tag = /<(\/?)([A-Za-z_][\w:.-]*)((?:\s+[\w:.-]+\s*=\s*"[^"]*")*)\s*(\/?)>|<!\[CDATA\[([\s\S]*?)\]\]>|<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!DOCTYPE[^>]*>|([^<]+)/g
  let match
  while ((match = tag.exec(xml))) {
    const [, closing, name, , selfClosing, cdata, text] = match
    const parent = stack[stack.length - 1]
    if (text !== undefined || cdata !== undefined) {
      const content = text ?? cdata
      if (content.trim() === '') continue
      parent.childNodes.push({ nodeType: 3, textContent: decodeEntities(content) })
      continue
    }
    if (!name) continue
    if (closing) {
      stack.pop()
      continue
    }
    const node = { tagName: name, nodeType: 1, childNodes: [], textContent: '' }
    parent.childNodes.push(node)
    if (!selfClosing) stack.push(node)
  }
  const finish = (node) => {
    if (node.nodeType === 1) {
      for (const child of node.childNodes) finish(child)
      node.textContent = node.childNodes.map((child) => child.textContent).join('')
    }
  }
  for (const child of document.childNodes) finish(child)
  return document
}

function collect(node, tagName, out = []) {
  if (node.nodeType === 1 && node.tagName === tagName) out.push(node)
  for (const child of node.childNodes || []) collect(child, tagName, out)
  return out
}

setXmlParser({
  parseFromString(xml) {
    const document = parseXml(xml)
    return {
      querySelector(selector) {
        const [parentTag, childTag] = selector.split('>').map((part) => part.trim())
        const scope = parentTag === 'plist' ? collect(document, 'plist') : []
        const pool = scope.length ? scope : [document]
        for (const node of pool) {
          const found = collect(node, childTag || parentTag)
          if (found.length) return found[0]
        }
        return null
      },
    }
  },
})

const BAG = `<?xml version="1.0" encoding="UTF-8"?>
<Document xmlns="http://www.apple.com/itms/">
<Protocol>
<plist version="1.0"><dict>
<key>authenticateAccount</key>
<string>https://buy.itunes.apple.com/WebObjects/MZFinance.woa/wa/authenticate</string>
</dict></plist>
</Protocol>
</Document>`

const AUTH_OK = `<?xml version="1.0" encoding="UTF-8" standalone="no"?>
<plist version="1.0"><dict>
<key>dsPersonId</key><string>1234567</string>
<key>passwordToken</key><string>token-abc</string>
<key>accountInfo</key><dict>
  <key>appleId</key><string>user@example.com</string>
  <key>address</key><dict><key>firstName</key><string>Roye</string><key>countryCode</key><string>CN</string></dict>
</dict>
</dict></plist>`

function plistFailure(code, message) {
  return `<?xml version="1.0" encoding="UTF-8" standalone="no"?>
<plist version="1.0"><dict>
<key>failureType</key><string>${code}</string>
<key>customerMessage</key><string>${message}</string>
</dict></plist>`
}

/** Replies shaped exactly like the Worker's /apple/proxy JSON envelope. */
function proxyReply(body, { status = 200, headers = {}, finalUrl = 'https://auth.itunes.apple.com/' } = {}) {
  return Response.json({
    status,
    headers,
    body: Buffer.from(body).toString('base64'),
    finalUrl,
  })
}

function stubFetch(t, handler) {
  const calls = []
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const payload = JSON.parse(init.body)
    calls.push(payload)
    return handler(payload, calls.length)
  })
  return calls
}

function noDocument(t) {
  globalThis.document = {
    body: { append() {} },
    getElementById: () => null,
    createElement: () => ({ set textContent(_v) {}, setAttribute() {}, append() {}, remove() {} }),
  }
  t.after(() => { delete globalThis.document })
}

test('the auth endpoint is normalised to a trailing slash before the request', async (t) => {
  noDocument(t)
  // Apple answers the bare path with a 301 that carries no Location, so the
  // request must never leave for it in the first place.
  const calls = stubFetch(t, (payload) => {
    if (payload.method === 'GET') return proxyReply(BAG)
    return proxyReply(AUTH_OK)
  })

  const store = new Store()
  const result = await store.authenticate('user@example.com', 'secret', '')

  assert.equal(result._state, 'success')
  assert.equal(result.dsPersonId, '1234567')
  assert.equal(result.region, 'CN')
  assert.equal(calls.length, 2)
  // The bag points at the buy host's authenticate action; the bug was sending
  // it without the trailing slash Apple requires.
  assert.match(
    calls[1].url,
    /^https:\/\/buy\.itunes\.apple\.com\/WebObjects\/MZFinance\.woa\/wa\/authenticate\/\?guid=/,
  )
  // Only the exact bytes are signed; the Worker does that, not the browser.
  assert.equal(calls[1].sapSignature, true)
  assert.equal(calls[1].headers['X-Apple-ActionSignature'], undefined)
})

test('a redirect with no Location is a readable failure, not a replay loop', async (t) => {
  noDocument(t)
  let authAttempts = 0
  stubFetch(t, (payload) => {
    if (payload.method === 'GET') return proxyReply(buildPlist({ authenticateAccount: 'https://auth.itunes.apple.com/auth/v1/native' }))
    authAttempts += 1
    return proxyReply('', { status: 301, headers: {} })
  })

  const store = new Store()
  const result = await store.authenticate('user@example.com', 'secret', '')

  assert.equal(result._state, 'failure')
  assert.equal(result.failureType, 'RedirectError')
  // It used to loop four times against the same URL before guessing.
  assert.equal(authAttempts, 1)
  assert.match(result.customerMessage, /缺少 Location.*HTTP 301/)
  assert.doesNotMatch(result.customerMessage, /。$/)
})

test('a redirect to an approved Apple host is followed once with the new URL', async (t) => {
  noDocument(t)
  const calls = stubFetch(t, (payload) => {
    if (payload.method === 'GET') return proxyReply(BAG)
    if (calls.length === 2) {
      return proxyReply('', {
        status: 302,
        headers: { 'X-Apple-Store-Front': '143444-2,29', location: 'https://p71-buy.itunes.apple.com/WebObjects/MZFinance.woa/wa/authenticate/' },
      })
    }
    return proxyReply(buildPlist({ dsPersonId: '123', passwordToken: 'mock-token' }))
  })

  const store = new Store()
  const result = await store.authenticate('user@example.com', 'secret', '')

  assert.equal(result._state, 'success')
  assert.equal(calls.length, 3)
  assert.match(calls[2].url, /^https:\/\/p71-buy\.itunes\.apple\.com\/WebObjects\/MZFinance\.woa\/wa\/authenticate\/\?guid=/)
  // A pod redirect also tells us which store pod to use later.
  assert.equal(store.pod, '71')
  assert.equal(result.region, 'GB')
  assert.equal(calls[2].body, calls[1].body)
  assert.equal(calls[2].sapSignature, true)
  await store.ensureLicense('123', '1', result)
  assert.match(calls[3].url, /^https:\/\/p71-buy\.itunes\.apple\.com\//)
  assert.equal(calls[3].headers['X-Apple-Store-Front'], '143444-2,29')
})

test('code submission stays on the endpoint that issued the challenge', async (t) => {
  noDocument(t)
  const target = 'https://p71-buy.itunes.apple.com/WebObjects/MZFinance.woa/wa/authenticate/'
  const calls = stubFetch(t, (payload) => {
    if (payload.method === 'GET') return proxyReply(BAG)
    if (!payload.url.startsWith(target)) return proxyReply('', {
      status: 302,
      headers: { location: target, 'X-Apple-Store-Front': '143444-2,29' },
    })
    const body = parsePlist(Buffer.from(payload.body, 'base64').toString())
    if (body.attempt === '4') return proxyReply(plistFailure('-1006', 'Enter the verification code'))
    return proxyReply(buildPlist({ dsPersonId: '123', passwordToken: 'mock-token' }))
  })
  const store = new Store()
  await store.authenticate('mock@example.com', 'synthetic')
  const result = await store.authenticate('mock@example.com', 'synthetic', '123456')
  assert.equal(result._state, 'success')
  assert.equal(result.region, 'GB')
  assert.deepEqual(calls.map(call => call.method), ['GET', 'POST', 'POST', 'POST'])
  assert.equal(calls[3].url, calls[2].url)
  assert.equal(calls[3].sapSignature, true)
})

test('a redirect away from Apple is refused instead of being followed', async (t) => {
  noDocument(t)
  const calls = stubFetch(t, (payload) => {
    if (payload.method === 'GET') return proxyReply(BAG)
    return proxyReply('', { status: 302, headers: { location: 'https://evil.example/steal' } })
  })

  const store = new Store()
  const result = await store.authenticate('user@example.com', 'secret', '')

  assert.equal(result._state, 'failure')
  assert.equal(result.failureType, 'RedirectError')
  assert.equal(calls.length, 2)
})

test('the password step sends attempt 4 and the code step sends attempt 2', async (t) => {
  noDocument(t)
  const calls = stubFetch(t, (payload) => {
    if (payload.method === 'GET') return proxyReply(BAG)
    return proxyReply(plistFailure('-5000', 'Check the account information you entered and try again.'))
  })

  const store = new Store()
  await store.authenticate('user@example.com', 'secret', '')
  await store.authenticate('user@example.com', 'secret', '123456')

  const bodies = calls.filter((c) => c.method === 'POST').map((c) => Buffer.from(c.body, 'base64').toString())
  assert.ok(bodies.length >= 3)
  const passwordBody = bodies[1]
  const codeBody = bodies[bodies.length - 1]
  assert.match(passwordBody, /<key>attempt<\/key><string>4<\/string>/)
  assert.match(codeBody, /<key>attempt<\/key><string>2<\/string>/)
  // The verification code is appended to the password, which is how Apple
  // expects the second step to carry it.
  assert.match(codeBody, /<key>password<\/key><string>secret123456<\/string>/)
})

test('a wrong password is reported as credentials, never as a code prompt', async (t) => {
  noDocument(t)
  const calls = stubFetch(t, (payload) => {
    if (payload.method === 'GET') return proxyReply(BAG)
    return proxyReply(plistFailure('-5000', 'Check the account information you entered and try again.'))
  })

  const store = new Store()
  const result = await store.authenticate('user@example.com', 'wrong', '')

  assert.equal(result._state, 'failure')
  // The first sign-in is replayed once: Apple returns -5000 for a correct
  // password on the very first attempt.
  assert.equal(calls.filter((c) => c.method === 'POST').length, 2)
  assert.equal(result.needsMfa, false)
  assert.match(result.customerMessage, /密码不正确/)
  assert.doesNotMatch(result.customerMessage, /验证码/)
})

test('a real verification challenge asks for the code instead of retrying', async (t) => {
  noDocument(t)
  const calls = stubFetch(t, (payload) => {
    if (payload.method === 'GET') return proxyReply(BAG)
    return proxyReply(plistFailure('-1006', 'Enter the verification code sent to your devices.'))
  })

  const store = new Store()
  const result = await store.authenticate('user@example.com', 'secret', '')

  assert.equal(result._state, 'failure')
  assert.equal(result.needsMfa, true)
  assert.equal(calls.filter((c) => c.method === 'POST').length, 1)
  assert.match(result.customerMessage, /验证码/)
})

test('a failing bag falls back to the native host instead of crashing', async (t) => {
  noDocument(t)
  const calls = stubFetch(t, (payload) => {
    if (payload.method === 'GET') throw new TypeError('network down')
    return proxyReply(AUTH_OK)
  })

  const store = new Store()
  const result = await store.authenticate('user@example.com', 'secret', '')

  assert.equal(result._state, 'success')
  assert.match(calls[calls.length - 1].url, /^https:\/\/auth\.itunes\.apple\.com\/auth\/v1\/native\/fast\/\?guid=/)
})

test('a bag answer that omits authenticateAccount does not crash the login', async (t) => {
  noDocument(t)
  const calls = stubFetch(t, (payload) => {
    if (payload.method === 'GET') return proxyReply('<plist version="1.0"><dict><key>other</key><string>x</string></dict></plist>')
    return proxyReply(AUTH_OK)
  })

  const store = new Store()
  const result = await store.authenticate('user@example.com', 'secret', '')
  assert.equal(result._state, 'success')
  assert.match(calls[calls.length - 1].url, /native\/fast\/\?guid=/)
})

test('cancelling the login stops it before any request is sent', async (t) => {
  noDocument(t)
  const calls = stubFetch(t, () => proxyReply(AUTH_OK))
  const controller = new AbortController()
  controller.abort()

  const store = new Store()
  await assert.rejects(
    store.authenticate('user@example.com', 'secret', '', { signal: controller.signal }),
    { name: 'AbortError' },
  )
  assert.equal(calls.length, 0)
})

test('store calls follow the pod and carry the account storefront and token', async (t) => {
  noDocument(t)
  const calls = stubFetch(t, (payload) => {
    if (payload.method === 'GET') {
      return proxyReply(BAG, { headers: { pod: '28' } })
    }
    return proxyReply(`<plist version="1.0"><dict><key>songList</key><array/></dict></plist>`)
  })

  const store = new Store()
  await store.authenticate('user@example.com', 'secret', '')
  assert.equal(store.pod, '28')

  await store.ensureLicense('284882215', '1.2', {
    dsPersonId: '1234567',
    passwordToken: 'token-abc',
    region: 'CN',
  })

  const storeCall = calls.filter((c) => c.method === 'POST').pop()
  assert.match(storeCall.url, /^https:\/\/p28-buy\.itunes\.apple\.com\/WebObjects\/MZFinance\.woa\/wa\/buyProduct\?guid=/)
  assert.equal(storeCall.headers['X-Dsid'], '1234567')
  assert.equal(storeCall.headers['iCloud-DSID'], '1234567')
  assert.equal(storeCall.headers['X-Token'], 'token-abc')
  assert.equal(storeCall.headers['X-Apple-Store-Front'], '143465-19,29')
})

test('the download request carries the fields Apple expects', async (t) => {
  noDocument(t)
  const calls = stubFetch(t, () => proxyReply(`<plist version="1.0"><dict><key>songList</key><array/></dict></plist>`))
  const store = new Store()
  await store.downloadProduct('284882215', '893559076', { dsPersonId: '1', passwordToken: 't', region: 'US' })

  const body = Buffer.from(calls[0].body, 'base64').toString()
  assert.match(body, /<key>salableAdamId<\/key><integer>284882215<\/integer>/)
  assert.match(body, /<key>serialNumber<\/key><string>0<\/string>/)
  assert.match(body, /<key>externalVersionId<\/key><string>893559076<\/string>/)
  assert.match(body, /<key>creditDisplay<\/key><string><\/string>/)
})

test('storefront headers cover the shortlist and degrade safely', () => {
  assert.equal(storefrontHeader('CN'), '143465-19,29')
  assert.equal(storefrontHeader('us'), '143441-1,29')
  assert.equal(storefrontHeader('UK'), '143444-2,29')
  // An unmapped country still resolves through the numeric storefront table.
  assert.equal(storefrontHeader('JP'), '143462-9,29')
  assert.equal(storefrontHeader('143441'), '143441-1,29')
  assert.equal(storefrontHeader('ZZ'), null)
  assert.equal(storefrontHeader(''), null)
})

test('plist dicts pair each key with the very next element', () => {
  // A stray element must not shift every following key onto the wrong value.
  const stray = `<plist version="1.0"><dict><key>a</key><string>1</string><key>b</key><string>2</string><key>c</key><string>3</string></dict></plist>`
  assert.deepEqual(parsePlist(stray), { a: '1', b: '2', c: '3' })

  const nested = parsePlist(`<plist version="1.0"><dict>
    <key>songList</key><array><dict><key>URL</key><string>https://x/y.ipa</string><key>metadata</key><dict><key>itemId</key><integer>42</integer></dict></dict></array>
    <key>failureType</key><string>2034</string>
  </dict></plist>`)
  assert.equal(nested.songList[0].URL, 'https://x/y.ipa')
  assert.equal(nested.songList[0].metadata.itemId, 42)
  assert.equal(nested.failureType, '2034')
})

test('building a plist round-trips through the parser', () => {
  const xml = buildPlist({ appleId: 'a@b.c', attempt: '4', password: 'p&w<x>' })
  assert.deepEqual(parsePlist(xml), { appleId: 'a@b.c', attempt: '4', password: 'p&w<x>' })
})

test('a rejected top-level bag URL does not mask an approved nested URL', async (t) => {
  noDocument(t)
  const calls = stubFetch(t, (payload) => payload.method === 'GET'
    ? proxyReply(buildPlist({
      authenticateAccount: 'https://auth.itunes.apple.com.example.test/',
      urlBag: { authenticateAccount: 'https://p71-buy.itunes.apple.com/WebObjects/MZFinance.woa/wa/authenticate' },
    }))
    : proxyReply(AUTH_OK))
  const result = await new Store().authenticate('user@example.com', 'mock-password', '')
  assert.equal(result._state, 'success')
  assert.equal(new URL(calls[1].url).hostname, 'p71-buy.itunes.apple.com')
})

test('legacy HTTP 301 without Location falls back once and reports both failures', async (t) => {
  noDocument(t)
  const calls = stubFetch(t, (payload) => payload.method === 'GET'
    ? proxyReply(BAG)
    : proxyReply('', { status: 301 }))
  const result = await new Store().authenticate('user@example.com', 'mock-password', '')
  assert.equal(calls.length, 3)
  assert.equal(new URL(calls[2].url).hostname, 'auth.itunes.apple.com')
  assert.equal(calls[2].body, calls[1].body)
  assert.equal(result.failureType, 'RedirectError')
  assert.match(result.customerMessage, /旧版登录端点返回 HTTP 301，缺少 Location.*重定向缺少 Location（HTTP 301）/)
})

test('redirect loops are stopped before submitting to the same URL again', async (t) => {
  noDocument(t)
  const calls = stubFetch(t, (payload) => {
    if (payload.method === 'GET') return proxyReply(BAG)
    return proxyReply('', { status: 302, headers: { location: calls.length === 2 ? '?hop=1' : calls[1].url }, finalUrl: payload.url })
  })
  const result = await new Store().authenticate('user@example.com', 'mock-password', '')
  assert.equal(calls.length, 3)
  assert.match(result.customerMessage, /重定向出现循环.*HTTP 302/)
})

test('failed native fallback reports missing bag and empty response', async (t) => {
  noDocument(t)
  stubFetch(t, (payload) => payload.method === 'GET'
    ? proxyReply(buildPlist({}))
    : proxyReply('', { status: 204 }))
  const result = await new Store().authenticate('user@example.com', 'mock-password', '')
  assert.match(result.customerMessage, /缺少 authenticateAccount.*响应为空（HTTP 204）/)
})

test('Configurator challenge is only inferred before a code was submitted', async (t) => {
  noDocument(t)
  stubFetch(t, (payload) => payload.method === 'GET'
    ? proxyReply(BAG)
    : proxyReply(buildPlist({ customerMessage: 'MZFinance.BadLogin.Configurator.message' })))
  const store = new Store()
  assert.equal((await store.authenticate('user@example.com', 'secret')).needsMfa, true)
  assert.equal((await store.authenticate('user@example.com', 'secret', '123456')).loginState, 'code_rejected')
})

for (const [label, challenge] of [
  ['top-level Configurator marker', { customerMessage: 'MZFinance.BadLogin.Configurator_message' }],
  ['nested Configurator marker', {
    customerMessage: '',
    dialog: { message: 'Apple: mzfinance.badlogin.configurator_message.' },
  }],
  ['Configurator metrics marker', { metrics: { messageCode: 'MZFinance.BadLogin.Configurator_message' } }],
  ...[-1006, -1007, -22938, -20101].map((failureType) => [String(failureType), { failureType }]),
]) {
  test(`sign-in opens the code step for ${label}`, async (t) => {
    noDocument(t)
    const calls = stubFetch(t, (payload) => {
      if (payload.method === 'GET') return proxyReply(BAG)
      const body = parsePlist(Buffer.from(payload.body, 'base64').toString())
      return body.attempt === '4' ? proxyReply(buildPlist(challenge)) : proxyReply(AUTH_OK)
    })
    const options = { store: new Store(), password: 'mock-password' }
    const first = await submitLogin({ ...initialLoginState(), email: 'user@example.com' }, options)
    assert.equal(first.step, 'code')
    assert.equal(calls.length, 2)
    assert.equal(calls[1].sapSignature, true)
    assert.equal(parsePlist(Buffer.from(calls[1].body, 'base64').toString()).password, 'mock-password')

    const second = await submitLogin(first, { ...options, code: '123456' })
    assert.equal(second.step, 'done')
    assert.equal(calls.length, 3)
    assert.equal(calls[2].sapSignature, true)
    assert.equal(calls[2].url, calls[1].url)
    const passwordRequest = parsePlist(Buffer.from(calls[1].body, 'base64').toString())
    const codeRequest = parsePlist(Buffer.from(calls[2].body, 'base64').toString())
    assert.equal(codeRequest.guid, passwordRequest.guid)
    assert.equal(codeRequest.password, 'mock-password123456')
  })
}

test('an empty download dictionary is an unknown download failure, not a purchase verdict', async (t) => {
  noDocument(t)
  stubFetch(t, () => proxyReply(buildPlist({})))
  const result = await new Store().downloadProduct('123', undefined, {})
  assert.equal(result._state, 'failure')
  assert.match(result.customerMessage, /songList/)
})

test('5002 only becomes a missing license when Apple gives an ownership reason', async (t) => {
  noDocument(t)
  const replies = [
    { failureType: '5002', songList: [] },
    { failureType: '5002', customerMessage: 'Redownload unavailable with this Apple account' },
    { failureType: '5002', customerMessage: 'Redownload unavailable with this Apple account in this storefront' },
  ]
  stubFetch(t, () => proxyReply(buildPlist(replies.shift())))
  const store = new Store()
  for (const expected of ['5002', '9610', '5002']) {
    const result = await store.downloadProduct('123', undefined, {})
    assert.equal(result._state, 'failure')
    assert.equal(result.failureType, expected)
  }
})

for (const [candidate, expected] of [
  ['https://auth.itunes.apple.com/auth/v1/native', 'https://auth.itunes.apple.com/auth/v1/native/fast/'],
  ['/auth/v1/native', 'https://auth.itunes.apple.com/auth/v1/native/fast/'],
  ['auth/v1/native?channel=a%26b', 'https://auth.itunes.apple.com/auth/v1/native/fast/?channel=a%26b'],
  ['https://auth.itunes.apple.com/custom?guid=bag-guid', 'https://auth.itunes.apple.com/custom?guid=bag-guid'],
  ['/WebObjects/MZFinance.woa/wa/authenticate', 'https://buy.itunes.apple.com/WebObjects/MZFinance.woa/wa/authenticate/'],
  ['https://p71-buy.itunes.apple.com/WebObjects/MZFinance.woa/wa/authenticate?channel=store',
    'https://p71-buy.itunes.apple.com/WebObjects/MZFinance.woa/wa/authenticate/?channel=store'],
]) {
  test(`bag authentication URL: ${candidate}`, async (t) => {
    noDocument(t)
    const calls = stubFetch(t, (payload) => payload.method === 'GET'
      ? proxyReply(buildPlist({ authenticateAccount: candidate }))
      : proxyReply(AUTH_OK))
    const store = new Store()
    assert.equal((await store.authenticate('user@example.com', 'mock-password', ''))._state, 'success')
    const url = new URL(expected)
    url.searchParams.set('guid', store.guid)
    assert.equal(calls[1].url, url.href)
  })
}

for (const outcome of ['success', 'challenge', 'code 404', '404']) {
  test(`bag authentication HTTP 404 falls back once: ${outcome}`, async (t) => {
    noDocument(t)
    const calls = stubFetch(t, (payload) => {
      if (payload.method === 'GET') return proxyReply(BAG)
      if (calls.length === 2 || outcome === '404') return proxyReply('mock-password', { status: 404 })
      if (calls.length === 4 && outcome === 'code 404') return proxyReply('', { status: 404 })
      if (calls.length === 3 && ['challenge', 'code 404'].includes(outcome)) {
        return proxyReply(buildPlist({ customerMessage: 'MZFinance.BadLogin.Configurator_message' }))
      }
      return proxyReply(AUTH_OK)
    })
    const store = new Store()
    const passwordStep = store.authenticate('user@example.com', 'mock-password', '')
    if (outcome === '404') {
      await assert.rejects(passwordStep, (error) => {
        assert.match(error.message, /bag.*HTTP 404.*商店登录主机.*密码验证.*HTTP 404.*原生登录主机/)
        assert.doesNotMatch(error.message, /mock-password/)
        return true
      })
    } else {
      const result = await passwordStep
      if (['challenge', 'code 404'].includes(outcome)) assert.equal(store.authChallenge.endpoint, calls[2].url)
      else assert.equal(result._state, 'success')
    }
    assert.equal(calls.length, 3)
    assert.equal(calls[1].body, calls[2].body)
    assert.equal(calls[2].url, `https://auth.itunes.apple.com/auth/v1/native/fast/?guid=${store.guid}`)
    if (['challenge', 'code 404'].includes(outcome)) {
      const codeStep = store.authenticate('user@example.com', 'mock-password', '123456')
      if (outcome === 'code 404') {
        await assert.rejects(codeStep, /验证码验证请求失败（HTTP 404），目标：原生登录主机/)
      } else {
        assert.equal((await codeStep)._state, 'success')
      }
      assert.equal(calls.length, 4)
      assert.equal(calls[3].url, calls[2].url)
    }
  })
}

for (const [label, response, step, diagnostic] of [
  ['success', () => proxyReply(AUTH_OK), 'done', /^$/],
  ['404', () => proxyReply('', { status: 404 }), 'failed', /密码步骤.*HTTP 404.*原生登录主机/],
  ['challenge', () => proxyReply(buildPlist({ failureType: -1006 })), 'code', /密码步骤.*HTTP 200.*Apple -1006.*mfa/],
  ['refusal', () => proxyReply(buildPlist({ failureType: -5000 })), 'failed', /密码步骤.*HTTP 200.*Apple -5000.*credentials/],
  ['parse failure', () => proxyReply('invalid plist'), 'failed', /密码步骤.*HTTP 200.*ParseError/],
  ['tokens on forbidden response', () => proxyReply(AUTH_OK, { status: 403 }), 'failed', /密码步骤.*HTTP 403.*auth/],
  ['rate limit', () => proxyReply('', { status: 429, headers: { 'retry-after': '120' } }), 'failed', /密码步骤.*HTTP 429.*rate_limit/],
  ['timeout', () => Response.json({}, { status: 504 }), 'failed', /密码步骤.*HTTP 504.*timeout/],
  ['proxy response malformed', () => Response.json({}), 'failed', /密码步骤.*HTTP 200.*parse/],
  ['network', () => { throw new TypeError('mock-password') }, 'failed', /密码步骤.*HTTP —.*network/],
]) {
  test(`Settings password flow after a relative bag endpoint returns 404: ${label}`, async (t) => {
    noDocument(t)
    const calls = stubFetch(t, (payload, count) => {
      if (count === 1) return proxyReply(buildPlist({
        urlBag: { authenticateAccount: '/WebObjects/MZFinance.woa/wa/authenticate?guid=stale&channel=store' },
      }))
      if (count === 2) return proxyReply('', { status: 404 })
      return response()
    })
    const store = new Store()
    const result = await submitLogin({ ...initialLoginState(), email: 'mock@example.test' }, {
      store, password: 'mock-password',
    })
    assert.equal(result.step, step)
    assert.equal(result.submitting, false)
    const currentDiagnostic = step === 'code' ? result.challengeDiagnostic : result.diagnostic
    assert.match(currentDiagnostic, diagnostic)
    assert.doesNotMatch(currentDiagnostic, /mock-password|mock@example/)
    assert.equal(new URL(calls[1].url).hostname, 'buy.itunes.apple.com')
    assert.equal(new URL(calls[1].url).searchParams.get('channel'), 'store')
    for (const call of calls.slice(1)) {
      const fields = parsePlist(Buffer.from(call.body, 'base64').toString())
      assert.equal(fields.attempt, '4')
      assert.equal(fields.guid, new URL(call.url).searchParams.get('guid'))
      assert.equal(call.sapSignature, true)
      assert.equal(call.headers['Content-Type'], 'application/x-apple-plist')
    }
    assert.equal(new URL(calls[2].url).pathname, '/auth/v1/native/fast/')
    if (step === 'failed') assert.match(result.error, /bag.*HTTP 404/)
  })
}

test('a site proxy 404 on discovery is surfaced without posting the password', async (t) => {
  noDocument(t)
  const calls = stubFetch(t, () => new Response(null, { status: 404 }))
  const result = await submitLogin({ ...initialLoginState(), email: 'mock@example.test' }, {
    password: 'mock-password',
  })
  assert.equal(result.step, 'failed')
  assert.match(result.diagnostic, /HTTP 404.*bag 服务.*站点代理/)
  assert.equal(calls.length, 1)
})

test('password-step clicks ignore event-shaped codes and send the original password', async (t) => {
  noDocument(t)
  const calls = stubFetch(t, (_, count) => count === 1 ? proxyReply('') : proxyReply(AUTH_OK))
  const result = await submitLogin({ ...initialLoginState(), email: 'mock@example.test' }, {
    password: 'mock-password',
    code: { type: 'click', toString: () => assert.fail('click event was coerced to a code') },
  })
  assert.equal(result.step, 'done')
  const fields = parsePlist(Buffer.from(calls[1].body, 'base64').toString())
  assert.equal(fields.attempt, '4')
  assert.equal(fields.password, 'mock-password')
})

test('a stuck signed proxy response body surfaces a classified password timeout', { timeout: 1000 }, async (t) => {
  noDocument(t)
  const schedule = globalThis.setTimeout
  t.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) =>
    schedule(callback, delay > 70_000 ? 5 : delay, ...args))
  const body = new ReadableStream({})
  const calls = stubFetch(t, (_, count) => count === 1 ? proxyReply('') : new Response(body))
  const result = await submitLogin({ ...initialLoginState(), email: 'mock@example.test' }, {
    password: 'mock-password',
  })
  assert.equal(result.step, 'failed')
  assert.equal(result.submitting, false)
  assert.match(result.error, /密码步骤.*超时.*timeout.*原生登录主机/)
  assert.equal(calls.length, 2)
})

test('SAP handshake timeouts retain their stage and classification in Settings', async (t) => {
  noDocument(t)
  const calls = stubFetch(t, (_, count) => count === 1 ? proxyReply('') : Response.json({
    error: 'sap unavailable', step: 'handshake', cause: 'timeout',
  }, { status: 502 }))
  const result = await submitLogin({ ...initialLoginState(), email: 'mock@example.test' }, {
    password: 'mock-password',
  })
  assert.equal(calls.length, 2)
  assert.equal(result.step, 'failed')
  assert.match(result.error, /密码步骤.*签名握手.*超时.*HTTP 502.*timeout/)
  assert.match(result.diagnostic, /handshake\/timeout/)
})

test('a bag fetch that never settles reports discovery timeout without sending credentials', { timeout: 1000 }, async (t) => {
  noDocument(t)
  const schedule = globalThis.setTimeout
  t.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) =>
    schedule(callback, delay <= 10_000 ? 5 : delay, ...args))
  const calls = stubFetch(t, () => new Promise(() => {}))
  const result = await submitLogin({ ...initialLoginState(), email: 'mock@example.test' }, {
    password: 'mock-password',
  })
  assert.equal(result.step, 'failed')
  assert.match(result.error, /密码步骤.*超时.*timeout.*bag 服务/)
  assert.deepEqual(calls.map(call => call.method), ['GET', 'GET', 'GET'])
})

test('login setup failures use the classified password error path', async (t) => {
  t.mock.method(globalThis.crypto, 'getRandomValues', () => { throw new Error('test setup error') })
  const result = await submitLogin({ ...initialLoginState(), email: 'mock@example.test' }, {
    password: 'mock-password',
  })
  assert.equal(result.submitting, false)
  assert.equal(result.step, 'failed')
  assert.match(result.error, /密码步骤.*unknown/)
  assert.doesNotMatch(result.error, /test setup error/)
})
