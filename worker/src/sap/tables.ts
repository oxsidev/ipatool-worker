// Decoder for the fixed SAP algorithm tables (port of server/src/sap/tables.rs).
//
// The binary blobs come from scripts/build-sap-tables.py, which packs them into
// the gzip+base64 payload in ./tables-data. The F2 route tables, the F1
// substitutions and the padding columns are fixed permutations; they are
// declared here as plain data.

import { SAP_TABLES_GZIP_BASE64 } from './tables-data'

const FIELDS = [
  'bytes',
  'words',
  'masks',
  'f2',
  'ivWhiten',
  'f1Whiten',
  'f1Rc',
  'f1Template',
  'initializeWhiten',
  'exchangeWhiten',
  'f1G',
  'padRows',
  'padColumns',
] as const

type FieldName = (typeof FIELDS)[number]

const EXPECTED: Record<FieldName, number> = {
  bytes: 256 * 200,
  words: 1024 * 72,
  masks: 233 + 239 + 241 + 251,
  f2: 18432,
  ivWhiten: 256,
  f1Whiten: 256,
  f1Rc: 16,
  f1Template: 256,
  initializeWhiten: 256,
  exchangeWhiten: 256,
  f1G: 4 * 256,
  padRows: 11 * 16,
  padColumns: 11 * 16,
}

export interface ExpansionStep {
  selection: number[]
  whitening: number
}

export interface KeySelection {
  shift: number
  words: number[]
  whitening: number
  linear: number
}

export interface Routing {
  table: number
  destinations: number[]
}

export interface Tables {
  /** 200 byte tables of 256 entries. */
  bytes: Uint8Array[]
  /** 72 word tables of 256 little-endian u32 entries. */
  words: Uint32Array[]
  masks: Uint8Array[]
  f2: Uint8Array
  ivWhiten: Uint8Array
  f1Whiten: Uint8Array
  f1Rc: Uint8Array
  f1Template: Uint8Array
  f1G: Uint8Array[]
  initializeWhiten: Uint8Array
  exchangeWhiten: Uint8Array
  entryPositions: number[]
  finalPositions: number[]
  expansion: ExpansionStep[]
  keySelections: KeySelection[][]
  mainRouting: Routing[][]
  padRows: Uint8Array[]
  padColumns: Uint8Array[]
}

function decodeBase64(value: string): Uint8Array {
  const binary = atob(value)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i)
  return out
}

async function gunzip(input: Uint8Array): Promise<Uint8Array> {
  const copy = new ArrayBuffer(input.length)
  new Uint8Array(copy).set(input)
  const stream = new Response(copy).body!.pipeThrough(new DecompressionStream('gzip'))
  const buffer = await new Response(stream).arrayBuffer()
  return new Uint8Array(buffer)
}

function chunk(bytes: Uint8Array, size: number): Uint8Array[] {
  const out: Uint8Array[] = []
  for (let offset = 0; offset < bytes.length; offset += size) out.push(bytes.subarray(offset, offset + size))
  return out
}

/** Decode the unpacked table payload into the structures the algorithm uses. */
export function parseTables(payload: Uint8Array): Tables {
  let offset = 0
  const fields = {} as Record<FieldName, Uint8Array>
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength)
  for (const name of FIELDS) {
    const length = view.getUint32(offset, true)
    offset += 4
    if (length !== EXPECTED[name] || offset + length > payload.length) {
      throw new Error(`Invalid SAP algorithm tables (${name})`)
    }
    fields[name] = payload.subarray(offset, offset + length)
    offset += length
  }
  if (offset !== payload.length) throw new Error('Invalid SAP algorithm tables')

  const masks: Uint8Array[] = []
  let maskOffset = 0
  for (const length of [233, 239, 241, 251]) {
    masks.push(fields.masks.subarray(maskOffset, maskOffset + length))
    maskOffset += length
  }

  const words = new DataView(fields.words.buffer, fields.words.byteOffset, fields.words.length)
  const wordTables: Uint32Array[] = []
  for (let table = 0; table < 72; table++) {
    const entries = new Uint32Array(256)
    for (let index = 0; index < 256; index++) {
      entries[index] = words.getUint32(1024 * table + 4 * index, true)
    }
    wordTables.push(entries)
  }

  return {
    bytes: chunk(fields.bytes, 256),
    words: wordTables,
    masks,
    f2: fields.f2,
    ivWhiten: fields.ivWhiten,
    f1Whiten: fields.f1Whiten,
    f1Rc: fields.f1Rc,
    f1Template: fields.f1Template,
    f1G: chunk(fields.f1G, 256),
    initializeWhiten: fields.initializeWhiten,
    exchangeWhiten: fields.exchangeWhiten,
    entryPositions: ENTRY_POSITIONS,
    finalPositions: FINAL_POSITIONS,
    expansion: EXPANSION,
    keySelections: KEY_SELECTIONS.map((row) =>
      row.map(([shift, selected, whitening, linear]) => ({ shift, words: selected, whitening, linear }))
    ),
    mainRouting: MAIN_ROUTING.map((row) =>
      row.map(([table, destinations]) => ({ table, destinations }))
    ),
    padRows: chunk(fields.padRows, 16),
    padColumns: chunk(fields.padColumns, 16),
  }
}

