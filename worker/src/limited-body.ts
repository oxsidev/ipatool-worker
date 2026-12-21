export class BodyTooLarge extends Error {}

export async function limitedBody(message: Request | Response, maxBytes: number): Promise<ArrayBuffer | null> {
  const reader = message.body?.getReader()
  if (Number(message.headers.get('content-length')) > maxBytes) {
    void reader?.cancel().catch(() => {})
    throw new BodyTooLarge()
  }
  if (!reader) return null
  const chunks: Uint8Array[] = []
  let length = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      length += value.byteLength
      if (length > maxBytes) {
        void reader.cancel().catch(() => {})
        throw new BodyTooLarge()
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const bytes = new Uint8Array(length)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return bytes.buffer
}
