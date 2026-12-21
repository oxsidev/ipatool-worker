export { AccountBackupWriter } from './account-backups'
import { accountBackupPath, handleAccountBackups } from './account-backups'
import { errorResponse } from './errors'
import { handleWebDav } from './webdav'
import { getSessionId, handleLogin, handleLogout, handleWhoami, requireSession } from './auth'
import { handleWisp } from './wisp'
import { handleAppleProxy } from './apple'
import { handleSap } from './sap/setup'
import { handleAppleCdn } from './apple-cdn'
import { handleVersions } from './versions'
import {
  handleUploadInit,
  handleUploadPart,
  handleUploadComplete,
  handleUploadAbort,
  handleListAssets,
  handleDeleteAsset,
  handleBatchDelete,
  handleAssetRetention,
  handleAssetExport,
} from './r2'
import { handleManifest, handleDownload, handleInstallPage } from './install'
import { runScheduledCleanup } from './cleanup'
import { handleRetentionPolicy } from './retention'
import {
  applyInstallPageHeaders,
  applySecurityHeaders,
  handleHealthz,
  methodNotAllowed,
  notFound,
} from './http'
import type { Env } from './types'

const MAX_METHODS = 'GET, HEAD'

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url)
    const path = url.pathname

    try {
      const resp = await route(request, env, ctx, url, path)
      const isInstallPage = /^\/i\/[^/]+$/.test(path)
      return isInstallPage ? applyInstallPageHeaders(resp) : applySecurityHeaders(resp)
    } catch {
      // Last resort; errors are per-route and already staged. The client gets a
      // fixed code + message, never an internal message or stack.
      console.error('Unhandled Worker request error')
      return applySecurityHeaders(errorResponse('unknown'))
    }
  },

  async scheduled(event: ScheduledEvent, env: Env, _ctx: ExecutionContext): Promise<void> {
    await runScheduledCleanup(env, new Date(event.scheduledTime))
  },
}

