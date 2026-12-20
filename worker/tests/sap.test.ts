import fixtureJson from './sap-handshake.json'
import { beforeAll, describe, expect, it } from 'vitest'
import { SapCipher } from '../src/sap/cipher'
import { hex, hmacSha1, sha1, unhex, rsaOaep, xor } from '../src/sap/crypto'
import { deriveF2 } from '../src/sap/f2'
import { Handshake, SapSigner, type SapSession } from '../src/sap/handshake'
import { SapRandom } from '../src/sap/random'
import { loadTables, type Tables } from '../src/sap/tables'

interface Case {
  entropy: [number, number, number]
  seconds: number
  microseconds: number
  request: string
  reply: string
  randomHash: string
  cursor: number
  seed30: number
  seed54: number
  f2Input2: string
  f2Tail: string
}

const fixture = fixtureJson as unknown as {
  certificate: string
  cases: Case[]
}

let tables: Tables

beforeAll(async () => {
  tables = await loadTables()
})

function handshake(testCase: Case): Handshake {
  return Handshake.create(
    unhex(fixture.certificate),
    testCase.entropy,
    testCase.seconds,
    testCase.microseconds,
    tables
  )
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes as unknown as ArrayBuffer)
  return hex(new Uint8Array(digest))
}

describe('sap primitives', () => {
  it('computes SHA-1 and HMAC-SHA1', () => {
    const encoder = new TextEncoder()
    expect(hex(sha1(encoder.encode('')))).toBe('da39a3ee5e6b4b0d3255bfef95601890afd80709')
    expect(hex(sha1(encoder.encode('abc')))).toBe('a9993e364706816aba3e25717850c26c9cd0d89d')
    expect(
      hex(hmacSha1(encoder.encode('key'), encoder.encode('The quick brown fox jumps over the lazy dog')))
    ).toBe('de7c9b85b8b78aa6bc8a7a36f70a90701c9db4d9')
  })

  it('truncates XOR to the shorter operand', () => {
    expect(hex(xor(new Uint8Array([1, 2, 3]), new Uint8Array([0xff])))).toBe('fe')
    expect(hex(xor(new Uint8Array([1]), new Uint8Array([0xff, 0x00])))).toBe('fe')
  })

  it('rejects RSA inputs that cannot be encoded', () => {
    const modulus = new Uint8Array(256).fill(0xff)
    expect(() => rsaOaep(new Uint8Array(36), new Uint8Array(19), modulus, new Uint8Array([1, 0, 1]))).toThrow(
      /Invalid SAP RSA inputs/
    )
    expect(() =>
      rsaOaep(new Uint8Array(36), new Uint8Array(20), modulus.subarray(1), new Uint8Array([1, 0, 1]))
    ).toThrow(/Invalid SAP RSA inputs/)
  })
})

describe('sap handshake', () => {
  it('matches independent handshake vectors', async () => {
    for (const testCase of fixture.cases) {
      const setup = handshake(testCase)
      expect(hex(setup.request)).toBe(testCase.request)

      const session = setup.complete(unhex(testCase.reply))
      const words = new Uint8Array(624 * 4)
      const view = new DataView(words.buffer)
      for (let index = 0; index < 624; index++) view.setUint32(4 * index, session.random.words[index], true)
      expect(await sha256Hex(words)).toBe(testCase.randomHash)
      expect(session.random.cursor).toBe(testCase.cursor)
      expect(session.seed30).toBe(testCase.seed30)
      expect(session.seed54).toBe(testCase.seed54)
      expect(hex(session.f2Input2)).toBe(testCase.f2Input2)
      expect(hex(session.f2Tail)).toBe(testCase.f2Tail)

      const source = new Uint8Array(576)
      for (let index = 0; index < 576; index++) source[index] = (index * 17 + 3) & 0xff
      expect(hex(session.source)).toBe(hex(source))
      expect(session.f3.length).toBe(159)
    }
  })

  it('rejects truncated and unrelated setup replies', () => {
    const reply = unhex(fixture.cases[0].reply)
    for (const count of [0, 20, 21, reply.length - 1]) {
      expect(() => handshake(fixture.cases[0]).complete(reply.subarray(0, count))).toThrow()
    }
    expect(() => handshake(fixture.cases[0]).complete(unhex(fixture.cases[1].reply))).toThrow()
  })

  it('matches F2, block encryption and consecutive signatures', async () => {
    let state = 0x5359_5031
    const word = (): number => {
      state = (state ^ (state << 13)) >>> 0
      state = (state ^ (state >>> 17)) >>> 0
      state = (state ^ (state << 5)) >>> 0
      return state
    }
    const bytes = (length: number): Uint8Array => {
      const out = new Uint8Array(length)
      for (let index = 0; index < length; index++) out[index] = word() & 0xff
      return out
    }

    const source = bytes(576)
    source[0xfa] = source[0xca] ^ 10
    source[0xf3] = source[0xc3] ^ 147
    const f2Input1 = bytes(16)
    const f2Input2 = bytes(16)
    const f2Tail = bytes(7)
    const label = new TextEncoder().encode('SYNTHETIC TEST SESSION / NEVER SERVER-ISSUED / ')
    const f3 = new Uint8Array(159)
    f3.set(label)
    f3.set(bytes(159 - label.length), label.length)
    const random = new SapRandom()
    for (let index = 0; index < 624; index++) random.words[index] = word()
    random.cursor = 624
    const seed30 = word()
    const seed54 = word()

    const session: SapSession = {
      source,
      f2Input1,
      f2Input2,
      f2Tail,
      f3,
      random,
      seed30,
      seed54,
      f1Address: 0x3450_0044,
      ivAddress: 0xeed0_0050
    }

    expect(hex(deriveF2(f2Input1, f2Input2, tables))).toBe('ad1adda4bad5ada37fd54543681d001c')

    const cipher = new SapCipher(source, tables)
    const blocks = [new Uint8Array(16), new Uint8Array(16).map((_, index) => index), new Uint8Array(16).fill(255)]
    const expectedBlocks = [
      '8fcdc9e6d7c5009c7f489288231582de',
      '65810b6c7555809e4b87529110631a4c',
      '73d2bd4f671e9abe8b105aac1883036d'
    ]
    blocks.forEach((block, index) => expect(hex(cipher.encrypt(block))).toBe(expectedBlocks[index]))

    const signer = new SapSigner(session, 7, tables)
    const body2 = new Uint8Array([...new TextEncoder().encode('synthetic SAP\nbody-2'), 0, 255])
    const bodies = [new Uint8Array(0), body2, new Uint8Array(256).map((_, index) => index)]
    const expected = [
      'ba76e674c73d9db75c2986233016b94b22e062556fd029d71733726519756517',
      '4acc6269de932c753260fecfa375a6405b5b63cf621a8adace3bd7b5f0305287',
      '853914149c9de004852fffa75a4489c3cdec3f179c92903e3d94b8b2d494e4e4'
    ]
    for (const [index, body] of bodies.entries()) {
      const signature = signer.sign(body)
      expect(signature.length).toBe(501)
      expect(await sha256Hex(signature)).toBe(expected[index])
    }
  })
})
