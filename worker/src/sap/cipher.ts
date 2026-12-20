// SAP white-box block cipher (port of server/src/sap/cipher.rs, itself a port
// of AssppWeb cipher.ts / ApplePackage).
//
// This is not AES: it is a keyed 16-byte block transformation whose round
// structure is derived from the per-session 576-byte "source" blob that Apple
// returns during the setup handshake. Only the fixed tables and permutations
// come from ./tables.

import { prepareSource, INITIAL_ORDER, TERMINAL_ORDER, type PreparedSource } from './source'
import type { Tables } from './tables'
const TERMINAL_DESTINATIONS = [13, 5, 10, 2, 14, 1, 11, 8, 6, 9, 0, 15, 4, 7, 3, 12]

export class SapCipher {
  private readonly tables: Tables
  private readonly source: PreparedSource
  private readonly seeds: number[]
  private readonly rawWords: number[][]
  private readonly roundKeys: Uint8Array[]
  private readonly terminalWords: Uint32Array[]
  private readonly initialTables: Uint8Array[]
  private readonly carryFrames: Uint8Array[]
  private readonly terminalCache: Uint8Array
  private readonly laneKeys: number[]
  /** Index into `tables.bytes` for each stage and lane. */
  private readonly nonlinear: number[][]

  constructor(input: Uint8Array, tables: Tables) {
    this.tables = tables
    const source = prepareSource(input, tables)
    this.source = source
    const m = source.material

    const pairWord = (at: number, mask: number): number => {
      let word = 0
      for (let byte = 0; byte < 4; byte++) {
        word |= (m[at + byte] ^ m[0x120 + ((mask + byte) % 16)]) << (8 * byte)
      }
      return word >>> 0
    }

    const initial = Uint32Array.from(source.initialCache)
    const terminal = Uint32Array.from(source.terminalCache)
    for (let row = 0; row < INITIAL_ORDER.length; row++) {
      const slot = INITIAL_ORDER[row]
      if (initial[slot] === 0) initial[slot] = (pairWord(0x180 + 4 * row, 4 * (row % 4)) ^ 0xe62818fc) >>> 0
    }
    for (let row = 0; row < TERMINAL_ORDER.length; row++) {
      const slot = TERMINAL_ORDER[row]
      if (terminal[slot] === 0) {
        const offset = row < 5 ? 0 : row < 13 ? 4 : 8
        terminal[slot] = (pairWord(0x130 + 4 * row + offset, 4 * row + offset) ^ 0xaf615514) >>> 0
      }
    }

    const initialField = new Uint8Array(16)
    for (let index = 0; index < 16; index++) {
      const left = (3 * index + 7) % 16
      const right = (11 * index + 2) % 16
      initialField[index] = ((m[0x1e0 + left] ^ m[0x70 + left]) - (m[0x20 + right] ^ m[0x70 + right]) ^ 0x2d) & 255
    }
    this.seeds = [
      m[0x1f2] ^ m[0x72],
      m[0x1f7] ^ m[0x1e7],
      0x24,
      m[0x1eb] ^ m[0x2b],
      m[0x75] ^ m[0x1f5],
      0x11,
      m[0x23] ^ m[0x73],
    ]

    const rawWords: number[][] = []
    for (let row = 0; row < 9; row++) {
      const physical: number[] = []
      for (let column = 0; column < 4; column++) {
        const index = 4 * row + 36 * column
        physical.push((pairWord(0x130 + index, index) + 0x2186d6ff) >>> 0)
      }
      rawWords.push([physical[1], physical[3], physical[0], physical[2]])
    }
    rawWords.reverse()
    this.rawWords = rawWords

    const pairs = [
      [0, 1],
      [8, 9],
      [22, 23],
      [28, 29],
      [20, 21],
      [30, 31],
      [24, 25],
      [14, 15],
      [2, 3],
      [12, 13],
      [6, 7],
      [16, 17],
      [4, 5],
      [26, 27],
      [18, 19],
      [10, 11],
    ]
    this.roundKeys = [0x100, 0x30, 0xa0, 0x80, 0x50, 0, 0xc0, 0x1c0, 0x200].map((offset) => {
      const key = new Uint8Array(16)
      for (let lane = 0; lane < 16; lane++) {
        key[lane] = (m[offset + pairs[lane][0]] + m[offset + pairs[lane][1]]) & 255
      }
      return key
    })

    const terminalWords: Uint32Array[] = []
    for (let slot = 0; slot < 16; slot++) {
      const mask = ((m[0x1f0 + slot] ^ m[0x70 + slot]) + (m[0x20 + slot] ^ m[0x70 + slot])) & 255
      const indices = tables.bytes[40 + ((79 * slot) % 144)]
      const words = new Uint32Array(256)
      for (let index = 0; index < 256; index++) {
        words[index] = source.auxiliary0[(indices[index] ^ mask) & 255]
      }
      terminalWords.push(words)
    }
    this.terminalWords = terminalWords

    const byteCaches: Uint8Array[] = []
    for (let slot = 0; slot < 16; slot++) {
      const index = (13 * slot) % 16
      const mask = (((m[0x1e0 + index] ^ m[0x70 + index]) - (m[0x20 + index] ^ m[0x70 + index])) ^ 0xfe) & 255
      const table = tables.bytes[184 + ((9 * slot) % 16)]
      const values = new Uint8Array(source.cache2.length)
      for (let i = 0; i < source.cache2.length; i++) values[i] = table[(source.cache2[i] ^ mask) & 255]
      byteCaches.push(values)
    }
    const initialTables: Uint8Array[] = []
    for (let slot = 0; slot < 16; slot++) {
      const result = new Uint8Array(256)
      const starting = initial[INITIAL_ORDER[slot]]
      const cache = byteCaches[(5 * slot) % 16]
      for (let byte = 0; byte < 256; byte++) {
        const word = (source.auxiliary1[byte ^ 0x2d] ^ starting) >>> 0
        const index = ((((word ^ 0x4ca88d12) >>> 0) & source.projectionMask) >>> 0) % source.cache2.length
        result[byte] = cache[index]
      }
      initialTables.push(result)
    }
    this.initialTables = initialTables

    const fieldWords = [
      rawWords[3][2],
      rawWords[3][0],
      rawWords[3][3],
      rawWords[3][1],
    ].map((word) => (word + 0xde792901) >>> 0)
    const updatedField = new Uint8Array(16)
    for (let index = 0; index < 16; index++) {
      const modulus = [233, 239, 241, 251][index % 4]
      updatedField[index] =
        initialField[index] ^
        tables.masks[index % 4][fieldWords[Math.floor(index / 4)] % modulus] ^
        [0xf6, 0x19, 0x50, 0x8e][index % 4]
    }
    const pick = (field: Uint8Array, indices: number[]): Uint8Array =>
      Uint8Array.from(indices.map((index) => field[index]))
    this.carryFrames = [
      pick(initialField, [0, 2, 11, 12]),
      pick(updatedField, [6, 1, 3, 14]),
      pick(updatedField, [8, 9, 13, 15]),
    ]
    const terminalCache = new Uint8Array(source.cache3.length)
    for (let index = 0; index < source.cache3.length; index++) {
      terminalCache[index] = source.cache3[index] ^ ((index >> 2) & 255) ^ 0xfa
    }
    this.terminalCache = terminalCache

    const coefficientOrder = [3, 1, 6, 8, 10, 4, 0, 12, 7, 2, 13, 5, 14, 15, 9, 11]
    this.laneKeys = []
    for (let lane = 0; lane < 16; lane++) {
      this.laneKeys.push(
        (terminal[coefficientOrder[lane]] ^
          source.auxiliary0[(updatedField[TERMINAL_DESTINATIONS[lane]] ^ 0x2d) & 255] ^
          0xaf615514) >>>
          0
      )
    }
    const keyOrder = [12, 0, 1, 8, 5, 7, 9, 4, 2, 14, 11, 13, 3, 10, 15, 6]
    const rounds = [2, 4, 8, 3, 7, 2, 6, 1, 5, 0, 4, 8, 3, 7, 2, 6]
    const positionOrder = [4, 0, 15, 8, 11, 9, 7, 12, 14, 2, 5, 3, 13, 6, 1, 10]
    this.nonlinear = []
    for (let stage = 0; stage < 8; stage++) {
      const result: number[] = new Array(16).fill(0)
      for (let lane = 0; lane < positionOrder.length; lane++) {
        const position = positionOrder[lane]
        const round = (rounds[position] + 2 * stage) % 9
        result[keyOrder[lane]] = 40 + 16 * round + position
      }
      this.nonlinear.push(result)
    }
  }

