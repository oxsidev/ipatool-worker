import { expect, it } from 'vitest'
import { ipaDisposition } from '../src/ipa-filename'

it('provides ASCII and RFC 8187 filenames with each metadata field', () => {
  const value = ipaDisposition({ title: "相册/'(测试)\r\n", version: '2.1', bundleId: 'com.test.app' })
  expect(value).toMatch(/^attachment; filename="[ -~]+"; filename\*=UTF-8''/)
  expect(value).not.toMatch(/[\r\n]/)
  const encoded = value.split("UTF-8''")[1]!
  expect(encoded).not.toMatch(/['()]/)
  expect(decodeURIComponent(encoded)).toBe("相册_'(测试)__ - 2.1 - com.test.app.ipa")
})

it('bounds UTF-8 bytes and handles path traversal, bidi and malformed Unicode', () => {
  const value = ipaDisposition({ title: '../\\\u202e\ud800' + '😀'.repeat(500), version: '界'.repeat(500), bundleId: 'b'.repeat(500) })
  const name = decodeURIComponent(value.split("UTF-8''")[1]!)
  expect(new TextEncoder().encode(name).length).toBeLessThan(256)
  expect(name).not.toMatch(/[/\\\u202e\ud800]/u)
  expect(name.endsWith('.ipa')).toBe(true)
})
