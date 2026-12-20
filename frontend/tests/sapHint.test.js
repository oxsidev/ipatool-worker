import test from 'node:test'
import assert from 'node:assert/strict'
import { sapHint } from '../utils/appleApi.js'

test('names the failing phase, the classifier and the HTTP status', () => {
  const message = sapHint({ step: 'certificate', cause: 'http-403' })
  assert.match(message, /证书/)
  assert.match(message, /certificate/)
  assert.match(message, /http-403/)
  assert.match(message, /HTTP 403/)
})

test('distinguishes network failures from timeouts', () => {
  assert.match(sapHint({ step: 'setup', cause: 'timeout' }), /超时/)
  assert.match(sapHint({ step: 'setup', cause: 'network' }), /无法连接/)
})

test('keeps working with an older Worker that sends no cause', () => {
  assert.match(sapHint({ step: 'setup' }), /握手/)
  assert.match(sapHint({}), /sign/)
})

test('never echoes Worker internals or credentials', () => {
  const message = sapHint({ step: 'sign', cause: 'unexpected', message: 'password=hunter2' })
  assert.ok(!message.includes('hunter2'))
  assert.ok(!message.includes('Worker'))
})
