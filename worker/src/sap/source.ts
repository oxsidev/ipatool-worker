// Address-independent SAP source expansion (port of server/src/sap/source.rs,
// itself a port of AssppWeb source.ts / ApplePackage).
//
// The 256-byte white-box material blocks below are kept as typed arrays: the
// expansion is only computed once per login, but it allocates several 256-entry
// lookup tables and the extra copies dominate the cost when plain arrays are
// used.

import type { Tables } from './tables'

export const INITIAL_ORDER = [13, 0, 11, 10, 6, 12, 15, 1, 5, 14, 2, 4, 3, 8, 9, 7]
export const TERMINAL_ORDER = [13, 4, 8, 9, 14, 1, 7, 15, 12, 2, 6, 0, 11, 3, 10, 5]

function linear(value: number, basis: number[], constant: number): number {
  let result = constant
  for (let bit = 0; bit < basis.length; bit++) {
    if (value & (1 << bit)) result ^= basis[bit]
  }
  return result >>> 0
}

/**
 * `(value * value + 1) mod modulus` for a 32-bit `value` and `modulus` just
 * below 2^32. The square needs 64 bits, so it is split into 16-bit limbs to stay
 * inside the exactly representable range instead of relying on Math.imul.
 */
function squarePlusOne(value: number, modulus: number): number {
  const low = value & 0xffff
  const high = value >>> 16
  // value = high * 2^16 + low, so value^2 = high^2 * 2^32 + 2 * high * low * 2^16 + low^2.
  // Only the low 32 bits are needed, and (2^32 mod m) is small enough to keep
  // every intermediate under 2^53.
  const highSquare = (high * high) % modulus
  const shift = 0x100000000 % modulus
  const cross = ((2 * high * low) % modulus) * (0x10000 % modulus) % modulus
  const combined = (highSquare * shift + cross + (low * low + 1) % modulus) % modulus
  return combined
}

export interface PreparedSource {
  material: Uint8Array
  auxiliary0: Uint32Array
  auxiliary1: Uint32Array
  cache2: Uint8Array
  cache3: Uint8Array
  projectionMask: number
  selectors: number[]
  initialCache: Uint32Array
  terminalCache: Uint32Array
}

const LENGTHS = 16
const COLUMNS = 11

