// SAP F2 derivation (port of server/src/sap/f2.rs, itself a port of AssppWeb
// f2.ts / ApplePackage). Turns the 16-byte reply key plus the 16-byte session
// material into the 16-byte signature key.

import type { Tables } from './tables'
import { read32 } from './crypto'

function read32le(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)) >>> 0
}

export function deriveF2(key: Uint8Array, input: Uint8Array, tables: Tables): Uint8Array {
  if (key.length !== 16 || input.length !== 16) throw new Error('Invalid SAP F2 inputs')
  const bytes = tables.f2
  const encoded = new Uint8Array(16)
  for (let index = 0; index < 16; index++) encoded[index] = bytes[256 * index + key[index]]

  const words: number[] = []
  for (let index = 0; index < 4; index++) words.push(read32(encoded, 4 * index))

  for (const step of tables.expansion) {
    let word = 0
    for (const index of step.selection) word ^= words[index]
    word = ((word << 8) | (word >>> 24)) >>> 0
    word = (word ^ step.whitening) >>> 0
    let substituted = 0
    for (let position = 0; position < 4; position++) {
      const shift = 24 - 8 * position
      substituted |= bytes[4096 + 256 * position + ((word >>> shift) & 255)] << shift
    }
    words.push(substituted >>> 0)
  }

  const additions: Uint8Array[] = tables.keySelections.map((row) => {
    const result = new Uint8Array(16)
    for (let slot = 0; slot < row.length; slot++) {
      const selection = row[slot]
      let word = 0
      for (const index of selection.words) word ^= words[index]
      let byte = (word >>> selection.shift) & 255
      if (selection.linear >= 0) byte = bytes[17408 + 256 * selection.linear + byte]
      result[slot] = byte ^ selection.whitening
    }
    return result
  })

  let state = Uint8Array.from(additions[0])
  for (let position = 0; position < 16; position++) {
    state[tables.entryPositions[position]] ^= bytes[5120 + 256 * position + input[position]]
  }

  for (let round = 0; round < tables.mainRouting.length; round++) {
    const row = tables.mainRouting[round]
    const output = Uint8Array.from(additions[round + 1])
    for (let position = 0; position < row.length; position++) {
      const routing = row[position]
      const word = read32le(bytes, 13312 + 4 * (256 * routing.table + state[position]))
      for (let index = 0; index < routing.destinations.length; index++) {
        output[routing.destinations[index]] ^= (word >>> (24 - 8 * index)) & 255
      }
    }
    state = output
  }

  const output = Uint8Array.from(additions[10])
  for (let position = 0; position < 16; position++) {
    output[tables.finalPositions[position]] ^= bytes[9216 + 256 * position + state[position]]
  }
  for (let index = 0; index < 16; index++) output[index] ^= 0x2d
  return output
}
