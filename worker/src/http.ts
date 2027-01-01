// Site-wide security headers, health check, and the shared "not found" body.
//
// Header policy is expressed per response class instead of blanket-applied:
// a blanket CSP would break the OTA plist (iOS installd parses the plist, and
// the manifest points at an itms-services URL) and would do nothing useful on
// binary IPA streams that are always downloaded, never rendered.

import type { Env } from './types'

export const SECURITY_HEADERS: Record<string, string> = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'strict-transport-security': 'max-age=31536000; includeSubDomains',
  'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
}

// 'wasm-unsafe-eval' is required to instantiate the ipa-wasm bundle.
// connect-src 'self' covers /auth, /apple/*, /r2, /wisp on the Worker origin.
// frame-ancestors 'none' blocks framing the install page; that is safe because
// itms-services: is a navigation, not an iframe.
const CSP_APP = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "connect-src 'self' https://*.itunes.apple.com https://*.phobos.apple.com https://*.apple.com https://api.timbrd.com https://apis.bilin.eu.org",
  "img-src 'self' data: https://*.mzstatic.com",
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self' data:",
  "object-src 'none'",
  "base-uri 'self'",
  "frame-ancestors 'none'",
  "form-action 'self'",
].join('; ')

// Self-contained install landing page: inline <style>, a plain anchor to
// itms-services://, no scripts. itms-services: must be allowed to navigate.
const CSP_INSTALL = [
  "default-src 'none'",
  "style-src 'unsafe-inline'",
  "img-src 'self' data:",
  "base-uri 'none'",
  "frame-ancestors 'none'",
  "form-action 'none'",
].join('; ')

function isHtml(ct: string): boolean {
  return ct.startsWith('text/html')
}

export function applySecurityHeaders(resp: Response): Response {
  const ct = (resp.headers.get('content-type') || '').toLowerCase()
  const out = new Response(resp.body, resp)
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) out.headers.set(k, v)
  if (isHtml(ct)) {
    out.headers.set('content-security-policy', CSP_APP)
    out.headers.set('cross-origin-opener-policy', 'same-origin')
    out.headers.set('cross-origin-resource-policy', 'same-origin')
  }
  return out
}

/**
 * Install page responses already carry a stricter CSP; only the framing and
 * sniffing guards are re-applied so the page cannot be embedded.
 */
export function applyInstallPageHeaders(resp: Response): Response {
  const out = applySecurityHeaders(resp)
  out.headers.set('content-security-policy', CSP_INSTALL)
  out.headers.set('x-robots-tag', 'noindex, nofollow')
  return out
}

/**
 * One 404 body for every failure mode of the public endpoints: unknown id,
 * malformed id, expired link, bad signature, missing R2 object, wrong method.
 * Identical status, body and headers so responses cannot be used to probe for
 * the existence of an asset. Deliberately English-only, no asset identifiers.
 */
export function notFound(headers: Record<string, string> = {}): Response {
  return new Response('Not Found', {
    status: 404,
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      'cache-control': 'no-store',
      ...headers,
    },
  })
}

export function methodNotAllowed(allow: string): Response {
  return new Response('Method Not Allowed', {
    status: 405,
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      allow,
      'cache-control': 'no-store',
    },
  })
}

/** Cache headers for a real (verified) asset; short so revocation is visible. */
export const ASSET_CACHE_CONTROL = 'private, max-age=300'

export interface HealthBody {
  status: 'ok'
  version: string
  commit: string
  deployedAt: string
  upstreamVersion: string
}

/** Upstream baseline; keep in sync with package.json "version". */
export const UPSTREAM_VERSION = '2.4.2'

/**
 * Liveness plus release identity only. No binding names, no KV/R2
 * identifiers, no counts, no config. Publicly reachable (uptime probes
 * have no session) so the body is fixed. Version is the date release
 * version (YY.MM.DD.x, no v prefix) injected at deploy; undeployed
 * dev/preview builds report the dev placeholder.
 */
export function healthPayload(env: Env): HealthBody {
  return {
    status: 'ok',
    version: env.APP_VERSION || 'dev',
    commit: env.APP_COMMIT || 'dev',
    deployedAt: env.APP_DEPLOYED_AT || 'dev',
    upstreamVersion: UPSTREAM_VERSION,
  }
}

export function handleHealthz(request: Request, env: Env): Response {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return methodNotAllowed('GET, HEAD')
  }
  const body = JSON.stringify(healthPayload(env))
  return new Response(request.method === 'HEAD' ? null : body, {
    status: 200,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  })
}