export function prepareSource(source: Uint8Array, tables: Tables): PreparedSource {
  if (source.length !== 576) throw new Error('Invalid SAP session source')

  const lengths: Uint8Array[] = []
  for (let i = 0; i < LENGTHS; i++) lengths.push(new Uint8Array(COLUMNS))

  const banks = [0xe0, 0xf0, 0xc0]
  const moduli = [
    [7, 27, 47, 77],
    [9, 29, 49, 79],
    [5, 25, 45, 75],
  ]
  const lengthTable = [3, 3, 5, 1]
  for (let column = 0; column < COLUMNS; column++) {
    const group = Math.floor(column / 4)
    const bank = banks[group]
    for (let block = 0; block < 4; block++) {
      const at = 4 * (column % 4) + block
      const value = source[0x30 + at] ^ source[bank + at]
      for (let lane = 0; lane < 4; lane++) {
        lengths[4 * block + lane][column] = lengthTable[(value % moduli[group][lane]) & 3]
      }
    }
    let cost = 0
    for (const row of lengths) cost += row[column]
    let row = (source[0x31] ^ source[0xc1]) & 15
    while (cost > 32) {
      cost -= lengths[row][column] - 1
      lengths[row][column] = 1
      row = (row + 5) & 15
    }
  }

  const selectors: number[] = []
  for (let index = 0; index < 8; index++) {
    const value = source[0xe0 + index] ^ source[0xf0 + index]
    selectors.push(value % 7, Math.floor(value / 7) % 7)
  }

  const size = ((source[0xfa] ^ source[0xca]) << 8) | (source[0xf3] ^ source[0xc3])
  if (size === 0) throw new Error('Invalid SAP inverse cache')
  let seed = 0
  for (const [a, b] of [
    [0xea, 0xfa],
    [0xe4, 0xf4],
    [0xed, 0xfd],
    [0xe6, 0xf6],
  ]) {
    seed = ((seed << 8) | (source[a] ^ source[b])) >>> 0
  }
  const states: number[] = []
  let state = seed
  for (let i = 0; i < 13; i++) {
    // (state * state + 1) mod 0xfffffffb. The square needs 64 bits, so it is
    // assembled from 16-bit halves; Math.imul alone would truncate it and
    // produce a different state chain.
    state = squarePlusOne(state, 0xfffffffb)
    states.push(state)
  }
  let mask = 1 << (seed & 7)
  // Shift by the full lane offset: Rust's `1u32 << (8 * lane + (state & 7))`
  // never wraps beyond bit 31, so masking the sum with 31 first (a common
  // translation) would silently move bits.
  for (let lane = 1; lane < 4; lane++) mask |= 1 << (8 * lane + (states[lane - 1] & 7))
  mask >>>= 0
  const basis = states.slice(3, 11)
  const header = states[11]
  state = states[12]

  const cache = new Uint8Array(size)
  for (let index = 0; index < size; index++) {
    cache[index] = source[(index + 3 * source[index % 576] + 2) % 576] ^ 0xd6
  }
  const words = new Uint32Array(256)
  for (let index = 0; index < 256; index++) {
    let word = (header ^ (state & mask)) >>> 0
    for (let bit = 0; bit < basis.length; bit++) {
      if (index & (1 << bit)) word ^= basis[bit]
    }
    words[index] = word >>> 0
    cache[((word & ~mask) >>> 0) % size] = (index ^ 0xd6) & 255
    const value = (state ^ 0x63) >>> 0
    const correction = index !== 0 && state & 0x80000000 ? 512 : 0
    const position = ((17 * Math.floor(value / 16) + 3 * (value & 15) + 176 + correction) % 576) >>> 0
    state = 0
    for (let byte = 0; byte < 4; byte++) {
      state |= source[(position + byte) % 576] << (8 * byte)
    }
    state >>>= 0
  }

  const auxiliary0 = new Uint32Array(256)
  const auxiliary1 = new Uint32Array(256)
  const basis0 = [0x3c, 0x44, 0x73, 0xcc, 0x50, 0xba, 0x9e, 0xee]
  const basis1 = [0x9f, 0x72, 0xe1, 0x3b, 0xdd, 0x31, 0x24, 0x8f]
  for (let index = 0; index < 256; index++) {
    auxiliary0[linear(index, basis0, 0)] = (words[index] ^ 0xd90b5d96) >>> 0
    auxiliary1[linear(index, basis1, 0)] = (words[index] ^ 0xaa8095ee) >>> 0
  }
  const basis2 = [0xe3, 0x34, 0xda, 0x73, 0xb4, 0xa0, 0x4f, 0x2b]
  const basis3 = [0x1f, 0x35, 0x3b, 0xf7, 0xd9, 0xad, 0xd4, 0x93]
  const cache2 = new Uint8Array(size)
  const cache3 = new Uint8Array(size)
  for (let index = 0; index < size; index++) {
    cache2[index] = linear(cache[index], basis2, 0xc0) & 255
    cache3[index] = (linear(cache[index], basis3, 0x47) ^ ((index >> 2) & 255)) & 255
  }

  const operand = (row: number, position: number, length: number, base: number, column: number): number => {
    let key = 0
    for (let byte = 0; byte < length; byte++) {
      const at = base + position + byte
      const value = at < source.length ? source[at] : 0
      key ^= value ^ tables.padColumns[column][(position + byte) % 16] ^ tables.padRows[column][row]
    }
    return key & 255
  }

  const buildCache = (column: number, base: number, order: number[], bias: number): Uint32Array => {
    const result = new Uint32Array(16)
    let position = 0
    for (let row = 0; row < order.length; row++) {
      const length = lengths[row][column]
      if (length !== 1) {
        result[order[row]] = (words[operand(row, position, length, base, column)] ^ bias) >>> 0
      }
      position += length
    }
    return result
  }
  const initialCache = buildCache(10, 0x1a0, INITIAL_ORDER, (states[11] ^ 0xe62818fc) >>> 0)
  const terminalCache = buildCache(0, 0x40, TERMINAL_ORDER, 0xaf615514)

  const material = new Uint8Array(576)
  for (const [destination, origin] of [
    [0x20, 0xf0],
    [0x70, 0xe0],
    [0x120, 0xd0],
    [0x130, 0x220],
    [0x140, 0x110],
    [0x150, 0x100],
    [0x160, 0x80],
    [0x170, 0x120],
    [0x180, 0x20],
    [0x190, 0x90],
    [0x1a0, 0x190],
    [0x1b0, 0x230],
    [0x1e0, 0xc0],
    [0x1f0, 0x30],
  ]) {
    material.set(source.subarray(origin, origin + 16), destination)
  }
  const offsets = [2, 12, 6, 16, 0, 8, 22, 28, 4, 26, 18, 10, 20, 30, 24, 14]
  let walk = 0
  for (const [column, base, destination] of [
    [1, 0xa0, 0x200],
    [2, 0x200, 0x1c0],
    [3, 0x60, 0xc0],
    [4, 0, 0],
    [5, 0x1c0, 0x50],
    [6, 0x130, 0x80],
    [7, 0x1e0, 0xa0],
    [8, 0x170, 0x30],
    [9, 0x150, 0x100],
  ]) {
    let position = 0
    for (let row = 0; row < offsets.length; row++) {
      const length = lengths[row][column]
      const key = operand(row, position, length, base, column)
      walk = (walk + base + position) % 576
      let first = source[walk]
      walk = (walk + base + position + 1) % 576
      first = (first + source[walk]) & 255
      const at = destination + offsets[row]
      material[at] = first
      material[at + 1] = (key - first) & 255
      position += length
    }
  }

  return {
    material,
    auxiliary0,
    auxiliary1,
    cache2,
    cache3,
    projectionMask: ~mask >>> 0,
    selectors,
    initialCache,
    terminalCache,
  }
}
