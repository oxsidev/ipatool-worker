// OTA install routes:
//   GET /m/:link        -> manifest.plist (consumed by iOS installd)
//   GET /d/:link        -> streams IPA from R2
//   GET /i/:link        -> human-friendly landing page with itms-services link
//
// installd carries no cookie, so these endpoints are public by capability: the
// link embeds a 256-bit random asset id plus a signed, server-verified expiry
// (see links.ts). Every failure mode — unknown id, malformed id, expired link,
// bad signature, missing object — answers with the same 404 body, so a probe
// cannot tell "this asset exists" from "your link is wrong".

import type { Env, AssetMetadata } from './types'
import { ensureCapacity } from './cleanup'
import { buildLinkSegment, parseLinkSegment, verifyLink } from './links'
import { ASSET_CACHE_CONTROL, notFound } from './http'
import { checkRateLimit, clientIdentity } from './ratelimit'

/** Brute-force probes tolerated per IP per window before we stop answering. */
const MISS_BUDGET = 20
const MISS_WINDOW_SECONDS = 60

interface ResolvedAsset {
  meta: AssetMetadata
  /** Verified path segment; sub-links are rebuilt from it so TTLs stay bounded. */
  segment: string
}

async function loadAsset(env: Env, assetId: string): Promise<AssetMetadata | null> {
  const raw = await env.KV.get(`asset:${assetId}`)
  if (!raw) return null
  try {
    return JSON.parse(raw) as AssetMetadata
  } catch {
    return null
  }
}

/** True when the link is well-formed, unexpired, signed and points at a real asset. */
async function resolveAsset(env: Env, segment: string, nowMs: number): Promise<ResolvedAsset | null> {
  const parsed = parseLinkSegment(segment)
  if (!parsed) return null
  const check = await verifyLink(env, parsed, nowMs)
  if (!check.ok) return null
  const meta = await loadAsset(env, parsed.assetId)
  if (!meta || meta.failed || (meta.status && meta.status !== 'ready')) return null
  if (!meta.r2Key) return null
  return { meta, segment }
}

/**
 * Single entry point for the three public routes: rate limit, resolve, and
 * collapse every miss into one indistinguishable 404.
 */
async function resolveOr404(
  req: Request,
  env: Env,
  segment: string
): Promise<ResolvedAsset | Response> {
  const identity = clientIdentity(req)
  const misses = await checkRateLimit(env, {
    scope: 'link-miss',
    identity,
    limit: MISS_BUDGET,
    windowSeconds: MISS_WINDOW_SECONDS,
  })
  if (!misses.allowed) {
    // Same body as a miss, just throttled: an enumerator learns nothing about
    // the asset, only that it is going too fast.
    return notFound({ 'retry-after': String(misses.retryAfter) })
  }
  const resolved = await resolveAsset(env, segment, Date.now())
  if (!resolved) return notFound()
  return resolved
}

function escapeXml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

