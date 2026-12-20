import test from 'node:test'
import assert from 'node:assert/strict'
import { clearDraft, hydrate, pick, readDraft, writeDraft } from '../utils/formDraft.js'

// Minimal sessionStorage stand-in; the helper only uses these four methods.
function memoryStorage() {
  const map = new Map()
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)) },
    removeItem: (key) => { map.delete(key) },
    map,
  }
}

test('a form keeps what the user typed and drops it once submitted', () => {
  globalThis.sessionStorage = memoryStorage()
  const initial = { email: '', password: '', mfa: '' }
  assert.deepEqual(readDraft('settings-add'), null)

  const typed = { email: 'someone@example.com', password: 'app-pass', mfa: '123456' }
  writeDraft('settings-add', pick(typed, ['email', 'password', 'mfa']))
  // simulate a page reload: a fresh reactive form is rebuilt from the draft
  assert.deepEqual(hydrate(initial, 'settings-add'), typed)

  clearDraft('settings-add')
  assert.deepEqual(hydrate(initial, 'settings-add'), initial)
})

test('a draft for another shape cannot invent fields or change types', () => {
  globalThis.sessionStorage = memoryStorage()
  writeDraft('login', { username: 'admin', password: 'secret', injected: 'x' })
  const form = hydrate({ username: '', password: '' }, 'login')
  assert.deepEqual(form, { username: 'admin', password: 'secret' })
  assert.equal('injected' in form, false)

  writeDraft('login', { username: 42 })
  assert.deepEqual(hydrate({ username: '' }, 'login'), { username: '' })
})

test('corrupt or unreadable storage never breaks the form', () => {
  globalThis.sessionStorage = memoryStorage()
  globalThis.sessionStorage.setItem('ipatool-draft:broken', '{not json')
  assert.equal(readDraft('broken'), null)
  assert.deepEqual(hydrate({ email: '' }, 'broken'), { email: '' })

  globalThis.sessionStorage = {
    getItem() { throw new Error('denied') },
    setItem() { throw new Error('denied') },
    removeItem() { throw new Error('denied') },
  }
  assert.equal(readDraft('x'), null)
  assert.equal(writeDraft('x', { a: 1 }), undefined)
  assert.equal(clearDraft('x'), undefined)
  assert.deepEqual(hydrate({ a: '' }, 'x'), { a: '' })
})

test('a draft never carries a password or a verification code', () => {
  const store = memoryStorage()
  globalThis.sessionStorage = store

  // What the components now write: identity only.
  writeDraft('settings-add-account', pick({ email: 'someone@example.com', password: 'app-pass', mfa: '123456' }, ['email']))
  const raw = store.map.get('ipatool-draft:settings-add-account')
  assert.equal(raw, JSON.stringify({ email: 'someone@example.com' }))
  assert.doesNotMatch(raw, /app-pass|123456/)

  // The form still opens on the restored email, and the secret fields start empty.
  const initial = { email: '', password: '', mfa: '' }
  const restored = hydrate({ email: '' }, 'settings-add-account')
  assert.deepEqual(restored, { email: 'someone@example.com' })
  // A form whose initial value keeps the secret fields starts them empty.
  assert.deepEqual(hydrate(initial, 'settings-add-account'), { email: 'someone@example.com', password: '', mfa: '' })
})

test('hydrating drops secret fields an older build left in the draft', () => {
  const store = memoryStorage()
  globalThis.sessionStorage = store
  // Written by a previous version that persisted everything.
  writeDraft('login', { username: 'owner', password: 'admin-pass' })

  assert.deepEqual(hydrate({ username: '' }, 'login'), { username: 'owner' })
  const cleaned = store.map.get('ipatool-draft:login')
  assert.equal(cleaned, JSON.stringify({ username: 'owner' }))
  assert.doesNotMatch(cleaned, /admin-pass/)
})
