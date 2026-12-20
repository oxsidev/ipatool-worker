function filenamePart(value: string, limit: number, fallback: string): string {
  const clean = value.normalize('NFC')
    .replace(/[\p{Cc}\p{Cf}\p{Cs}<>:"/\\|?*]/gu, '_')
    .trim()
  let result = ''
  let bytes = 0
  const encoder = new TextEncoder()
  for (const char of clean) {
    bytes += encoder.encode(char).length
    if (bytes > limit) break
    result += char
  }
  return result.replace(/^[. ]+|[. ]+$/g, '') || fallback
}

export function ipaDisposition(meta: { title: string; version: string; bundleId: string }): string {
  const title = filenamePart(meta.title, 96, 'app')
  const version = filenamePart(meta.version, 48, 'unknown-version')
  const bundle = filenamePart(meta.bundleId, 96, 'unknown-bundle')
  const name = `${title} - ${version} - ${bundle}.ipa`
  const ascii = name.replace(/[^A-Za-z0-9 ._-]/gu, '_')
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (char) =>
    '%' + char.charCodeAt(0).toString(16).toUpperCase()
  )
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`
}