function buildManifestPlist(meta: {
  ipaUrl: string
  bundleId: string
  version: string
  title: string
}): string {
  const u = escapeXml(meta.ipaUrl)
  const b = escapeXml(meta.bundleId)
  const v = escapeXml(meta.version)
  const t = escapeXml(meta.title)
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>items</key>
  <array>
    <dict>
      <key>assets</key>
      <array>
        <dict>
          <key>kind</key>
          <string>software-package</string>
          <key>url</key>
          <string>${u}</string>
        </dict>
      </array>
      <key>metadata</key>
      <dict>
        <key>bundle-identifier</key>
        <string>${b}</string>
        <key>bundle-version</key>
        <string>${v}</string>
        <key>kind</key>
        <string>software</string>
        <key>title</key>
        <string>${t}</string>
      </dict>
    </dict>
  </array>
</dict>
</plist>
`
}

function sanitizeFilenameSegment(s: string): string {
  return s.replace(/[^A-Za-z0-9._-]/g, '').slice(0, 80) || 'app'
}

function canonicalIpaFilename(meta: AssetMetadata): string {
  const title = sanitizeFilenameSegment(meta.title)
  const bundleId = sanitizeFilenameSegment(meta.bundleId)
  return `${title}@${bundleId}.ipa`
}

function parseRange(header: string | null): R2GetOptions | null {
  if (!header) return null
  const m = header.match(/^bytes=(\d+)-(\d*)$/)
  if (!m) return {}
  const start = parseInt(m[1]!, 10)
  const end = m[2] ? parseInt(m[2]!, 10) : undefined
  if (!Number.isFinite(start) || start < 0) return {}
  return { range: end !== undefined ? { offset: start, length: end - start + 1 } : { offset: start } }
}

export async function handleManifest(
  req: Request,
  env: Env,
  url: URL,
  segment: string
): Promise<Response> {
  const resolved = await resolveOr404(req, env, segment)
  if (resolved instanceof Response) return resolved
  const { meta } = resolved
  // Re-mint from the asset id only: a manifest may be fetched hours after the
  // page handed it out, and its /d/ link must still be valid at that point.
  const parsed = parseLinkSegment(segment)
  const assetId = parsed ? parsed.assetId : ''
  const ipaSegment = assetId ? await buildLinkSegment(env, assetId, Date.now()) : segment
  const ipaUrl = `${url.origin}/d/${ipaSegment}.ipa`
  const xml = buildManifestPlist({
    ipaUrl,
    bundleId: meta.bundleId,
    version: meta.version,
    title: meta.title,
  })
  return new Response(xml, {
    headers: {
      'content-type': 'application/xml; charset=utf-8',
      // installd re-fetches this; never let a shared cache keep a stale link.
      'cache-control': ASSET_CACHE_CONTROL,
    },
  })
}

export async function handleDownload(
  req: Request,
  env: Env,
  ctx: ExecutionContext,
  _url: URL,
  segment: string
): Promise<Response> {
  const resolved = await resolveOr404(req, env, segment)
  if (resolved instanceof Response) return resolved
  const { meta } = resolved

  // Treat the start of an OTA download as "the user is installing this app
  // now". Schedule a background capacity check so storage stays below the
  // 70% threshold without blocking the install.
  ctx.waitUntil(
    ensureCapacity(env).catch((err) => console.warn('ensureCapacity (post-download) failed:', err))
  )

  const r2Opts = parseRange(req.headers.get('range')) ?? {}
  let obj: R2ObjectBody | null = null
  try {
    obj = await env.R2.get(meta.r2Key, r2Opts)
  } catch (err) {
    console.error('R2 get failed:', err)
    return new Response('Bad Gateway', {
      status: 502,
      headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
    })
  }
  // Metadata without an object means the pair is out of sync (deleted by
  // cleanup, or an upload that never completed). Same 404 as an unknown link.
  if (!obj) return notFound()

  // Completeness guard: comparing against the recorded size keeps a truncated
  // or stale object from being served as a whole IPA.
  const objectSize = typeof obj.size === 'number' ? obj.size : null
  if (objectSize !== null && objectSize !== meta.size && !req.headers.get('range')) {
    console.error('asset size mismatch:', { r2Key: meta.r2Key, expected: meta.size, actual: objectSize })
    return new Response('Bad Gateway', {
      status: 502,
      headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
    })
  }

  if (req.method === 'HEAD') {
    return new Response(null, {
      status: 200,
      headers: {
        'content-type': meta.contentType,
        'content-length': String(meta.size),
        'accept-ranges': 'bytes',
        'content-disposition': `attachment; filename="${canonicalIpaFilename(meta)}"`,
        'cache-control': ASSET_CACHE_CONTROL,
      },
    })
  }

  const headers: Record<string, string> = {
    'content-type': meta.contentType,
    'accept-ranges': 'bytes',
    'content-disposition': `attachment; filename="${canonicalIpaFilename(meta)}"`,
    'cache-control': ASSET_CACHE_CONTROL,
  }

  const ranged = obj.range as { offset: number; length?: number } | undefined
  if (ranged) {
    const start = ranged.offset
    const length = ranged.length ?? meta.size - start
    const end = start + length - 1
    headers['content-range'] = `bytes ${start}-${end}/${meta.size}`
    headers['content-length'] = String(length)
    return new Response(obj.body, { status: 206, headers })
  }

  headers['content-length'] = String(meta.size)
  return new Response(obj.body, { status: 200, headers })
}

export async function handleInstallPage(
  req: Request,
  env: Env,
  url: URL,
  segment: string
): Promise<Response> {
  const resolved = await resolveOr404(req, env, segment)
  if (resolved instanceof Response) return resolved
  const { meta } = resolved
  const manifestSegment = segment
  const manifestUrl = `${url.origin}/m/${manifestSegment}.plist`
  const itms = `itms-services://?action=download-manifest&url=${encodeURIComponent(manifestUrl)}`
  const title = escapeXml(meta.title)
  const ver = escapeXml(meta.version)
  const bid = escapeXml(meta.bundleId)
  const sizeMb = (meta.size / (1024 * 1024)).toFixed(1)
  // No CTA in the markup and the card is inert when the link only reaches
  // installd: keep the anchor href but never inline JS (CSP forbids it).
  const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>安装 ${title}</title>
<style>
:root{color-scheme:light dark}
body{font-family:-apple-system,BlinkMacSystemFont,sans-serif;margin:0;padding:24px;background:#f5f5f7;color:#111}
@media (prefers-color-scheme:dark){body{background:#000;color:#eee}}
.card{max-width:520px;margin:40px auto;padding:24px;border-radius:14px;background:#fff;box-shadow:0 1px 3px rgba(0,0,0,.08)}
@media (prefers-color-scheme:dark){.card{background:#1c1c1e}}
h1{margin:0 0 8px;font-size:22px}
.meta{font-size:14px;color:#888;margin-bottom:24px}
.btn{display:block;width:100%;text-align:center;padding:14px 20px;border-radius:10px;background:#0a84ff;color:#fff;text-decoration:none;font-weight:600;font-size:17px}
.btn:active{opacity:.8}
.tip{margin-top:16px;font-size:13px;color:#888;line-height:1.5}
</style>
</head>
<body>
<div class="card">
  <h1>${title}</h1>
  <div class="meta">版本 ${ver} · ${sizeMb} MB · <code>${bid}</code></div>
  <a class="btn" href="${escapeXml(itms)}">在 iPhone 上安装</a>
  <p class="tip">在 iPhone Safari 中点击上方按钮 → 系统会弹出"是否安装"对话框<br>
  如果在桌面浏览器，请用 iPhone 扫描页面 URL 二维码后再点击</p>
</div>
</body>
</html>`
  return new Response(html, {
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': ASSET_CACHE_CONTROL },
  })
}
