// Minimal DER reader for the RSA-2048 certificate inside Apple's SAP setup
// container (port of read_certificate in server/src/sap/crypto.rs).

export interface PublicKey {
  serial: Uint8Array
  modulus: Uint8Array
  exponent: Uint8Array
}

interface DerNode {
  tag: number
  start: number
  end: number
}

function der(bytes: Uint8Array, at: number, limit: number): DerNode | null {
  if (at + 1 >= bytes.length) return null
  const tag = bytes[at]
  let length = bytes[at + 1]
  at += 2
  if (length & 0x80) {
    const count = length & 0x7f
    if (count < 1 || count > 4 || at + count > limit) return null
    length = 0
    for (let i = 0; i < count; i++) {
      if (at >= bytes.length) return null
      length = length * 256 + bytes[at]
      at += 1
    }
  }
  if (at > limit || at + length > limit) return null
  return { tag, start: at, end: at + length }
}

function children(bytes: Uint8Array, node: DerNode): DerNode[] | null {
  const result: DerNode[] = []
  let at = node.start
  while (at < node.end) {
    const child = der(bytes, at, node.end)
    if (!child) return null
    at = child.end
    result.push(child)
  }
  return result
}

function integer(bytes: Uint8Array, node: DerNode): Uint8Array | null {
  if (node.tag !== 2 || node.start === node.end || bytes[node.start] & 0x80) return null
  let start = node.start
  while (start + 1 < node.end && bytes[start] === 0) start += 1
  return bytes.subarray(start, node.end)
}

const RSA_OID = [42, 134, 72, 134, 247, 13, 1, 1, 1]

function parseCertificate(bytes: Uint8Array, at: number, selectedEnd: number): { key: PublicKey; end: number } | null {
  const root = der(bytes, at, bytes.length)
  if (!root || root.end <= selectedEnd || root.end - at < 512) return null
  const certificate = children(bytes, root)
  if (!certificate || certificate.length !== 3) return null
  if (certificate[0].tag !== 0x30 || certificate[1].tag !== 0x30 || certificate[2].tag !== 3) return null
  const fields = children(bytes, certificate[0])
  if (!fields || fields.length === 0) return null
  const version = fields[0].tag === 0xa0 ? 1 : 0
  const serialNode = fields[version]
  const spkiNode = fields[version + 5]
  if (!serialNode || !spkiNode) return null
  const serial = integer(bytes, serialNode)
  const publicKey = children(bytes, spkiNode)
  if (!serial || !publicKey) return null
  const algorithm = publicKey[0] ? children(bytes, publicKey[0]) : null
  const bitString = publicKey[1]
  if (!algorithm || !algorithm[0] || !bitString) return null
  const oidNode = algorithm[0]
  if (oidNode.tag !== 6 || oidNode.end - oidNode.start !== RSA_OID.length) return null
  for (let i = 0; i < RSA_OID.length; i++) {
    if (bytes[oidNode.start + i] !== RSA_OID[i]) return null
  }
  if (bitString.tag !== 3 || bytes[bitString.start] !== 0) return null
  const inner = der(bytes, bitString.start + 1, bitString.end)
  if (!inner) return null
  const key = children(bytes, inner)
  if (!key || key.length !== 2) return null
  const modulus = integer(bytes, key[0])
  const exponent = integer(bytes, key[1])
  if (!modulus || !exponent) return null
  const exponentSmall = exponent.length === 1 && exponent[0] < 3
  if (
    serial.length > 127 ||
    modulus.length !== 256 ||
    modulus[0] < 128 ||
    exponentSmall ||
    (exponent[exponent.length - 1] & 1) === 0
  ) {
    return null
  }
  let wireSerial = serial
  if (serial[0] & 0x80) {
    wireSerial = new Uint8Array(serial.length + 1)
    wireSerial.set(serial, 1)
  }
  if (wireSerial.length > 127) return null
  return { key: { serial: wireSerial, modulus, exponent }, end: root.end }
}

/** Find the largest RSA-2048 certificate in Apple's setup container. */
export function readCertificate(bytes: Uint8Array): PublicKey {
  if (bytes.length < 512 || bytes.length > 1_048_576) throw new Error('Invalid SAP certificate container')
  let selected: PublicKey | null = null
  let selectedEnd = 0
  for (let at = 0; at < bytes.length - 4; at++) {
    if (bytes[at] !== 0x30) continue
    // The service container also contains non-certificate DER sequences.
    const parsed = parseCertificate(bytes, at, selectedEnd)
    if (parsed) {
      selected = parsed.key
      selectedEnd = parsed.end
    }
  }
  if (!selected) throw new Error('SAP container has no RSA-2048 certificate')
  return selected
}
