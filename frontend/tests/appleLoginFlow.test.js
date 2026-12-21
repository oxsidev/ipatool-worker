import assert from 'node:assert/strict'
import test from 'node:test'
import { Store } from '../utils/appleApi.js'
import { setXmlParser } from '../utils/plist.js'
import {
  MAX_CODE_ATTEMPTS,
  LOGIN_STEPS,
  cancelLogin,
  initialLoginState,
  isCompleteCode,
  retryTransientAppleLogin,
  submitLogin,
} from '../utils/appleLoginFlow.js'
import { LOGIN_STATES, classifyAppleLoginState } from '../utils/appleLoginState.js'

// ---------------------------------------------------------------------------
// The same stand-ins the auth-chain tests use: a DOMParser-shaped parser for
// plist.js, the Worker's /apple/proxy JSON envelope, and a fetch stub.
// ---------------------------------------------------------------------------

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
<plist version="1.0"><dict>
<key>authenticateAccount</key>
<string>https://buy.itunes.apple.com/WebObjects/MZFinance.woa/wa/authenticate</string>
</dict></plist>`

// Apple's numberless two-factor prompt: what a correct password on a
// two-factor account actually answers on the first step.
const AUTH_OK = `<plist><dict><key>dsPersonId</key><string>42</string><key>passwordToken</key><string>mock-session</string></dict></plist>`

const BAD_LOGIN_PROMPT = `<?xml version="1.0" encoding="UTF-8" standalone="no"?>
<plist version="1.0"><dict>
<key>customerMessage</key><string>MZFinance.BadLogin.Configurator_message</string>
</dict></plist>`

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
    createElement: () => ({ set textContent(_v) {}, remove() {} }),
  }
  t.after(() => { delete globalThis.document })
}

function bodies(calls) {
  return calls.filter((call) => call.method === 'POST').map((call) => Buffer.from(call.body, 'base64').toString())
}

/** sessionStorage/localStorage probe that records every write. */
function recordingStorage(t) {
  const writes = []
  const storage = {
    getItem: () => null,
    setItem: (key, value) => writes.push([key, String(value)]),
    removeItem: () => {},
    writes,
  }
  const previousSession = globalThis.sessionStorage
  const previousLocal = globalThis.localStorage
  globalThis.sessionStorage = storage
  globalThis.localStorage = storage
  t.after(() => {
    if (previousSession === undefined) delete globalThis.sessionStorage
    else globalThis.sessionStorage = previousSession
    if (previousLocal === undefined) delete globalThis.localStorage
    else globalThis.localStorage = previousLocal
  })
  return storage
}

// ---------------------------------------------------------------------------
// 1. Response classification: password accepted + code pushed is a step, not
//    a failure, and a wrong password never opens the code step.
// ---------------------------------------------------------------------------

test('proxy plist opens the code step, handles a renewed challenge and completes with a session', async (t) => {
  noDocument(t)
  let posts = 0
  const calls = stubFetch(t, (payload) => {
    if (payload.method === 'GET') return proxyReply(BAG)
    posts += 1
    if (posts === 1) return proxyReply(BAD_LOGIN_PROMPT)
    if (posts === 2) return proxyReply(BAD_LOGIN_PROMPT.replace('<dict>', '<dict><key>failureType</key><integer>-1007</integer>'))
    return proxyReply(AUTH_OK)
  })
  const options = { store: new Store(), password: 'synthetic' }
  let state = await submitLogin({ ...initialLoginState(), email: 'user@example.com' }, options)
  assert.equal(state.step, LOGIN_STEPS.code)
  assert.equal(state.error, '')
  assert.equal(posts, 1)
  state = await submitLogin(state, { ...options, code: '000001' })
  assert.equal(state.step, LOGIN_STEPS.code)
  assert.equal(state.codeAttempts, 1)
  assert.match(state.error, /再次要求验证码.*Apple -1007/)
  assert.equal(state.auth, null)
  state = await submitLogin(state, { ...options, code: '000002' })
  assert.equal(state.step, LOGIN_STEPS.done)
  assert.ok(state.auth.passwordToken)
  assert.deepEqual(bodies(calls).map(body => body.match(/<key>attempt<\/key><string>(\d)/)?.[1]), ['4', '2', '2'])
})

for (const [name, fields, expected] of [
  ['password error with code text', '<key>failureType</key><integer>-5000</integer><key>customerMessage</key><string>verification code</string>', LOGIN_STATES.credentialsError],
  ['numeric -1006', '<key>failureType</key><integer>-1006</integer>', LOGIN_STATES.mfaRequired],
  ['numeric -1007', '<key>failureType</key><integer>-1007</integer>', LOGIN_STATES.mfaRequired],
  ['explicit challenge', '<key>failureType</key><integer>-5000</integer><key>verificationRequired</key><true/>', LOGIN_STATES.mfaRequired],
  ['nested dialog', '<key>dialog</key><dict><key>explanation</key><string>Enter the verification code</string></dict>', LOGIN_STATES.mfaRequired],
]) {
  test(`Store classifies ${name} from the proxy plist`, async (t) => {
    noDocument(t)
    const calls = stubFetch(t, (payload) => proxyReply(payload.method === 'GET' ? BAG : `<plist><dict>${fields}</dict></plist>`))
    const result = await new Store().authenticate('user@example.com', 'synthetic')
    assert.equal(result.loginState, expected)
    assert.equal(result.needsMfa, expected === LOGIN_STATES.mfaRequired)
    assert.equal(bodies(calls).length, result.needsMfa ? 1 : 2)
  })
}

test('aborting in-flight verification discards a late successful proxy response', async (t) => {
  noDocument(t)
  const controller = new AbortController()
  let respond
  let started
  const startedCode = new Promise((resolve) => { started = resolve })
  stubFetch(t, (payload) => {
    if (payload.method === 'GET') return proxyReply(BAG)
    if (Buffer.from(payload.body, 'base64').includes('<key>attempt</key><string>4</string>')) {
      return proxyReply(BAD_LOGIN_PROMPT)
    }
    return new Promise((resolve) => {
      respond = resolve
      started()
    })
  })
  const options = { store: new Store(), password: 'synthetic', signal: controller.signal }
  const state = await submitLogin({ ...initialLoginState(), email: 'user@example.com' }, options)
  const pending = submitLogin(state, { ...options, code: '000001' })
  await startedCode
  controller.abort()
  respond(proxyReply(AUTH_OK))
  await assert.rejects(pending, { name: 'AbortError' })
  assert.equal(cancelLogin(state).auth, null)
})

test('classification reads numeric failure types, explicit codes, and nested dialog text', () => {
  assert.equal(classifyAppleLoginState({ failureType: -1006 }), LOGIN_STATES.mfaRequired)
  assert.equal(classifyAppleLoginState({ failureType: -1007 }), LOGIN_STATES.mfaRequired)
  assert.equal(classifyAppleLoginState({ verificationRequired: true }), LOGIN_STATES.mfaRequired)
  assert.equal(
    classifyAppleLoginState({ dialog: { message: 'Enter the verification code sent to your devices.' } }),
    LOGIN_STATES.mfaRequired,
  )
  assert.equal(classifyAppleLoginState({ failureType: '2033', customerMessage: 'verification code required' }), LOGIN_STATES.mfaRequired)

  assert.equal(classifyAppleLoginState({ failureType: -5000 }), LOGIN_STATES.credentialsError)
  assert.equal(
    classifyAppleLoginState({ customerMessage: 'MZFinance.BadLogin.Configurator_message' }),
    LOGIN_STATES.mfaRequired,
  )
  assert.equal(classifyAppleLoginState({ customerMessage: 'This account is locked' }), LOGIN_STATES.locked)
  assert.equal(classifyAppleLoginState({ customerMessage: 'not valid for use in the US store' }), LOGIN_STATES.regionMismatch)
  assert.equal(classifyAppleLoginState({ failureType: 'SapSigningError' }), LOGIN_STATES.unknown)
  assert.equal(classifyAppleLoginState({ status: 503 }), LOGIN_STATES.transient)
  assert.equal(classifyAppleLoginState({ network: true }), LOGIN_STATES.transient)
  assert.equal(classifyAppleLoginState({ dsPersonId: '1', passwordToken: 't' }), LOGIN_STATES.authenticated)
  assert.equal(classifyAppleLoginState({ _state: 'success' }), LOGIN_STATES.authenticated)
})

// ---------------------------------------------------------------------------
// 2-4. The two-step machine itself.
// ---------------------------------------------------------------------------

test('step one answering with a challenge opens the code step instead of failing', async () => {
  const store = {
    authenticate: async (_email, _password, code) => (
      code ? { _state: 'success', dsPersonId: '1', passwordToken: 'tok' } : { failureType: '', customerMessage: 'MZFinance.BadLogin.Configurator_message' }
    ),
  }
  const state = await submitLogin(
    { ...initialLoginState(), email: 'user@example.com' },
    { store, password: 'secret' },
  )

  assert.equal(state.step, LOGIN_STEPS.code)
  assert.equal(state.state, LOGIN_STATES.mfaRequired)
  assert.equal(state.challengeActive, true)
  assert.equal(state.error, '')
  assert.equal(state.submitting, false)
})

test('step two with a valid code finishes and returns the session tokens', async () => {
  const seen = []
  const store = {
    authenticate: async (_email, _password, code) => {
      seen.push(code)
      return code === '123456'
        ? { _state: 'success', dsPersonId: '42', passwordToken: 'token-xyz', region: 'CN' }
        : { failureType: '-1006', customerMessage: 'Enter the verification code.' }
    },
  }
  let state = { ...initialLoginState(), email: 'user@example.com' }
  state = await submitLogin(state, { store, password: 'secret' })
  assert.equal(state.step, LOGIN_STEPS.code)

  state = await submitLogin(state, { store, password: 'secret', code: '123456' })
  assert.equal(state.step, LOGIN_STEPS.done)
  assert.equal(state.state, LOGIN_STATES.authenticated)
  assert.equal(state.auth.dsPersonId, '42')
  assert.equal(state.auth.passwordToken, 'token-xyz')
  assert.equal(state.auth.region, 'CN')
  // The password step is not repeated for the code step.
  assert.deepEqual(seen, ['', '123456'])
})

test('a wrong code stays in step two for a bounded number of tries, then restarts', async () => {
  const store = {
    authenticate: async (_email, _password, code) => (
      code ? { failureType: '-1006', customerMessage: 'Invalid verification code.' } : { failureType: '', customerMessage: 'MZFinance.BadLogin.Configurator_message' }
    ),
  }
  let state = { ...initialLoginState(), email: 'user@example.com' }
  state = await submitLogin(state, { store, password: 'secret' })
  assert.equal(state.step, LOGIN_STEPS.code)

  for (let attempt = 1; attempt < MAX_CODE_ATTEMPTS; attempt++) {
    state = await submitLogin(state, { store, password: 'secret', code: '000000' })
    assert.equal(state.step, LOGIN_STEPS.code, `attempt ${attempt} stays in step two`)
    assert.equal(state.codeAttempts, attempt)
    assert.match(state.error, /验证码不正确/)
  }

  state = await submitLogin(state, { store, password: 'secret', code: '000000' })
  // Out of tries: back to a clean step one with a next step, no half account.
  assert.equal(state.step, LOGIN_STEPS.failed)
  assert.equal(state.challengeActive, false)
  assert.equal(state.auth, null)
  assert.match(state.error, /重新输入账号和密码/)
})

test('a code that is not six digits is refused before it costs an attempt', async () => {
  const store = { authenticate: async () => assert.fail('must not send an incomplete code') }
  const state = await submitLogin(
    { ...initialLoginState(), step: LOGIN_STEPS.code, challengeActive: true, email: 'user@example.com', codeAttempts: 1 },
    { store, password: 'secret', code: '1234' },
  )
  assert.equal(state.step, LOGIN_STEPS.code)
  assert.equal(state.codeAttempts, 1)
  assert.match(state.error, /6 位验证码/)
  assert.equal(isCompleteCode('123 456'), true)
  assert.equal(isCompleteCode('12345a'), false)
})

test('a wrong password stops at step one and never asks for a code', async () => {
  const store = {
    authenticate: async () => ({ failureType: '-5000', customerMessage: 'Check the account information you entered and try again.' }),
  }
  const state = await submitLogin({ ...initialLoginState(), email: 'user@example.com' }, { store, password: 'wrong' })

  assert.equal(state.step, LOGIN_STEPS.failed)
  assert.equal(state.challengeActive, false)
  assert.doesNotMatch(state.error, /验证码/)
  assert.match(state.error, /账号|密码/)
})

test('cancelling the code step returns to step one without a half-saved account', () => {
  const cancelled = cancelLogin({
    ...initialLoginState(),
    step: LOGIN_STEPS.code,
    challengeActive: true,
    email: 'user@example.com',
    codeAttempts: 2,
  })
  assert.equal(cancelled.step, LOGIN_STEPS.credentials)
  assert.equal(cancelled.challengeActive, false)
  assert.equal(cancelled.auth, null)
  assert.equal(cancelled.codeAttempts, 0)
  assert.equal(cancelled.email, 'user@example.com')
})

test('transient failures are retried inside the step, a challenge is not', async () => {
  let calls = 0
  const waits = []
  const store = {
    authenticate: async () => {
      calls++
      if (calls === 1) return { _state: 'failure', status: 503 }
      return { _state: 'success', dsPersonId: '1', passwordToken: 't' }
    },
  }
  const state = await submitLogin(
    { ...initialLoginState(), email: 'user@example.com' },
    { store, password: 'secret', sleep: async (ms) => { waits.push(ms) } },
  )
  assert.equal(state.step, LOGIN_STEPS.done)
  assert.equal(calls, 2)
  assert.equal(waits.length, 1)

  let challengeCalls = 0
  const challenged = await retryTransientAppleLogin(
    async () => {
      challengeCalls++
      return { failureType: '-1006', customerMessage: 'Enter the verification code.' }
    },
    { sleep: () => assert.fail('a challenge must not be replayed') },
  )
  assert.equal(challengeCalls, 1)
  assert.equal(classifyAppleLoginState(challenged), LOGIN_STATES.mfaRequired)
})

// ---------------------------------------------------------------------------
// 10. Secrets never reach a draft or persistent storage.
// ---------------------------------------------------------------------------

test('the password and the code never reach draft or persistent storage', async (t) => {
  const storage = recordingStorage(t)
  const store = {
    authenticate: async (_email, _password, code) => (
      code ? { _state: 'success', dsPersonId: '1', passwordToken: 'tok' } : { failureType: '', customerMessage: 'MZFinance.BadLogin.Configurator_message' }
    ),
  }
  let state = { ...initialLoginState(), email: 'owner@example.com' }
  state = await submitLogin(state, { store, password: 'app-specific-pass' })
  state = await submitLogin(state, { store, password: 'app-specific-pass', code: '654321' })
  assert.equal(state.step, LOGIN_STEPS.done)

  // Nothing in this flow persists anything at all, and the state object only
  // keeps the non-secret identity plus the resulting Apple session.
  assert.deepEqual(storage.writes, [])
  const serialized = JSON.stringify(state)
  assert.doesNotMatch(serialized, /app-specific-pass|654321/)
})

test('password-step errors display safe diagnostic fields without raw Apple text', async () => {
  const next = await submitLogin(initialLoginState(), {
    store: { authenticate: async () => ({
      failureType: '-12345', httpStatus: 200, customerMessage: 'private upstream text',
    }) },
  })
  assert.equal(next.step, LOGIN_STEPS.failed)
  assert.match(next.error, /密码步骤.*HTTP 200.*-12345/)
  assert.doesNotMatch(next.error, /private upstream text/)
})

test('transport errors carry the verification step and HTTP status', async () => {
  const next = await submitLogin({
    ...initialLoginState(), step: LOGIN_STEPS.code, challengeActive: true,
  }, {
    code: '123456',
    store: { authenticate: async () => { throw Object.assign(new Error('private upstream text'), { status: 403 }) } },
  })
  assert.match(next.error, /验证码步骤.*HTTP 403/)
  assert.doesNotMatch(next.error, /private upstream text/)
})

test('mocked proxy responses always produce a code prompt or a diagnostic', async (t) => {
  noDocument(t)
  const plist = (fields) => `<plist><dict>${fields}</dict></plist>`
  const challenge = [
    BAD_LOGIN_PROMPT,
    plist('<key>message</key><string>mzfinance.badlogin.configurator.message</string>'),
    plist('<key>dialog</key><dict><key>title</key><string>MZFinance.BadLogin.Configurator_message</string></dict>'),
    plist('<key>metrics</key><dict><key>messageCode</key><string>MZFinance.BadLogin.Configurator_message</string></dict>'),
    ...[-1006, -1007, -22938, -20101].map(code => plist(`<key>failureType</key><integer>${code}</integer>`)),
  ]
  const cases = [
    ...challenge.map(body => ({ body, step: LOGIN_STEPS.code })),
    ...[-5000, 2034, 2042].map(code => ({
      code, body: plist(`<key>failureType</key><integer>${code}</integer>`),
    })),
    { status: 403, body: 'forbidden' },
    { status: 429, headers: { 'retry-after': '60' }, body: '' },
    { status: 204, body: '', marker: 'EmptyResponse' },
    { body: '<html>gateway error</html>', marker: 'ParseError' },
    { status: 302, body: '', marker: 'RedirectError' },
  ]
  for (const { body, status = 200, headers, step = LOGIN_STEPS.failed, code, marker } of cases) {
    const mock = t.mock.method(globalThis, 'fetch', async (_url, init) => {
      const request = JSON.parse(init.body)
      return request.method === 'GET' ? proxyReply(BAG) : proxyReply(body, { status, headers })
    })
    try {
      const state = await submitLogin(initialLoginState(), { password: 'synthetic' })
      assert.equal(state.step, step)
      if (step === LOGIN_STEPS.code) {
        assert.equal(mock.mock.callCount(), 2)
      } else {
        assert.match(state.error, new RegExp(`密码步骤.*HTTP ${status}`))
        if (code) assert.ok(state.error.includes(`Apple ${code}`))
        if (marker) assert.ok(state.error.includes(marker))
      }
    } finally {
      mock.mock.restore()
    }
  }
})
