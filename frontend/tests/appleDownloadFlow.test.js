import assert from 'node:assert/strict'
import test from 'node:test'
import { registerHooks } from 'node:module'
import { setXmlParser } from '../utils/plist.js'

// Keep the real pipeline and proxy requests, with a stub for the WASM patcher.
const CDN_BYTES = new Uint8Array([1, 2, 3, 4])

const wasmStub = 'data:text/javascript,' + encodeURIComponent(`
  export default async function init() {}
  export function applyPatch(bytes) { return bytes }
  export function inspect() { return { bundle_id: 'test.app', bundle_short_version: '1.0' } }
`)
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'https://example.test/wasm/ipa_wasm.js') {
      return { shortCircuit: true, url: wasmStub }
    }
    return next(specifier, context)
  },
})

globalThis.window = {
  location: { origin: 'https://example.test' },
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (id) => clearTimeout(id),
  open: () => {},
}
globalThis.location = globalThis.window.location
globalThis.document = {
  body: { append() {} },
  getElementById: () => null,
  createElement: () => ({ set textContent(_v) {}, remove() {} }),
  visibilityState: 'visible',
  addEventListener: () => {},
  removeEventListener: () => {},
}

// A minimal XML reader for plist.js under Node.
setXmlParser({
  parseFromString(xml) {
    const document = { childNodes: [] }
    const stack = [{ tagName: '#document', childNodes: document.childNodes, nodeType: 9 }]
    const tag = /<(\/?)([A-Za-z_][\w:.-]*)((?:\s+[\w:.-]+\s*=\s*"[^"]*")*)\s*(\/?)>|<!\[CDATA\[([\s\S]*?)\]\]>|<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!DOCTYPE[^>]*>|([^<]+)/g
    let match
    while ((match = tag.exec(xml))) {
      const [, closing, name, , selfClosing, cdata, text] = match
      const parent = stack[stack.length - 1]
      if (text !== undefined || cdata !== undefined) {
        const content = text ?? cdata
        if (content.trim() === '') continue
        parent.childNodes.push({ nodeType: 3, textContent: content })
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
    const collect = (node, name, out = []) => {
      if (node.nodeType === 1 && node.tagName === name) out.push(node)
      for (const child of node.childNodes || []) collect(child, name, out)
      return out
    }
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

const { runPipeline } = await import('../utils/ipaPipeline.js')
const { classifyPurchaseStatus } = await import('../utils/purchaseStatus.js')

const BAG = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>authenticateAccount</key>
<string>https://buy.itunes.apple.com/WebObjects/MZFinance.woa/wa/authenticate</string>
</dict></plist>`

const AUTH_OK = `<plist version="1.0"><dict>
<key>dsPersonId</key><string>1234567</string>
<key>passwordToken</key><string>token-new</string>
<key>accountInfo</key><dict><key>address</key><dict><key>countryCode</key><string>CN</string></dict></dict>
</dict></plist>`

const DOWNLOAD_OK = `<plist version="1.0"><dict><key>songList</key><array><dict>
<key>URL</key><string>https://cdn.example/app.ipa</string>
<key>metadata</key><dict><key>bundleId</key><string>com.example.app</string></dict>
</dict></array></dict></plist>`

const NOT_PURCHASED = `<plist version="1.0"><dict>
<key>failureType</key><string>9610</string>
<key>customerMessage</key><string>The Redownload is not available for this Apple Account.</string>
</dict></plist>`

const LICENSE_OK = `<plist version="1.0"><dict>
<key>jingleDocType</key><string>purchaseSuccess</string>
</dict></plist>`

const MFA_CHALLENGE = `<plist version="1.0"><dict>
<key>failureType</key><string>-1006</string>
<key>customerMessage</key><string>Enter the verification code sent to your devices.</string>
</dict></plist>`

const REQUIREMENT = `<plist version="1.0"><dict><key>dialog</key><dict>
<key>explanation</key><string>This app requires a price confirmation before purchase.</string>
</dict>
</dict></plist>`

/**
 * Fetch stub that answers Apple sign-in, bag, buyProduct and
 * downloadProduct, records every POST in order, and serves a tiny CDN reply so
 * a successful download reaches the stage where it stops on purpose.
 */
function stubApple(t, plan) {
  const calls = []
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input)
    if (url.startsWith('/apple/cdn') || url.startsWith('https://cdn.example')) {
      return new Response(CDN_BYTES, {
        status: 200,
        headers: { 'content-length': String(CDN_BYTES.byteLength) },
      })
    }
    if (url === '/r2/upload-init') {
      return Response.json({ assetId: 'asset', key: 'key', uploadId: 'upload', partSize: CDN_BYTES.length, partCount: 1 })
    }
    if (url === '/r2/upload-part/upload/1') return Response.json({ etag: 'etag' })
    if (url === '/r2/upload-complete') return Response.json({ size: CDN_BYTES.length })
    const payload = JSON.parse(init.body)
    const body = payload.body ? Buffer.from(payload.body, 'base64').toString() : ''
    const answer = plan({ payload, body, calls })
    calls.push({ kind: answer.kind, url: payload.url, body })
    const reply = (plist) => Response.json({
      status: 200,
      headers: {},
      body: Buffer.from(plist).toString('base64'),
      finalUrl: payload.url,
    })
    return reply(answer.plist)
  }
  t.after(() => { delete globalThis.fetch })
  return calls
}

/** Classify a sign-in POST by its `attempt` field. */
function attemptOf(body) {
  const match = /<key>attempt<\/key><string>(\d)<\/string>/.exec(body)
  return match ? match[1] : ''
}

function kindOf(url, body) {
  if (url.includes('bag.xml')) return 'bag'
  if (url.includes('authenticate')) return attemptOf(body) === '2' ? 'auth-code' : 'auth-password'
  if (url.includes('buyProduct')) return 'buy'
  if (url.includes('volumeStoreDownloadProduct')) return 'download'
  return 'other'
}

const STAGES = []
function onStage(entry) {
  STAGES.push(entry)
}

// ---------------------------------------------------------------------------
// 8. Already purchased with a live session: no sign-in, no code, no purchase.
// ---------------------------------------------------------------------------

test('an already purchased app with a live session never signs in or buys', async (t) => {
  const calls = stubApple(t, ({ payload }) => {
    if (payload.url.includes('bag.xml')) return { kind: 'bag', plist: BAG }
    return { kind: kindOf(payload.url, ''), plist: DOWNLOAD_OK }
  })

  const authUpdates = []
  await runPipeline({
    email: 'user@example.com',
    applePassword: 'secret',
    appIdentifier: '414478124',
    savedAuth: { dsPersonId: '1234567', passwordToken: 'token-saved', region: 'CN' },
    onStage,
    onAuthUpdated: async (auth) => authUpdates.push(auth),
    onAuthRequired: () => assert.fail('no verification code should be needed'),
  })

  const kinds = calls.map((call) => call.kind)
  assert.deepEqual(kinds, ['download'])
  assert.equal(kinds.includes('auth-password'), false)
  assert.equal(kinds.includes('buy'), false)
  assert.deepEqual(authUpdates, [])
})

test('a live session answering "not purchased" goes straight to the licence, then downloads', async (t) => {
  const calls = stubApple(t, ({ payload, body }) => {
    const kind = kindOf(payload.url, body)
    if (kind === 'download') return { kind, plist: calls.some((c) => c.kind === 'buy') ? DOWNLOAD_OK : NOT_PURCHASED }
    return { kind, plist: '<plist version="1.0"><dict><key>status</key><integer>0</integer></dict></plist>' }
  })

  await runPipeline({
    email: 'user@example.com',
    applePassword: 'secret',
    appIdentifier: '414478124',
    savedAuth: { dsPersonId: '1234567', passwordToken: 'token-saved', region: 'CN' },
    onStage,
  })

  // download (not purchased) → buyProduct once → download again. No sign-in.
  assert.deepEqual(calls.map((call) => call.kind), ['download', 'buy', 'download'])
  assert.equal(calls.filter((call) => call.kind === 'buy').length, 1)
})

// ---------------------------------------------------------------------------
// 5. First login of a download answering with a challenge pauses there.
// ---------------------------------------------------------------------------

test('a download that needs a first login pauses for the code and resumes', async (t) => {
  const authSteps = []
  const calls = stubApple(t, ({ payload, body }) => {
    const kind = kindOf(payload.url, body)
    if (kind === 'bag') return { kind, plist: BAG }
    if (kind === 'auth-password') return { kind, plist: MFA_CHALLENGE }
    if (kind === 'auth-code') {
      authSteps.push(body)
      return { kind, plist: AUTH_OK }
    }
    return { kind, plist: DOWNLOAD_OK }
  })

  const prompts = []
  const updates = []
  const result = await runPipeline({
    email: 'user@example.com',
    applePassword: 'secret',
    appIdentifier: '414478124',
    savedAuth: null,
    onAuthUpdated: auth => updates.push(auth),
    onStage,
    onAuthRequired: async (info) => {
      prompts.push(info)
      return '123456'
    },
  })

  assert.equal(prompts.length, 1)
  assert.equal(prompts[0].reason, 'login')
  assert.equal(updates.length, 1)
  assert.ok(updates[0].passwordToken)
  assert.ok(result.itmsServicesUrl)
  assert.equal(calls.filter(call => call.kind === 'bag').length, 1)
  // Step one is attempt 4, step two is attempt 2 carrying the code.
  assert.equal(authSteps.length, 1)
  assert.match(authSteps[0], /<key>attempt<\/key><string>2<\/string>/)
  assert.match(authSteps[0], /123456/)
  assert.equal(calls.filter((call) => call.kind === 'auth-password').length, 1)
})

test('a challenge is only answered once: a second one fails instead of prompting again', async (t) => {
  const prompts = []
  const calls = stubApple(t, ({ payload, body }) => {
    const kind = kindOf(payload.url, body)
    if (kind === 'bag') return { kind, plist: BAG }
    if (kind === 'auth-password') return { kind, plist: MFA_CHALLENGE }
    if (kind === 'auth-code') return { kind, plist: AUTH_OK }
    if (!calls.some((call) => call.kind === 'download')) {
      return { kind, plist: '<plist><dict><key>failureType</key><integer>2042</integer></dict></plist>' }
    }
    return { kind, plist: kind === 'buy' ? MFA_CHALLENGE : NOT_PURCHASED }

  })

  const stages = []
  await assert.rejects(
    runPipeline({
      email: 'user@example.com',
      applePassword: 'secret',
      appIdentifier: '414478124',
      savedAuth: { dsPersonId: '1', passwordToken: 'dead', region: 'CN' },
      onStage: (entry) => stages.push(entry),
      // 2034/2042 recovery also answers with a challenge here.
      onAuthRequired: async (info) => {
        prompts.push(info)
        return '123456'
      },
    }),
    (err) => {
      assert.equal(err.stage, 'authorize')
      assert.match(err.message, /验证码/)
      return true
    },
  )
  // One prompt for the whole run, and the challenged purchase was submitted once.
  assert.equal(prompts.length, 1)
  assert.equal(calls.filter((call) => call.kind === 'buy').length, 1)
})

test('cancelling the code step stops the download without buying anything', async (t) => {
  const calls = stubApple(t, ({ payload, body }) => {
    const kind = kindOf(payload.url, body)
    if (kind === 'bag') return { kind, plist: BAG }
    if (kind === 'auth-password') return { kind, plist: MFA_CHALLENGE }
    return { kind, plist: DOWNLOAD_OK }
  })

  await assert.rejects(
    runPipeline({
      email: 'user@example.com',
      applePassword: 'secret',
      appIdentifier: '414478124',
      onAuthRequired: async () => '',
    }),
    (err) => {
      assert.equal(err.cancelled, true)
      return true
    },
  )
  assert.equal(calls.some((call) => call.kind === 'buy'), false)
})

// ---------------------------------------------------------------------------
// 6 / 7. Unpurchased apps: licence first, then the download; a challenge at
//        the purchase step uses the same second step and replays once.
// ---------------------------------------------------------------------------

test('an unpurchased app gets its licence once and then downloads', async (t) => {
  let refreshed = false
  const calls = stubApple(t, ({ payload, body }) => {
    const kind = kindOf(payload.url, body)
    if (kind === 'bag') return { kind, plist: BAG }
    if (kind === 'auth-password') return { kind, plist: AUTH_OK }
    if (kind === 'buy') return { kind, plist: LICENSE_OK }
    // The download only answers with a song list after the licence landed.
    if (calls.some((call) => call.kind === 'buy')) {
      refreshed = true
      return { kind, plist: DOWNLOAD_OK }
    }
    return { kind, plist: NOT_PURCHASED }
  })

  await runPipeline({
    email: 'user@example.com',
    applePassword: 'secret',
    appIdentifier: '414478124',
    savedAuth: null,
    onStage,
  })

  assert.equal(refreshed, true)
  // No stored token: one sign-in, one download, one licence, one replay. The
  // bag lookup is Apple's auth endpoint discovery, not an extra login.
  assert.deepEqual(calls.map((call) => call.kind), ['bag', 'auth-password', 'download', 'buy', 'download'])
  // The buy request keeps the fields Apple expects.
  const buy = calls.find((call) => call.kind === 'buy')
  assert.match(buy.body, /<key>salableAdamId<\/key><string>414478124<\/string>/)
  assert.match(buy.body, /<key>pricingParameters<\/key><string>STDQ<\/string>/)
})

for (const endpoint of ['buy', 'download']) {
  test(`${endpoint} MFA prompts once and replays with the refreshed session`, async (t) => {
    const calls = stubApple(t, ({ payload, body, calls }) => {
      const kind = kindOf(payload.url, body)
      if (kind === 'bag') return { kind, plist: BAG }
      if (kind === 'auth-code') return { kind, plist: AUTH_OK }
      if (kind === 'auth-password') return { kind, plist: MFA_CHALLENGE }
      const repeated = calls.some((call) => call.kind === kind)
      if (kind === endpoint && repeated) assert.equal(payload.headers['X-Token'], 'token-new')
      if (kind === endpoint && !repeated) {
        const plist = endpoint === 'buy'
          ? '<plist version="1.0"><dict><key>dialog</key><dict><key>verificationRequired</key><true/></dict></dict></plist>'
          : MFA_CHALLENGE
        return { kind, plist }
      }
      if (kind === 'buy') return { kind, plist: LICENSE_OK }
      return { kind, plist: endpoint === 'buy' && !repeated ? NOT_PURCHASED : DOWNLOAD_OK }
    })
    let prompts = 0
    const saved = []
    const result = await runPipeline({
      email: 'user@example.com',
      applePassword: 'synthetic',
      appIdentifier: '414478124',
      savedAuth: { dsPersonId: '1', passwordToken: 'stale', region: 'CN' },
      onAuthRequired: async ({ step }) => {
        assert.equal(step, 'code')
        prompts += 1
        return '000001'
      },
      onAuthUpdated: (session) => saved.push(session),
    })
    assert.equal(result.assetId, 'asset')
    assert.equal(prompts, 1)
    assert.equal(saved[0].passwordToken, 'token-new')
    assert.equal(calls.filter((call) => call.kind === endpoint).length, 2)
    assert.ok(calls.findIndex((call) => call.kind === 'auth-password') < calls.findIndex((call) => call.kind === 'auth-code'))
    assert.equal(calls.filter((call) => call.kind === 'auth-code').length, 1)
  })
}

for (const cancel of [false, true]) {
  test(`rejected purchase code ${cancel ? 'can be cancelled' : 'stops after three attempts'}`, async (t) => {
    const calls = stubApple(t, ({ payload, body }) => {
      const kind = kindOf(payload.url, body)
      return { kind, plist: { bag: BAG, download: NOT_PURCHASED }[kind] || MFA_CHALLENGE }
    })
    const prompts = []
    await assert.rejects(runPipeline({
      email: 'user@example.com',
      applePassword: 'synthetic',
      appIdentifier: '414478124',
      savedAuth: { dsPersonId: '1', passwordToken: 'stale', region: 'CN' },
      onAuthRequired: async ({ attempts, error }) => {
        prompts.push(attempts)
        if (attempts) assert.match(error, /再次要求验证码/)
        return cancel && attempts ? '' : '000001'
      },
      onAuthUpdated: () => assert.fail('a rejected code cannot update the session'),
    }), cancel ? { cancelled: true } : /验证已尝试 3 次/)
    assert.deepEqual(prompts, cancel ? [0, 1] : [0, 1, 2])
    assert.equal(calls.filter((call) => call.kind === 'buy').length, 1)
  })
}

// ---------------------------------------------------------------------------
// 9. Purchase failures, confirmation requirements and region mismatches never
//    loop the login or repeat the purchase.
// ---------------------------------------------------------------------------

test('a transient purchase failure is unknown, never "not purchased"', async () => {
  // A timeout or a 5xx says nothing about ownership: buying again would be a
  // second purchase on an unproven assumption.
  for (const result of [
    { code: 'timeout', network: true },
    { code: 'upstream', status: 502 },
    { status: 500, failureType: '' },
    { loginFailure: 'temporary' },
  ]) {
    assert.equal(classifyPurchaseStatus(result).state, 'unknown', JSON.stringify(result))
  }
  assert.equal(classifyPurchaseStatus({ _state: 'failure', failureType: '9610' }).state, 'not-purchased')
})

test('a purchase that needs confirmation is reported once and never repeated', async (t) => {
  const calls = stubApple(t, ({ payload, body }) => {
    const kind = kindOf(payload.url, body)
    if (kind === 'bag') return { kind, plist: BAG }
    if (kind === 'auth-password') return { kind, plist: AUTH_OK }
    if (kind === 'buy') return { kind, plist: REQUIREMENT }
    return { kind, plist: NOT_PURCHASED }
  })

  await assert.rejects(
    runPipeline({
      email: 'user@example.com',
      applePassword: 'secret',
      appIdentifier: '414478124',
      savedAuth: { dsPersonId: '1', passwordToken: 't', region: 'CN' },
      onStage,
    }),
    (err) => {
      // Not swallowed as a licence/mfa problem: the user sees Apple's reason
      // plus the next step, and no loops.
      assert.match(err.message, /price confirmation/)
      assert.match(err.message, /App Store/)
      return true
    },
  )
  assert.equal(calls.filter((call) => call.kind === 'buy').length, 1)
  assert.equal(calls.filter((call) => call.kind === 'auth-password').length, 0)
})

test('a region mismatch stops before any purchase or sign-in', async (t) => {
  const calls = stubApple(t, ({ payload, body }) => {
    const kind = kindOf(payload.url, body)
    if (kind === 'bag') return { kind, plist: BAG }
    if (kind === 'auth-password') return { kind, plist: AUTH_OK }
    return {
      kind,
      plist: `<plist version="1.0"><dict><key>failureType</key><string>2059</string><key>customerMessage</key><string>This app is not valid for use in the US store.</string></dict></plist>`,
    }
  })

  await assert.rejects(
    runPipeline({
      email: 'user@example.com',
      applePassword: 'secret',
      appIdentifier: '414478124',
      savedAuth: { dsPersonId: '1', passwordToken: 't', region: 'CN' },
      onStage,
    }),
    (err) => {
      assert.equal(err.purchaseState, 'unknown')
      assert.match(err.message, /区域|地区|商店/)
      return true
    },
  )
  assert.equal(calls.some((call) => call.kind === 'buy'), false)
  assert.equal(calls.some((call) => call.kind === 'auth-password'), false)
})

test('a dead stored session re-signs in once and replays the request once', async (t) => {
  let firstDownload = true
  const calls = stubApple(t, ({ payload, body }) => {
    const kind = kindOf(payload.url, body)
    if (kind === 'bag') return { kind, plist: BAG }
    if (kind === 'auth-password') return { kind, plist: MFA_CHALLENGE }
    if (kind === 'auth-code') return { kind, plist: AUTH_OK }
    if (kind === 'download' && firstDownload) {
      firstDownload = false
      return { kind, plist: `<plist version="1.0"><dict><key>failureType</key><string>2042</string></dict></plist>` }
    }
    return { kind, plist: DOWNLOAD_OK }
  })

  const authUpdates = []
  await runPipeline({
    email: 'user@example.com',
    appIdentifier: '414478124',
    savedAuth: { dsPersonId: '1', passwordToken: 'dead', region: 'CN' },
    onStage,
    onAuthRequired: ({ step, reason }) => {
      assert.equal(reason, 'recover')
      return step === 'credentials' ? 'synthetic' : '000001'
    },
    onAuthUpdated: async (auth) => authUpdates.push(auth),
  })

  assert.equal(calls.filter((call) => call.kind === 'auth-code').length, 1)
  assert.equal(calls.filter((call) => call.kind === 'auth-password').length, 1)
  assert.equal(calls.filter((call) => call.kind === 'download').length, 2)
  // The refreshed token is handed back for saving.
  assert.equal(authUpdates.length, 1)
  assert.equal(authUpdates[0].passwordToken, 'token-new')
})

test('known paid apps require a store purchase before automatic download', async (t) => {
  const calls = stubApple(t, ({ payload, body }) => ({
    kind: kindOf(payload.url, body), plist: NOT_PURCHASED,
  }))
  await assert.rejects(runPipeline({
    email: 'user@example.com',
    appIdentifier: '414478124',
    appPrice: 1.99,
    savedAuth: { dsPersonId: '1', passwordToken: 'stale', region: 'CN' },
  }), /确认价格并购买/)
  assert.deepEqual(calls.map(call => call.kind), ['download'])
})

test('an uncertain purchase result is reported without replaying the POST', async (t) => {
  let buys = 0
  stubApple(t, ({ payload, body }) => {
    const kind = kindOf(payload.url, body)
    if (kind === 'buy') {
      buys += 1
      throw new TypeError('mock connection dropped')
    }
    return { kind, plist: NOT_PURCHASED }
  })
  await assert.rejects(runPipeline({
    email: 'user@example.com',
    appIdentifier: '414478124',
    savedAuth: { dsPersonId: '1', passwordToken: 'stale', region: 'CN' },
  }), /核对购买记录/)
  assert.equal(buys, 1)
})

test('a CORS-visible 206 with hidden Content-Range falls back before patching', async (t) => {
  stubApple(t, () => ({ kind: 'download', plist: DOWNLOAD_OK.replace('https:', 'http:') }))
  const fetchApple = globalThis.fetch
  const cdnCalls = []
  globalThis.fetch = async (input, init) => {
    const url = String(input)
    if (url.startsWith('https://cdn.example')) {
      cdnCalls.push('direct')
      return new Response(CDN_BYTES.slice(0, 1), { status: 206, headers: { 'content-length': '1' } })
    }
    if (url.startsWith('/apple/cdn')) {
      cdnCalls.push('proxy')
      assert.equal(new URL(url, 'https://worker.example').searchParams.get('url'), 'https://cdn.example/app.ipa')
    }
    return fetchApple(input, init)
  }
  const result = await runPipeline({
    email: 'user@example.com',
    appIdentifier: '414478124',
    savedAuth: { dsPersonId: '1', passwordToken: 'mock', region: 'CN' },
  })
  assert.equal(result.downloadMode, 'proxy')
  assert.deepEqual(cdnCalls, ['direct', 'proxy'])
})

test('an unsuccessful buy business status stops before a second download request', async (t) => {
  const calls = stubApple(t, ({ payload, body }) => {
    const kind = kindOf(payload.url, body)
    return { kind, plist: kind === 'buy'
      ? '<plist><dict><key>status</key><integer>1</integer></dict></plist>'
      : NOT_PURCHASED }
  })
  await assert.rejects(runPipeline({
    email: 'user@example.com',
    appIdentifier: '414478124',
    savedAuth: { dsPersonId: '1', passwordToken: 'mock', region: 'CN' },
  }), error => error.stage === 'purchase' && error.message.includes('业务状态 1'))
  assert.deepEqual(calls.map(call => call.kind), ['download', 'buy'])
})

test('CDN proxy denial reports stage and HTTP status before R2 initialization', async (t) => {
  stubApple(t, () => ({ kind: 'download', plist: DOWNLOAD_OK }))
  const fetchApple = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    const url = String(input)
    if (url.startsWith('https://cdn.example')) throw new TypeError('mock CORS failure')
    if (url.startsWith('/apple/cdn')) return new Response('private upstream details', { status: 403 })
    assert.equal(url.startsWith('/r2/'), false)
    return fetchApple(input, init)
  }
  await assert.rejects(runPipeline({
    email: 'user@example.com',
    appIdentifier: '414478124',
    savedAuth: { dsPersonId: '1', passwordToken: 'mock', region: 'CN' },
  }), error => error.stage === 'cdn-fetch'
    && /HTTP 403.*访问被拒绝/.test(error.message)
    && !error.message.includes('private upstream details'))
})