  encrypt(block: Uint8Array): Uint8Array {
    if (block.length !== 16) throw new Error('SAP cipher requires a 16-byte block')
    const tables = this.tables
    const source = this.source
    const masked = new Uint8Array(16)
    for (let index = 0; index < 16; index++) masked[index] = block[index] ^ 0x2d

    let state = new Uint8Array(17)
    const initialDestinations = [4, 5, 1, 13, 15, 0, 9, 8, 16, -1, 12, 10, 11, 3, 2, 14]
    for (let index = 0; index < initialDestinations.length; index++) {
      const destination = initialDestinations[index]
      if (destination >= 0) state[destination] = this.initialTables[index][masked[index]]
    }
    state[6] = state[4] ^ state[14] ^ state[15]
    state[7] = state[6] ^ this.initialTables[9][masked[9]]

    const carries = new Uint8Array(3)
    for (let index = 0; index < 3; index++) {
      const frame = this.carryFrames[index]
      const offset = 4 * index
      let value = ((frame[0] ^ 0x2d) + (masked[offset] ^ [0x20, 0x26, 0x28][index]) - (frame[1] ^ 0x2d)) & 255
      value ^= masked[offset + 1] ^ 0x2d
      value = (value + (frame[2] ^ 0x2d) - (masked[offset + 2] ^ 0x2d)) & 255
      carries[index] = ((value ^ frame[3] ^ 0x2d) + (masked[offset + 3] ^ 0x2d)) & 255
    }

    const expanded = new Uint8Array(17)
    for (let index = 0; index < 17; index++) {
      expanded[index] = (((masked[(3 + 7 * index) % 16] ^ 0x2d) + index) & 255) ^ 0x2d
    }

    const slices: Uint8Array[] = new Array(9)
    slices[0] = expanded
    slices[8] = expanded
    const indexSources = [15, 5, 2, 10, 11, 7, 9, 13, 4, 3, 12, 8, 16, 0, 1, 14]
    const firstTables = [28, 39, 50, 61, 28, 39, 50, 61, 56, 67, 6, 17, 56, 67, 6, 17]
    const columns = [1, 3, 1, 2, 3, 3, 2, 3, -1, 0, 2, 0, 0, 2, 1, 0, 1]
    const shifts = [24, 0, 8, 0, 8, 24, 24, 16, 0, 8, 8, 16, 0, 16, 0, 24, 16]
    const masks = [0x2d, 0x2d, 0x2d, 0x2d, 0x2d, 0x2d, 0x2d, 0x2d, 0, 0xa0, 0x2d, 0x75, 0x32, 0, 0x2d, 0xbb, 0x2d]
    const previousStage = [8, 0, 0, 1, 1, 1, 4, 2, 2]
    const nonlinearDestinations = [0, 2, 3, 4, 5, 8, 9, 10, 11, 12, 13, 14, 15, 16]
    const lookupOrder = [9, 6, 1, 0, 5, 3, 14, 7, 12, 2, 15, 11, 4, 8]
    const lookupInputs = [9, 16, 2, 3, 10, 15, 11, 5, 14, 7, 6, 0, 12, 1]
    const finalPositions = [4, 10, -1, 7, 11, 2, 0, 1, 16, 9, 3, 6, 12, 5, 15, 14]

    for (let stage = 0; stage < 9; stage++) {
      const carry = carries[stage < 4 ? 0 : stage < 8 ? 1 : 2]
      const previous = slices[previousStage[stage]]
      const key = this.roundKeys[stage]
      const accumulators = this.rawWords[stage].map((word) => (word + 0xde792901) >>> 0)
      accumulators[0] = (accumulators[0] ^ 0x96588d1f) >>> 0
      for (let lane = 0; lane < 16; lane++) {
        const index = state[indexSources[lane]] ^ key[lane] ^ (lane === 5 ? state[6] : 0)
        const table = ((firstTables[lane] - 16 * stage + 144) % 72 + 72) % 72
        accumulators[Math.floor(lane / 4)] = (accumulators[Math.floor(lane / 4)] ^ tables.words[table][index]) >>> 0
      }

      const mixed = new Uint8Array(17)
      for (let position = 0; position < 17; position++) {
        if (position !== 8) {
          mixed[position] = ((accumulators[columns[position]] >>> shifts[position]) & 255) ^ masks[position]
        }
      }
      mixed[8] =
        previous[16] ^
        previous[8] ^
        ((accumulators[0] >>> 16) & 255) ^
        0x75 ^
        state[9] ^
        key[6] ^
        carry
      mixed[13] ^= mixed[8]

      if (stage === 8) {
        const coupled = mixed[8] ^ mixed[13]
        const left = ((((mixed[12] ^ 0x31) + 0x6a) ^ 0x2d) - 0x80) | 0
        let middle = ((mixed[14] ^ 0xd2) + 0x4c + left) & 255
        middle = (((middle ^ mixed[13]) + 1) ^ 0x7e) & 255
        const mixing = (middle + (mixed[15] ^ 0x2d)) & 255
        const result = new Uint8Array(16)
        for (let lane = 0; lane < 16; lane++) result[lane] = this.seeds[source.selectors[lane]]
        for (let lane = 0; lane < 16; lane++) {
          const position = finalPositions[lane]
          const index = position < 0 ? coupled : (mixed[position] ^ 0x2d) & 255
          const destination = TERMINAL_DESTINATIONS[lane]
          let word = this.terminalWords[destination][index]
          if (position < 0) {
            const aux = source.auxiliary0
            word = (word ^ aux[(coupled ^ mixing) & 255] ^ aux[mixing] ^ aux[coupled] ^ aux[0]) >>> 0
          }
          word = (word ^ this.laneKeys[lane]) >>> 0
          result[destination] ^= this.terminalCache[((word & source.projectionMask) >>> 0) % this.terminalCache.length]
        }
        for (let lane = 0; lane < 16; lane++) result[lane] ^= 0x2d
        return result
      }

      slices[stage] = mixed
      const nonlinear = this.nonlinear[stage]
      const next = new Uint8Array(17)
      for (let lane = 0; lane < nonlinearDestinations.length; lane++) {
        next[nonlinearDestinations[lane]] =
          tables.bytes[nonlinear[lookupOrder[lane]]][(mixed[lookupInputs[lane]] ^ 0x2d) & 255]
      }
      next[1] = tables.bytes[nonlinear[10]][(mixed[8] ^ mixed[13]) & 255]
      next[6] = carry ^ next[3] ^ next[4] ^ next[5]
      next[7] = next[6] ^ tables.bytes[nonlinear[13]][(mixed[4] ^ 0x2d) & 255]
      state = next
    }
    throw new Error('Invalid SAP cipher stage')
  }
}
