// Primitives for the SAP setup exchange (port of server/src/sap/crypto.rs).
// Primitives for the SAP setup exchange (port of server/src/sap/crypto.rs).
//
// SHA-1, HMAC-SHA1, AES-128-CBC and RSA-OAEP are implemented inline and
// synchronously: the SAP handshake needs a caller-supplied OAEP seed, which no
// WebCrypto implementation exposes, and keeping the primitives local avoids
// pulling a crypto dependency into the Worker bundle.

export function be32(value: number): Uint8Array {
  return new Uint8Array([(value >>> 24) & 255, (value >>> 16) & 255, (value >>> 8) & 255, value & 255])
}

export function read32(bytes: Uint8Array, offset: number): number {
  if (offset < 0 || offset + 4 > bytes.length) throw new Error('Truncated SAP record')
  return ((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0
}

export function hex(bytes: Uint8Array): string {
  let out = ''
  for (const byte of bytes) out += byte.toString(16).padStart(2, '0')
  return out
}

export function unhex(value: string): Uint8Array {
  if (value.length % 2 !== 0) throw new Error('Invalid hex')
  const out = new Uint8Array(value.length / 2)
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(value.slice(2 * i, 2 * i + 2), 16)
  return out
}

export function concat(...parts: Uint8Array[]): Uint8Array {
  let length = 0
  for (const part of parts) length += part.length
  const out = new Uint8Array(length)
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

/**
 * XOR truncated to the shorter operand, matching the reference
 * `left.iter().zip(right)`. Order matters: RSA-OAEP below masks the seed with a
 * long database and relies on the truncation.
 */
export function xor(left: Uint8Array, right: Uint8Array): Uint8Array {
  const out = new Uint8Array(Math.min(left.length, right.length))
  for (let i = 0; i < out.length; i++) out[i] = left[i] ^ right[i]
  return out
}

function rotl(value: number, count: number): number {
  return ((value << count) | (value >>> (32 - count))) >>> 0
}

/**
 * Streaming SHA-1 hasher. Parts may be large; nothing is concatenated.
 */
export class Sha1 {
  private readonly h = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0]
  private readonly block = new Uint8Array(64)
  private readonly blockView = new DataView(this.block.buffer)
  private readonly w = new Uint32Array(80)
  private blockLength = 0
  private totalLength = 0

  update(bytes: Uint8Array): this {
    let offset = 0
    if (this.blockLength > 0) {
      const take = Math.min(64 - this.blockLength, bytes.length)
      this.block.set(bytes.subarray(0, take), this.blockLength)
      this.blockLength += take
      offset = take
      if (this.blockLength === 64) {
        this.compress(this.block, 0)
        this.blockLength = 0
      }
    }
    while (offset + 64 <= bytes.length) {
      this.compress(bytes, offset)
      offset += 64
    }
    if (offset < bytes.length) {
      this.block.set(bytes.subarray(offset), 0)
      this.blockLength = bytes.length - offset
    }
    this.totalLength += bytes.length
    return this
  }

  digest(): Uint8Array {
    const bitLength = this.totalLength * 8
    const tail = new Uint8Array(this.blockLength < 56 ? 64 : 128)
    tail.set(this.block.subarray(0, this.blockLength))
    tail[this.blockLength] = 0x80
    const view = new DataView(tail.buffer)
    view.setUint32(tail.length - 8, Math.floor(bitLength / 0x100000000))
    view.setUint32(tail.length - 4, bitLength >>> 0)
    for (let offset = 0; offset < tail.length; offset += 64) this.compress(tail, offset)
    const out = new Uint8Array(20)
    const outView = new DataView(out.buffer)
    for (let i = 0; i < 5; i++) outView.setUint32(4 * i, this.h[i])
    return out
  }

  private compress(bytes: Uint8Array, offset: number): void {
    const w = this.w
    if (bytes === this.block) {
      for (let i = 0; i < 16; i++) w[i] = this.blockView.getUint32(4 * i)
    } else {
      const view = new DataView(bytes.buffer, bytes.byteOffset + offset, 64)
      for (let i = 0; i < 16; i++) w[i] = view.getUint32(4 * i)
    }
    for (let i = 16; i < 80; i++) w[i] = rotl(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1)
    let a = this.h[0]
    let b = this.h[1]
    let c = this.h[2]
    let d = this.h[3]
    let e = this.h[4]
    for (let i = 0; i < 80; i++) {
      let f: number
      let k: number
      if (i < 20) {
        f = (b & c) | (~b & d)
        k = 0x5a827999
      } else if (i < 40) {
        f = b ^ c ^ d
        k = 0x6ed9eba1
      } else if (i < 60) {
        f = (b & c) | (b & d) | (c & d)
        k = 0x8f1bbcdc
      } else {
        f = b ^ c ^ d
        k = 0xca62c1d6
      }
      const temp = (rotl(a, 5) + (f >>> 0) + e + k + w[i]) >>> 0
      e = d
      d = c
      c = rotl(b, 30)
      b = a
      a = temp
    }
    this.h[0] = (this.h[0] + a) >>> 0
    this.h[1] = (this.h[1] + b) >>> 0
    this.h[2] = (this.h[2] + c) >>> 0
    this.h[3] = (this.h[3] + d) >>> 0
    this.h[4] = (this.h[4] + e) >>> 0
  }
}

export function sha1(...parts: Uint8Array[]): Uint8Array {
  const hasher = new Sha1()
  for (const part of parts) hasher.update(part)
  return hasher.digest()
}

/** HMAC-SHA1. Returns 20 bytes. */
export function hmacSha1(key: Uint8Array, message: Uint8Array): Uint8Array {
  let block = key
  if (block.length > 64) block = sha1(block)
  const inner = new Uint8Array(64)
  const outer = new Uint8Array(64)
  for (let i = 0; i < 64; i++) {
    const byte = i < block.length ? block[i] : 0
    inner[i] = byte ^ 0x36
    outer[i] = byte ^ 0x5c
  }
  return sha1(outer, sha1(inner, message))
}

const SBOX = new Uint8Array(256)
const INV_SBOX = new Uint8Array(256)
const RCON = [0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40, 0x80, 0x1b, 0x36]

function xtime(value: number): number {
  return ((value << 1) ^ (value & 0x80 ? 0x1b : 0)) & 0xff
}

function gmul(a: number, b: number): number {
  let result = 0
  let left = a
  let right = b
  for (let i = 0; i < 8; i++) {
    if (right & 1) result ^= left
    left = xtime(left)
    right >>= 1
  }
  return result
}

function buildSbox(): void {
  // Generate the AES S-box from its affine definition instead of embedding 256 bytes.
  let p = 1
  let q = 1
  for (let i = 0; i < 256; i++) {
    // p walks the multiplicative group, q is its inverse.
    p = (p ^ (p << 1) ^ (p & 0x80 ? 0x1b : 0)) & 0xff
    q ^= q << 1
    q ^= q << 2
    q ^= q << 4
    q &= 0xff
    if (q & 0x80) q ^= 0x09
    const value = (q ^ rotl8(q, 1) ^ rotl8(q, 2) ^ rotl8(q, 3) ^ rotl8(q, 4) ^ 0x63) & 0xff
    SBOX[p] = value
    INV_SBOX[value] = p
  }
  SBOX[0] = 0x63
  INV_SBOX[0x63] = 0
}

function rotl8(value: number, count: number): number {
  return ((value << count) | (value >>> (8 - count))) & 0xff
}

buildSbox()

function expandKey(key: Uint8Array): Uint8Array {
  const schedule = new Uint8Array(176)
  schedule.set(key)
  for (let i = 16; i < 176; i += 4) {
    let t0 = schedule[i - 4]
    let t1 = schedule[i - 3]
    let t2 = schedule[i - 2]
    let t3 = schedule[i - 1]
    if (i % 16 === 0) {
      const temp = t0
      t0 = SBOX[t1] ^ RCON[i / 16 - 1]
      t1 = SBOX[t2]
      t2 = SBOX[t3]
      t3 = SBOX[temp]
    }
    schedule[i] = schedule[i - 16] ^ t0
    schedule[i + 1] = schedule[i - 15] ^ t1
    schedule[i + 2] = schedule[i - 14] ^ t2
    schedule[i + 3] = schedule[i - 13] ^ t3
  }
  return schedule
}

function encryptBlock(schedule: Uint8Array, block: Uint8Array, offset: number, out: Uint8Array): void {
  const state = new Uint8Array(16)
  for (let i = 0; i < 16; i++) state[i] = block[offset + i] ^ schedule[i]
  for (let round = 1; round <= 10; round++) {
    // SubBytes + ShiftRows
    const shifted = new Uint8Array(16)
    for (let column = 0; column < 4; column++) {
      for (let row = 0; row < 4; row++) {
        shifted[4 * column + row] = SBOX[state[4 * ((column + row) % 4) + row]]
      }
    }
    // MixColumns (skipped in the final round)
    if (round !== 10) {
      for (let column = 0; column < 4; column++) {
        const a0 = shifted[4 * column]
        const a1 = shifted[4 * column + 1]
        const a2 = shifted[4 * column + 2]
        const a3 = shifted[4 * column + 3]
        state[4 * column] = gmul(a0, 2) ^ gmul(a1, 3) ^ a2 ^ a3
        state[4 * column + 1] = a0 ^ gmul(a1, 2) ^ gmul(a2, 3) ^ a3
        state[4 * column + 2] = a0 ^ a1 ^ gmul(a2, 2) ^ gmul(a3, 3)
        state[4 * column + 3] = gmul(a0, 3) ^ a1 ^ a2 ^ gmul(a3, 2)
      }
    } else {
      state.set(shifted)
    }
    // AddRoundKey
    for (let i = 0; i < 16; i++) state[i] ^= schedule[16 * round + i]
  }
  out.set(state, offset)
}

function decryptBlock(schedule: Uint8Array, block: Uint8Array, offset: number, out: Uint8Array): void {
  const state = new Uint8Array(16)
  for (let i = 0; i < 16; i++) state[i] = block[offset + i] ^ schedule[160 + i]
  for (let round = 9; round >= 0; round--) {
    // InvShiftRows + InvSubBytes
    const shifted = new Uint8Array(16)
    for (let column = 0; column < 4; column++) {
      for (let row = 0; row < 4; row++) {
        shifted[4 * ((column + row) % 4) + row] = INV_SBOX[state[4 * column + row]]
      }
    }
    for (let i = 0; i < 16; i++) state[i] = shifted[i] ^ schedule[16 * round + i]
    if (round !== 0) {
      for (let column = 0; column < 4; column++) {
        const a0 = state[4 * column]
        const a1 = state[4 * column + 1]
        const a2 = state[4 * column + 2]
        const a3 = state[4 * column + 3]
        state[4 * column] = gmul(a0, 14) ^ gmul(a1, 11) ^ gmul(a2, 13) ^ gmul(a3, 9)
        state[4 * column + 1] = gmul(a0, 9) ^ gmul(a1, 14) ^ gmul(a2, 11) ^ gmul(a3, 13)
        state[4 * column + 2] = gmul(a0, 13) ^ gmul(a1, 9) ^ gmul(a2, 14) ^ gmul(a3, 11)
        state[4 * column + 3] = gmul(a0, 11) ^ gmul(a1, 13) ^ gmul(a2, 9) ^ gmul(a3, 14)
      }
    }
  }
  out.set(state, offset)
}

const BLOCK_LIMIT = 1_048_576

export function createCbc(
  key: Uint8Array,
  iv: Uint8Array,
  encrypt: boolean
): { update(bytes: Uint8Array): Uint8Array; finish(): Uint8Array } {
  if (key.length !== 16 || iv.length !== 16) throw new Error('Invalid SAP AES key')
  const schedule = expandKey(key)
  const chain = new Uint8Array(iv)
  let total = 0
  return {
    update(bytes: Uint8Array): Uint8Array {
      if ((bytes.length & 15) !== 0) throw new Error('Invalid SAP AES blocks')
      total += bytes.length
      if (total > BLOCK_LIMIT) throw new Error('Invalid SAP AES blocks')
      const out = new Uint8Array(bytes.length)
      for (let offset = 0; offset < bytes.length; offset += 16) {
        if (encrypt) {
          for (let i = 0; i < 16; i++) chain[i] = bytes[offset + i] ^ chain[i]
          encryptBlock(schedule, chain, 0, chain)
          out.set(chain, offset)
        } else {
          const block = bytes.subarray(offset, offset + 16)
          decryptBlock(schedule, block, 0, out.subarray(offset))
          for (let i = 0; i < 16; i++) out[offset + i] ^= chain[i]
          chain.set(block)
        }
      }
      return out
    },
    finish(): Uint8Array {
      return new Uint8Array(0)
    },
  }
}

/** AES-128-CBC over whole blocks, without padding. */
export function cbc(bytes: Uint8Array, key: Uint8Array, iv: Uint8Array, encrypt: boolean): Uint8Array {
  if (bytes.length === 0) throw new Error('Invalid SAP AES blocks')
  return createCbc(key, iv, encrypt).update(bytes)
}

/**
 * RSA-OAEP (SHA-1) with an explicit seed. WebCrypto always picks a fresh seed,
 * which SAP does not allow, so the OAEP encoding is built here and only the
 * public exponentiation stays local.
 */
export function rsaOaep(
  message: Uint8Array,
  seed: Uint8Array,
  modulus: Uint8Array,
  exponent: Uint8Array
): Uint8Array {
  if (message.length > 214 || seed.length !== 20 || modulus.length !== 256) {
    throw new Error('Invalid SAP RSA inputs')
  }
  const mask = (input: Uint8Array, count: number): Uint8Array => {
    const blocks = Math.ceil(count / 20)
    const out = new Uint8Array(blocks * 20)
    for (let index = 0; index < blocks; index++) out.set(sha1(input, be32(index)), 20 * index)
    return out.subarray(0, count)
  }
  // EME-OAEP with a caller-supplied seed, in the exact shape the reference
  // signs: EM = 0x00 || maskedSeed || maskedDatabase, where the database is
  // SHA1("") || zero padding || 0x01 || message masked with MGF1(seed) and the
  // seed is masked with MGF1(maskedDatabase). Note the length: the reference
  // pads 214 - message.len() zero bytes *after* the 20-byte digest and then
  // appends the separator, so the database is 20 + (214 - message.len()) + 1
  // bytes and EM is 256 only for the 36-byte SAP key material. For any shorter
  // message the block is longer than RFC 8017 allows. Apple's setup service
  // accepts exactly this block, so keep the arithmetic unless new reference
  // vectors say otherwise.
  const database = new Uint8Array(20 + (214 - message.length) + 1)
  database.set(sha1(new Uint8Array(0)))
  database[20 + (214 - message.length)] = 1
  const block = concat(database, message)
  const maskedDatabase = xor(block, mask(seed, block.length))
  const maskedSeed = xor(seed, mask(maskedDatabase, 20))
  const encoded = concat(new Uint8Array(1), maskedSeed, maskedDatabase)
  if (encoded.length !== modulus.length) throw new Error('Invalid SAP RSA inputs')

  const base = bytesToBigInt(encoded)
  const n = bytesToBigInt(modulus)
  const e = bytesToBigInt(exponent)
  if (base >= n || e < 3n || (e & 1n) === 0n) throw new Error('Invalid SAP RSA key')
  return bigIntToBytes(modPow(base, e, n), 256)
}

function bytesToBigInt(bytes: Uint8Array): bigint {
  let value = 0n
  for (const byte of bytes) value = (value << 8n) | BigInt(byte)
  return value
}

function bigIntToBytes(value: bigint, length: number): Uint8Array {
  const out = new Uint8Array(length)
  let remaining = value
  for (let i = length - 1; i >= 0; i--) {
    out[i] = Number(remaining & 0xffn)
    remaining >>= 8n
  }
  if (remaining !== 0n) throw new Error('Invalid SAP RSA output')
  return out
}

function modPow(base: bigint, exponent: bigint, modulus: bigint): bigint {
  let result = 1n
  let factor = base % modulus
  let power = exponent
  while (power > 0n) {
    if (power & 1n) result = (result * factor) % modulus
    factor = (factor * factor) % modulus
    power >>= 1n
  }
  return result
}