async function route(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  url: URL,
  path: string
): Promise<Response> {
  // Health: public, liveness only (no bindings, ids, or config).
  if (path === '/healthz') return handleHealthz(request, env)

  // Auth
  if (path === '/auth/login') return handleLogin(request, env)
  if (path === '/auth/logout') return handleLogout(request, env)
  if (path === '/auth/whoami') return handleWhoami(request, env)

  if (path === '/api/webdav') {
    const session = await requireSession(env, request)
    if (session instanceof Response) return session
    return handleWebDav(request)
  }

  if (path === accountBackupPath || path.startsWith(accountBackupPath + '/')) {
    const session = await requireSession(env, request)
    if (session instanceof Response) return session
    return handleAccountBackups(request, url, env)
  }

  // Versions lookup (requires session)
  if (path === '/api/versions') {
    const session = await requireSession(env, request)
    if (session instanceof Response) return session
    return handleVersions(request, env)
  }

  // Wisp tunnel - Apple TLS relay (requires session)
  if (path === '/wisp' || path === '/wisp/') {
    const session = await requireSession(env, request)
    if (session instanceof Response) return session
    return handleWisp(request, env)
  }

  // Apple proxy (HTTPS pass-through; user trusts own Worker)
  if (path === '/apple/proxy') {
    const session = await requireSession(env, request)
    if (session instanceof Response) return session
    return handleAppleProxy(request, env, getSessionId(request) || undefined)
  }

  // SAP request signing. The handshake talks to Apple from here because the
  // browser cannot produce X-Apple-ActionSignature on its own; the return value
  // never contains credentials.
  if (path === '/apple/sap') {
    const session = await requireSession(env, request)
    if (session instanceof Response) return session
    const sessionId = getSessionId(request)
    if (!sessionId) return notFound()
    return handleSap(request, env, sessionId)
  }

  // Apple CDN binary range proxy. Unlike /apple/proxy, this streams bytes
  // directly and is intended only for signed IPA CDN HEAD/range GET requests.
  if (path === '/apple/cdn') {
    const session = await requireSession(env, request)
    if (session instanceof Response) return session
    return handleAppleCdn(request, env)
  }

  // R2 upload (multipart) - requires session
  if (path === '/r2/upload-init') {
    if (request.method !== 'POST') return methodNotAllowed('POST')
    const session = await requireSession(env, request)
    if (session instanceof Response) return session
    return handleUploadInit(request, env)
  }
  const partMatch = path.match(/^\/r2\/upload-part\/([^/]+)\/(\d+)$/)
  if (partMatch) {
    if (request.method !== 'PUT') return methodNotAllowed('PUT')
    const session = await requireSession(env, request)
    if (session instanceof Response) return session
    return handleUploadPart(request, env, partMatch[1]!, parseInt(partMatch[2]!, 10))
  }
  if (path === '/r2/upload-complete') {
    if (request.method !== 'POST') return methodNotAllowed('POST')
    const session = await requireSession(env, request)
    if (session instanceof Response) return session
    return handleUploadComplete(request, env, ctx)
  }
  if (path === '/r2/upload-abort') {
    if (request.method !== 'POST') return methodNotAllowed('POST')
    const session = await requireSession(env, request)
    if (session instanceof Response) return session
    return handleUploadAbort(request, env)
  }
  if (path === '/r2/list') {
    if (request.method !== 'GET' && request.method !== 'POST') return methodNotAllowed('GET, POST')
    const session = await requireSession(env, request)
    if (session instanceof Response) return session
    return handleListAssets(request, env)
  }
  const assetAction = path.match(/^\/r2\/(keep|export)\/([A-Za-z0-9_-]{1,64})$/)
  if (path === '/r2/retention' || assetAction) {
    const session = await requireSession(env, request)
    if (session instanceof Response) return session
    if (!assetAction) return handleRetentionPolicy(request, env)
    const [, action, assetId] = assetAction
    const method = action === 'keep' ? 'PUT' : 'GET'
    if (request.method !== method) return methodNotAllowed(method)
    return action === 'keep'
      ? handleAssetRetention(request, env, assetId!)
      : handleAssetExport(request, env, assetId!)
  }
  const deleteMatch = path.match(/^\/r2\/object\/([^/]+)$/)
  if (deleteMatch) {
    if (request.method !== 'DELETE') return methodNotAllowed('DELETE')
    const session = await requireSession(env, request)
    if (session instanceof Response) return session
    return handleDeleteAsset(request, env, deleteMatch[1]!)
  }
  if (path === '/r2/batch') {
    if (request.method !== 'DELETE') return methodNotAllowed('DELETE')
    const session = await requireSession(env, request)
    if (session instanceof Response) return session
    return handleBatchDelete(request, env)
  }

  // OTA install - public (installd doesn't carry cookies). Capability is the
  // signed, expiring link segment; anything that does not verify is one 404.
  const manifestMatch = path.match(/^\/m\/([^/]+?)(?:\.plist)?$/)
  if (manifestMatch) {
    if (request.method !== 'GET' && request.method !== 'HEAD') return methodNotAllowed(MAX_METHODS)
    return handleManifest(request, env, url, manifestMatch[1]!)
  }
  const downloadMatch = path.match(/^\/d\/([^/]+?)(?:\.ipa)?$/)
  if (downloadMatch) {
    if (request.method !== 'GET' && request.method !== 'HEAD') return methodNotAllowed(MAX_METHODS)
    return handleDownload(request, env, ctx, url, downloadMatch[1]!)
  }
  const installMatch = path.match(/^\/i\/([^/]+)$/)
  if (installMatch) {
    if (request.method !== 'GET' && request.method !== 'HEAD') return methodNotAllowed(MAX_METHODS)
    return handleInstallPage(request, env, url, installMatch[1]!)
  }

  // Static assets fall back to the SPA / Wrangler Assets binding.
  if (env.ASSETS) {
    return env.ASSETS.fetch(request)
  }

  return notFound()
}