let cached: Tables | null = null

/**
 * Inflate and decode the embedded tables. `DecompressionStream` is async, so
 * every caller that needs the tables has to go through this once; the result is
 * memoized for the isolate (Worker) or page (browser).
 */
export async function loadTables(): Promise<Tables> {
  if (cached) return cached
  cached = parseTables(await gunzip(decodeBase64(SAP_TABLES_GZIP_BASE64)))
  return cached
}

const ENTRY_POSITIONS = [3, 9, 6, 4, 13, 1, 11, 7, 5, 14, 0, 10, 8, 12, 15, 2]
const FINAL_POSITIONS = [0, 1, 4, 5, 8, 9, 12, 13, 2, 6, 10, 14, 3, 7, 11, 15]
const EXPANSION: ExpansionStep[] = [
  { selection: [3], whitening: 3848292762 },
    { selection: [0, 1, 2, 3, 4], whitening: 1186688082 },
    { selection: [1, 3, 5], whitening: 1196263439 },
    { selection: [2, 3, 6], whitening: 505840052 },
    { selection: [3, 7], whitening: 3350510537 },
    { selection: [0, 1, 2, 3, 4, 8], whitening: 1685036718 },
    { selection: [1, 3, 5, 9], whitening: 1704557219 },
    { selection: [2, 3, 6, 10], whitening: 1022522329 },
    { selection: [3, 7, 11], whitening: 3848292732 },
    { selection: [0, 1, 2, 3, 4, 8, 12], whitening: 1186688077 },
]
const KEY_SELECTIONS: [number, number[], number, number][][] = [
  [[8, [2], 187, -1], [16, [1], 44, -1], [0, [3], 31, -1], [24, [0], 80, -1], [0, [0], 34, -1], [24, [2], 118, -1], [8, [0], 77, -1], [0, [1], 207, -1], [24, [3], 205, -1], [16, [0], 116, -1], [0, [2], 198, -1], [8, [1], 208, -1], [16, [3], 50, -1], [24, [1], 28, -1], [16, [2], 117, -1], [8, [3], 101, -1]],
  [[8, [0, 1, 2, 4], 192, -1], [0, [0, 1, 2, 3, 4], 13, -1], [24, [0, 4], 35, -1], [16, [0, 1, 4], 253, -1], [16, [0, 1, 2, 4], 36, -1], [24, [0, 1, 4], 231, -1], [0, [0, 4], 231, -1], [0, [0, 1, 4], 212, -1], [24, [0, 1, 2, 4], 73, -1], [8, [0, 4], 171, -1], [16, [0, 1, 2, 3, 4], 186, -1], [8, [0, 1, 4], 82, -1], [0, [0, 1, 2, 4], 238, -1], [8, [0, 1, 2, 3, 4], 140, -1], [16, [0, 4], 125, -1], [24, [0, 1, 2, 3, 4], 92, -1]],
  [[16, [1, 5], 37, -1], [24, [0, 4, 5], 114, -1], [0, [1, 3, 5], 233, -1], [8, [0, 2, 4, 5], 237, -1], [0, [0, 4, 5], 21, -1], [0, [1, 5], 10, -1], [24, [0, 2, 4, 5], 220, -1], [16, [1, 3, 5], 187, -1], [8, [0, 4, 5], 127, -1], [0, [0, 2, 4, 5], 47, -1], [24, [1, 5], 20, -1], [16, [0, 2, 4, 5], 134, -1], [8, [1, 3, 5], 122, -1], [24, [1, 3, 5], 1, -1], [16, [0, 4, 5], 95, -1], [8, [1, 5], 54, -1]],
  [[0, [2, 3, 6], 224, -1], [0, [0, 4, 5, 6], 231, -1], [0, [0, 1, 4, 6], 38, -1], [24, [2, 3, 6], 186, -1], [16, [0, 4, 5, 6], 125, -1], [24, [0, 4, 5, 6], 242, -1], [16, [0, 1, 4, 6], 223, -1], [8, [1, 2, 5, 6], 112, -1], [0, [1, 2, 5, 6], 194, -1], [16, [1, 2, 5, 6], 222, -1], [24, [0, 1, 4, 6], 103, -1], [8, [2, 3, 6], 17, -1], [24, [1, 2, 5, 6], 58, -1], [8, [0, 4, 5, 6], 171, -1], [16, [2, 3, 6], 226, -1], [8, [0, 1, 4, 6], 134, -1]],
  [[0, [3, 7], 218, -1], [0, [0, 4, 5, 6, 7], 21, -1], [0, [1, 5, 7], 248, -1], [0, [2, 6, 7], 241, -1], [16, [1, 5, 7], 7, -1], [24, [1, 5, 7], 71, -1], [16, [2, 6, 7], 94, -1], [24, [0, 4, 5, 6, 7], 161, -1], [8, [2, 6, 7], 137, -1], [24, [2, 6, 7], 252, -1], [16, [3, 7], 59, -1], [8, [0, 4, 5, 6, 7], 127, -1], [8, [3, 7], 131, -1], [24, [3, 7], 199, -1], [16, [0, 4, 5, 6, 7], 95, -1], [8, [1, 5, 7], 226, -1]],
  [[0, [0, 1, 2, 3, 4, 8], 255, -1], [0, [0, 4, 5, 6, 7, 8], 231, -1], [0, [0, 1, 4, 6, 8], 212, -1], [0, [0, 1, 2, 4, 7, 8], 238, -1], [16, [0, 1, 2, 3, 4, 8], 152, -1], [24, [0, 1, 2, 4, 7, 8], 230, -1], [8, [0, 4, 5, 6, 7, 8], 171, -1], [24, [0, 4, 5, 6, 7, 8], 93, -1], [16, [0, 1, 4, 6, 8], 253, -1], [8, [0, 1, 2, 4, 7, 8], 192, -1], [24, [0, 1, 4, 6, 8], 155, -1], [16, [0, 1, 2, 4, 7, 8], 36, -1], [8, [0, 1, 2, 3, 4, 8], 88, -1], [24, [0, 1, 2, 3, 4, 8], 160, -1], [16, [0, 4, 5, 6, 7, 8], 125, -1], [8, [0, 1, 4, 6, 8], 82, -1]],
  [[0, [1, 3, 5, 9], 27, -1], [0, [0, 4, 5, 6, 7, 8, 9], 21, -1], [24, [0, 2, 4, 5, 8, 9], 140, -1], [16, [1, 3, 5, 9], 153, -1], [0, [1, 5, 7, 9], 10, -1], [8, [0, 4, 5, 6, 7, 8, 9], 127, -1], [24, [0, 4, 5, 6, 7, 8, 9], 241, -1], [16, [1, 5, 7, 9], 37, -1], [8, [0, 2, 4, 5, 8, 9], 237, -1], [24, [1, 5, 7, 9], 235, -1], [8, [1, 3, 5, 9], 174, -1], [16, [0, 2, 4, 5, 8, 9], 134, -1], [16, [0, 4, 5, 6, 7, 8, 9], 95, -1], [24, [1, 3, 5, 9], 173, -1], [8, [1, 5, 7, 9], 54, -1], [0, [0, 2, 4, 5, 8, 9], 47, -1]],
  [[24, [0, 1, 4, 6, 8, 10], 246, -1], [16, [1, 2, 5, 6, 9, 10], 222, -1], [8, [2, 3, 6, 10], 197, -1], [0, [0, 4, 5, 6, 7, 8, 9, 10], 231, -1], [16, [2, 3, 6, 10], 192, -1], [24, [1, 2, 5, 6, 9, 10], 251, -1], [0, [0, 1, 4, 6, 8, 10], 38, -1], [8, [0, 1, 4, 6, 8, 10], 134, -1], [16, [0, 4, 5, 6, 7, 8, 9, 10], 125, -1], [0, [1, 2, 5, 6, 9, 10], 194, -1], [24, [0, 4, 5, 6, 7, 8, 9, 10], 156, -1], [16, [0, 1, 4, 6, 8, 10], 223, -1], [8, [1, 2, 5, 6, 9, 10], 112, -1], [0, [2, 3, 6, 10], 18, -1], [8, [0, 4, 5, 6, 7, 8, 9, 10], 171, -1], [24, [2, 3, 6, 10], 215, -1]],
  [[0, [0, 4, 5, 6, 7, 8, 9, 10, 11], 21, -1], [16, [2, 6, 7, 10, 11], 94, -1], [8, [3, 7, 11], 87, -1], [24, [1, 5, 7, 9, 11], 94, -1], [0, [1, 5, 7, 9, 11], 248, -1], [24, [0, 4, 5, 6, 7, 8, 9, 10, 11], 41, -1], [24, [2, 6, 7, 10, 11], 36, -1], [24, [3, 7, 11], 114, -1], [16, [1, 5, 7, 9, 11], 7, -1], [16, [3, 7, 11], 25, -1], [16, [0, 4, 5, 6, 7, 8, 9, 10, 11], 95, -1], [8, [2, 6, 7, 10, 11], 137, -1], [8, [0, 4, 5, 6, 7, 8, 9, 10, 11], 127, -1], [8, [1, 5, 7, 9, 11], 226, -1], [0, [3, 7, 11], 40, -1], [0, [2, 6, 7, 10, 11], 241, -1]],
  [[24, [0, 4, 5, 6, 7, 8, 9, 10, 11, 12], 215, -1], [16, [0, 1, 4, 6, 8, 10, 12], 121, -1], [24, [0, 1, 4, 6, 8, 10, 12], 8, -1], [16, [0, 1, 2, 4, 7, 8, 11, 12], 160, -1], [24, [0, 1, 2, 4, 7, 8, 11, 12], 173, -1], [16, [0, 1, 2, 3, 4, 8, 12], 62, -1], [24, [0, 1, 2, 3, 4, 8, 12], 94, -1], [16, [0, 4, 5, 6, 7, 8, 9, 10, 11, 12], 249, -1], [8, [0, 1, 2, 4, 7, 8, 11, 12], 207, -1], [8, [0, 1, 2, 3, 4, 8, 12], 131, -1], [8, [0, 4, 5, 6, 7, 8, 9, 10, 11, 12], 164, -1], [8, [0, 1, 4, 6, 8, 10, 12], 93, -1], [0, [0, 1, 2, 3, 4, 8, 12], 45, -1], [0, [0, 4, 5, 6, 7, 8, 9, 10, 11, 12], 199, -1], [0, [0, 1, 4, 6, 8, 10, 12], 244, -1], [0, [0, 1, 2, 4, 7, 8, 11, 12], 206, -1]],
  [[24, [0, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13], 193, 0], [16, [0, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13], 198, 1], [8, [0, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13], 170, 2], [0, [0, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13], 71, 3], [24, [1, 5, 7, 9, 11, 13], 140, 0], [16, [1, 5, 7, 9, 11, 13], 192, 1], [8, [1, 5, 7, 9, 11, 13], 237, 2], [0, [1, 5, 7, 9, 11, 13], 78, 3], [24, [0, 2, 4, 5, 8, 9, 12, 13], 169, 0], [16, [0, 2, 4, 5, 8, 9, 12, 13], 54, 1], [8, [0, 2, 4, 5, 8, 9, 12, 13], 87, 2], [0, [0, 2, 4, 5, 8, 9, 12, 13], 154, 3], [24, [1, 3, 5, 9, 13], 127, 0], [16, [1, 3, 5, 9, 13], 19, 1], [8, [1, 3, 5, 9, 13], 115, 2], [0, [1, 3, 5, 9, 13], 183, 3]],
]
const MAIN_ROUTING: [number, number[]][][] = [
  [[0, [6, 9, 2, 14]], [1, [14, 6, 9, 2]], [2, [14, 9, 2, 6]], [3, [6, 14, 2, 9]], [2, [3, 11, 5, 7]], [3, [12, 4, 8, 0]], [0, [12, 0, 8, 4]], [2, [4, 0, 8, 12]], [3, [1, 10, 15, 13]], [1, [10, 1, 13, 15]], [2, [10, 13, 15, 1]], [0, [1, 13, 15, 10]], [1, [4, 12, 0, 8]], [3, [7, 3, 5, 11]], [1, [3, 7, 11, 5]], [0, [7, 11, 5, 3]]],
  [[0, [4, 8, 1, 14]], [2, [14, 8, 1, 4]], [3, [4, 14, 1, 8]], [1, [14, 4, 8, 1]], [1, [0, 5, 15, 10]], [3, [5, 0, 10, 15]], [2, [0, 15, 10, 5]], [2, [11, 3, 6, 9]], [3, [9, 11, 6, 3]], [0, [9, 3, 6, 11]], [1, [11, 9, 3, 6]], [0, [2, 12, 13, 7]], [2, [7, 12, 13, 2]], [0, [5, 15, 10, 0]], [1, [7, 2, 12, 13]], [3, [2, 7, 13, 12]]],
  [[1, [4, 1, 13, 5]], [3, [1, 4, 5, 13]], [2, [4, 13, 5, 1]], [0, [1, 13, 5, 4]], [2, [6, 15, 10, 2]], [2, [9, 7, 12, 8]], [3, [8, 9, 12, 7]], [1, [9, 8, 7, 12]], [0, [8, 7, 12, 9]], [2, [14, 11, 3, 0]], [3, [2, 6, 10, 15]], [1, [6, 2, 15, 10]], [0, [2, 15, 10, 6]], [3, [0, 14, 3, 11]], [1, [14, 0, 11, 3]], [0, [0, 11, 3, 14]]],
  [[2, [14, 11, 7, 1]], [2, [4, 15, 5, 2]], [2, [6, 8, 9, 3]], [3, [0, 10, 13, 12]], [1, [10, 0, 12, 13]], [3, [1, 14, 7, 11]], [1, [14, 1, 11, 7]], [0, [1, 11, 7, 14]], [2, [10, 12, 13, 0]], [1, [4, 2, 15, 5]], [3, [2, 4, 5, 15]], [0, [2, 15, 5, 4]], [3, [3, 6, 9, 8]], [0, [3, 8, 9, 6]], [1, [6, 3, 8, 9]], [0, [0, 12, 13, 10]]],
  [[2, [14, 6, 7, 1]], [2, [8, 15, 10, 2]], [2, [11, 9, 5, 3]], [2, [4, 12, 13, 0]], [1, [14, 1, 6, 7]], [3, [2, 8, 10, 15]], [1, [8, 2, 15, 10]], [3, [1, 14, 7, 6]], [0, [1, 6, 7, 14]], [3, [3, 11, 5, 9]], [1, [11, 3, 9, 5]], [0, [3, 9, 5, 11]], [0, [2, 15, 10, 8]], [3, [0, 4, 13, 12]], [1, [4, 0, 12, 13]], [0, [0, 12, 13, 4]]],
  [[2, [12, 5, 6, 1]], [2, [7, 14, 9, 4]], [2, [11, 8, 2, 15]], [2, [3, 10, 13, 0]], [1, [11, 15, 8, 2]], [3, [15, 11, 2, 8]], [0, [15, 8, 2, 11]], [3, [1, 12, 6, 5]], [1, [12, 1, 5, 6]], [0, [1, 5, 6, 12]], [3, [4, 7, 9, 14]], [1, [7, 4, 14, 9]], [0, [4, 14, 9, 7]], [3, [0, 3, 13, 10]], [1, [3, 0, 10, 13]], [0, [0, 10, 13, 3]]],
  [[2, [8, 14, 10, 3]], [2, [11, 7, 0, 6]], [3, [9, 1, 5, 12]], [1, [1, 9, 12, 5]], [2, [1, 12, 5, 9]], [0, [9, 12, 5, 1]], [3, [3, 8, 10, 14]], [1, [8, 3, 14, 10]], [0, [3, 14, 10, 8]], [3, [6, 11, 0, 7]], [0, [6, 7, 0, 11]], [1, [11, 6, 7, 0]], [1, [4, 13, 2, 15]], [3, [13, 4, 15, 2]], [0, [13, 2, 15, 4]], [2, [4, 2, 15, 13]]],
  [[3, [4, 8, 3, 13]], [1, [8, 4, 13, 3]], [0, [4, 13, 3, 8]], [2, [8, 13, 3, 4]], [1, [1, 15, 11, 6]], [3, [15, 1, 6, 11]], [2, [1, 11, 6, 15]], [0, [14, 2, 7, 9]], [1, [9, 14, 2, 7]], [2, [9, 2, 7, 14]], [3, [0, 10, 5, 12]], [1, [10, 0, 12, 5]], [0, [0, 12, 5, 10]], [2, [10, 12, 5, 0]], [0, [15, 11, 6, 1]], [3, [14, 9, 7, 2]]],
  [[2, [1, 11, 2, 14]], [1, [1, 14, 11, 2]], [0, [14, 11, 2, 1]], [3, [14, 1, 2, 11]], [2, [3, 8, 4, 15]], [3, [13, 7, 0, 10]], [3, [15, 3, 4, 8]], [3, [12, 5, 6, 9]], [1, [7, 13, 10, 0]], [1, [3, 15, 8, 4]], [1, [5, 12, 9, 6]], [0, [13, 10, 0, 7]], [0, [15, 8, 4, 3]], [0, [12, 9, 6, 5]], [2, [7, 10, 0, 13]], [2, [5, 9, 6, 12]]],
]
