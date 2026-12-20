import assert from 'node:assert/strict'
import test from 'node:test'
import { readFavorites, toggleFavorite } from '../utils/ipaFavorites.js'
import { appleAvailability, catalogAvailability } from '../utils/appAvailability.js'

test('favorites persist and remove apps and specific versions independently', () => {
  const values = new Map()
  const storage = { getItem: key => values.get(key), setItem: (key, value) => values.set(key, value) }
  const app = { trackId: 123, trackName: '测试', passwordToken: 'secret' }
  assert.deepEqual(readFavorites(storage), [])
  toggleFavorite(storage, [], app)
  toggleFavorite(storage, readFavorites(storage), app, '234')
  assert.deepEqual(readFavorites(storage), [
    { trackId: '123', trackName: '测试', versionId: '' },
    { trackId: '123', trackName: '测试', versionId: '234' },
  ])
  toggleFavorite(storage, readFavorites(storage), app)
  assert.equal(readFavorites(storage)[0].versionId, '234')
  toggleFavorite(storage, readFavorites(storage), app, '234')
  assert.deepEqual(readFavorites(storage), [])
})

test('availability distinguishes a known regional miss from an unknown ID or upstream failure', () => {
  assert.equal(catalogAvailability([{}], true), 'available')
  assert.equal(catalogAvailability([], true), 'unavailable')
  assert.equal(catalogAvailability([], false), 'not-found')
  assert.equal(catalogAvailability(null, true), 'unknown')
  assert.equal(appleAvailability({ customerMessage: 'This app is not available in your country or region' }), 'unavailable')
  assert.equal(appleAvailability({ customerMessage: '此应用在您所在的地区不可用' }), 'unavailable')
  assert.equal(appleAvailability({ failureType: '2042' }), 'unknown')
  assert.equal(appleAvailability({ customerMessage: 'Please purchase this app' }), 'unknown')
})
