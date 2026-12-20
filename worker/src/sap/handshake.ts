// SAP setup exchange and request signer (port of server/src/sap/handshake.rs,
// itself a port of AssppWeb handshake.ts / signer.ts).
//
// Flow:
//   1. GET https://s.mzstatic.com/sap/setupCert.plist   -> DER container
//   2. Handshake.new(certificate, entropy, seconds, microseconds) -> request bytes
//   3. POST https://fpinit.itunes.apple.com/v1/signSapSetup/legacy -> reply bytes
//   4. Handshake.complete(reply) -> SapSession
//   5. new SapSigner(session, platform).sign(body) -> X-Apple-ActionSignature value
//
// The signer must be kept for the whole login: the MFA step signs a different
// body with the same session, and re-running the setup exchange in between is
// what Apple rejects.

import { SapCipher } from './cipher'
import { readCertificate } from './certificate'
import { be32, cbc, hmacSha1, rsaOaep, Sha1, xor } from './crypto'
import { deriveF2 } from './f2'
import { SapRandom } from './random'
import type { Tables } from './tables'

export interface SapSession {
  source: Uint8Array
  f2Input1: Uint8Array
  f2Input2: Uint8Array
  f2Tail: Uint8Array
  f3: Uint8Array
  random: SapRandom
  seed30: number
  seed54: number
  f1Address: number
  ivAddress: number
}

export class Handshake {
  readonly request: Uint8Array
  private readonly random: SapRandom
  private readonly responseKey: Uint8Array
  private readonly responseEcho: Uint8Array
  private readonly material: Uint8Array
  private readonly seed30: number
  private readonly seed54: number

  private constructor(
    request: Uint8Array,
    random: SapRandom,
    responseKey: Uint8Array,
    responseEcho: Uint8Array,
    material: Uint8Array,
    seed30: number,
    seed54: number
  ) {
    this.request = request
    this.random = random
    this.responseKey = responseKey
    this.responseEcho = responseEcho
    this.material = material
    this.seed30 = seed30
    this.seed54 = seed54
  }

  static create(certificate: Uint8Array, entropy: number[], seconds: number, microseconds: number, tables: Tables): Handshake {
    const publicKey = readCertificate(certificate)
    const random = new SapRandom()
    const pool = random.initialize(entropy, seconds, microseconds, tables)
    const seed30 = pool[12]
    const seed54 = pool[21]
    const generate = (count: number, address: number, exchange: boolean): Uint8Array =>
      exchange
        ? random.fill(pool[15], address, tables.exchangeWhiten, 0x4b, count)
        : random.fill(pool[21], address, tables.ivWhiten, 0x12, count)

    const initial = generate(33, 0x7ffac0, false)
    const material = new Uint8Array(16 + (initial[32] % 17))
    for (let i = 0; i < material.length; i++) material[i] = initial[i] ^ 0x2d
    const responseKey = generate(16, 0x7ffc14, true)
    const responseEcho = generate(16, 0x7ffc14, true)
    const encryptionKey = generate(16, 0x7ffc14, true)
    const iv = generate(16, 0x7ffc14, true)
    const authenticationKey = generate(20, 0x7ffc24, true)

    const padding = new Uint8Array(11)
    for (let index = 0; index < 11; index++) {
      const value = (0x7ff812 - index) >>> 0
      padding[index] = Math.imul(value ^ 0xba, value + 0x11) ^ 0x2d
    }
    const plaintext = new Uint8Array(1 + 4 + 16 + 16 + 11)
    plaintext[0] = 2
    plaintext.set(be32(1), 1)
    plaintext.set(responseKey, 5)
    plaintext.set(responseEcho, 21)
    plaintext.set(padding, 37)

    const oaepSeed = generate(20, 0x7ff4e4, false)
    const keyMaterial = new Uint8Array(36)
    keyMaterial.set(encryptionKey, 0)
    keyMaterial.set(authenticationKey, 16)
    const keyBlock = rsaOaep(keyMaterial, oaepSeed, publicKey.modulus, publicKey.exponent)
    const encrypted = cbc(plaintext, encryptionKey, iv, true)
    const tag = hmacSha1(authenticationKey, encrypted)

    const request = new Uint8Array(2 + publicKey.serial.length + 256 + 16 + 4 + encrypted.length + 20)
    let offset = 0
    request[0] = 1
    request[1] = publicKey.serial.length
    offset = 2
    request.set(publicKey.serial, offset)
    offset += publicKey.serial.length
    request.set(keyBlock, offset)
    offset += 256
    request.set(iv, offset)
    offset += 16
    request.set(be32(encrypted.length), offset)
    offset += 4
    request.set(encrypted, offset)
    offset += encrypted.length
    request.set(tag, offset)

    return new Handshake(request, random, responseKey, responseEcho, material, seed30, seed54)
  }

