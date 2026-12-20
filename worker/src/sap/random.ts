// Port of ApplePackage's rng_f1.c (via AssppWeb random.ts) — the deterministic
// Mersenne-like generator SAP seeds from a time/entropy tuple. All arithmetic
// wraps at 32 bits.

import type { Tables } from './tables'

const N = 624

export class SapRandom {
  readonly words = new Uint32Array(N)
  cursor = 0

  word(): number {
    const words = this.words
    for (let index = 0; index < N; index++) {
      const value = (words[index] & 0x80000000) | (words[(index + 1) % N] & 0x7fffffff)
      words[index] =
        (words[(index + 397) % N] ^ (value >>> 1) ^ (value & 1 ? 0x9908b0df : 0)) >>> 0
    }
    if (this.cursor >= N) this.cursor = 0
    let value = words[this.cursor]
    this.cursor += 1
    value = (value ^ (value >>> 11)) >>> 0
    value = (value ^ ((value << 7) & 0x9d2c5680)) >>> 0
    value = (value ^ ((value << 15) & 0xefc60000)) >>> 0
    return (value ^ (value >>> 18)) >>> 0
  }

  fill(seed: number, address: number, table: Uint8Array, mask: number, count: number): Uint8Array {
    const output = new Uint8Array(count)
    let remaining = count
    while (remaining > 0) {
      const word = this.word()
      let shift = 0
      while (shift < 32 && remaining > 0) {
        let hash = (seed ^ (address + remaining - 1)) & 0x7fffffff
        hash = Math.imul(hash >>> 0, 0x84edb2eb) >>> 0
        hash = (hash ^ (hash >>> 16)) >>> 0
        hash = Math.imul(hash, 0x84edb2eb) >>> 0
        const value = ((word >>> shift) ^ hash ^ table[(hash >>> 24) & 255] ^ mask) & 255
        output[remaining - 1] = value
        if (value !== 0) remaining -= 1
        shift += 8
      }
    }
    return output
  }

  initialize(entropy: number[], seconds: number, microseconds: number, tables: Tables): Uint32Array {
    if (!(microseconds >= 0 && microseconds < 1_000_000)) throw new Error('Invalid SAP entropy or time')
    // Uint32Array semantics: values wrap modulo 2^32.
    const keys = [entropy[2] >>> 0, microseconds >>> 0, seconds >>> 0, entropy[1] >>> 0]
    const words = this.words
    words[0] = entropy[0] >>> 0
    for (let index = 1; index < N; index++) {
      const previous = words[index - 1]
      words[index] = (Math.imul((previous ^ (previous >>> 30)) >>> 0, 1812433253) + index) >>> 0
    }
    let index = 1
    let key = 0
    for (let step = 0; step < N; step++) {
      const previous = words[index - 1]
      // Note the grouping: the 1.66e6 multiply applies to the shifted previous
      // word only, then the current word is xored in. See random.rs.
      const mixed = Math.imul((previous ^ (previous >>> 30)) >>> 0, 1664525) >>> 0
      words[index] = ((words[index] ^ mixed) + keys[key] + key) >>> 0
      index += 1
      if (index === N) {
        words[0] = words[N - 1]
        index = 1
      }
      key += 1
      if (key === 4) {
        keys[0] = keys[0] ^ 0x200
        key = 0
      } else {
        keys[key] = keys[key] ^ 0x201
      }
    }
    for (let step = 0; step < 623; step++) {
      const previous = words[index - 1]
      const mixed = Math.imul((previous ^ (previous >>> 30)) >>> 0, 1566083941) >>> 0
      words[index] = ((words[index] ^ mixed) - index) >>> 0
      index += 1
      if (index === N) {
        words[0] = words[N - 1]
        index = 1
      }
    }
    words[0] = 0x80000000
    this.cursor = 0

    const pool = new Uint32Array(128)
    for (let i = 0; i < 128; i++) pool[i] = this.word()
    for (let step = 0; step < 64; step += 4) {
      const other = pool[pool[step] & 62]
      pool[step] = (pool[step] | ((~other << 16) >>> 0)) >>> 0
    }
    this.fill(pool[12], 0x7ff9b0, tables.initializeWhiten, 0x35, 1024)
    return pool
  }

  f1(seed: number, address: number, tables: Tables): Uint8Array {
    const material = new Uint8Array(78)
    material.set(this.fill(seed, address, tables.f1Whiten, 0x27, 60), 0)
    material.set(this.fill(seed, (address + 0xaa) >>> 0, tables.f1Whiten, 0x27, 18), 60)
    const pre = Uint8Array.from(tables.f1Template)
    pre.set(material.subarray(0, 60), 68)
    pre.set(material.subarray(60), 238)
    const g = tables.f1G
    const output = new Uint8Array(256)
    for (let half = 0; half < 2; half++) {
      let low = pre.slice(half * 128, half * 128 + 64)
      let high = pre.slice(half * 128 + 64, half * 128 + 128)
      for (let step = 0; step < 7; step++) {
        const state = new Uint8Array(80)
        state.set(high, 0)
        state.set(tables.f1Rc, 64)
        for (let index = 0; index < 80; index++) {
          state[index] = ((state[index] ^ 0x2d) + index) & 255
        }
        for (let index = 0; index < 80; index++) {
          state[index] = (g[0][state[index]] + 0x25 + index) & 255
        }
        for (const constant of [0x5d, 0xae, 0xff, 0x50]) {
          for (let index = 0; index < 80; index++) {
            state[index] ^= (constant + index + g[1][state[(index + 75) % 80]] + g[2][state[(index + 55) % 80]]) & 255
          }
        }
        for (let index = 0; index < 80; index++) {
          state[index] = (g[3][state[index]] + 0xc4 + index) & 255
        }
        const next = new Uint8Array(64)
        for (let index = 0; index < 64; index++) next[index] = low[index] ^ state[index]
        low = high
        high = next
      }
      for (let index = 0; index < 64; index++) {
        output[half * 128 + index] = low[index] ^ 0x2d
        output[half * 128 + 64 + index] = high[index] ^ 0x2d
      }
    }
    return output
  }
}