  complete(reply: Uint8Array): SapSession {
    if (reply.length < 21 || reply.length > 1_048_576 || reply[0] !== 2) {
      throw new Error('Invalid SAP setup response')
    }
    const length = readU32(reply, 17)
    if (length === 0 || length % 16 !== 0 || length > reply.length - 21 - 25) {
      throw new Error('Invalid SAP setup ciphertext length')
    }
    const recordOffset = 21 + length
    const recordLength = (readU32(reply, recordOffset + 21) + 25) >>> 0
    if (recordLength > 16 * 1024 * 1024 || recordLength > reply.length - recordOffset) {
      throw new Error('Invalid SAP signature record')
    }
    const plaintext = cbc(reply.subarray(21, recordOffset), this.responseKey, reply.subarray(1, 17), false)

    let offset = 0
    const fields: Uint8Array[] = []
    for (const expected of [16, 16, 16, 576, 576, 16]) {
      const count = readU32(plaintext, offset)
      offset += 4
      if (count !== expected || count > plaintext.length - offset) throw new Error('Invalid decrypted SAP field')
      fields.push(plaintext.subarray(offset, offset + count))
      offset += count
    }
    let difference = 0
    for (let i = 0; i < 16; i++) difference |= fields[5][i] ^ this.responseEcho[i]
    if (difference !== 0) throw new Error('SAP reply belongs to another exchange')

    const f2Input1 = new Uint8Array(16)
    for (let i = 0; i < 16; i++) f2Input1[i] = (fields[2][i] + 0x2d) & 255
    const f2Tail = new Uint8Array(this.material.length - 16)
    for (let i = 16; i < this.material.length; i++) f2Tail[i - 16] = this.material[i] ^ 0x2d

    return {
      source: Uint8Array.from(fields[4]),
      f2Input1,
      f2Input2: this.material.subarray(0, 16),
      f2Tail,
      f3: reply.subarray(recordOffset, recordOffset + recordLength),
      random: this.random,
      seed30: this.seed30,
      seed54: this.seed54,
      f1Address: 0x604 + (this.material.length > 28 ? 16 : 0),
      ivAddress: 0x7fed90,
    }
  }
}

function readU32(bytes: Uint8Array, offset: number): number {
  if (offset < 0 || offset + 4 > bytes.length) throw new Error('Truncated SAP record')
  return ((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0
}

/** Signs App Store requests with `X-Apple-ActionSignature`. */
export class SapSigner {
  private readonly session: SapSession
  private readonly cipher: SapCipher
  private readonly f2: Uint8Array
  private readonly platform: number
  private readonly tables: Tables
  private blob: Uint8Array | null = null

  constructor(session: SapSession, platform: number, tables: Tables) {
    this.tables = tables
    this.cipher = new SapCipher(session.source, tables)
    const derived = deriveF2(session.f2Input1, session.f2Input2, tables)
    this.f2 = new Uint8Array(derived.length + session.f2Tail.length)
    this.f2.set(derived, 0)
    this.f2.set(session.f2Tail, derived.length)
    this.session = session
    this.platform = platform
  }

  sign(body: Uint8Array): Uint8Array {
    if (!this.blob) {
      const session = this.session
      const f1 = session.random.f1(session.seed30, session.f1Address, this.tables)
      const unpadded = 1 + 4 + 4 + f1.length + 4 + this.f2.length + 4 + session.f3.length
      const blob = new Uint8Array(unpadded + ((16 - (unpadded % 16)) % 16))
      let offset = 0
      blob[offset] = 3
      offset += 1
      blob.set(be32(this.platform), offset)
      offset += 4
      blob.set(be32(256), offset)
      offset += 4
      blob.set(f1, offset)
      offset += f1.length
      blob.set(be32(this.f2.length), offset)
      offset += 4
      blob.set(this.f2, offset)
      offset += this.f2.length
      blob.set(be32(session.f3.length), offset)
      offset += 4
      blob.set(session.f3, offset)
      this.blob = blob
    }
    const blob = this.blob
    const iv = this.session.random.fill(
      this.session.seed54,
      this.session.ivAddress,
      this.tables.ivWhiten,
      0x12,
      16
    )
    const hasher = new Sha1()
    hasher.update(blob)
    hasher.update(body)
    const hash = hasher.digest()
    const first = this.cipher.encrypt(xor(iv, hash.subarray(0, 16)))
    const tail = new Uint8Array(16)
    tail.set(hash.subarray(16), 0)
    const tag = this.cipher.encrypt(xor(first, tail))

    const signature = new Uint8Array(1 + 16 + 16 + 4 + blob.length)
    let offset = 0
    signature[offset] = 2
    offset += 1
    signature.set(iv, offset)
    offset += 16
    signature.set(tag, offset)
    offset += 16
    signature.set(be32(blob.length), offset)
    offset += 4
    signature.set(blob, offset)
    return signature
  }
}
