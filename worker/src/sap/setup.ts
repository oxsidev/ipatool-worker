// SAP setup exchange with Apple (port of server/src/sap/mod.rs).
//
// Apple signs App Store login requests with `X-Apple-ActionSignature`, which is
// produced by a per-session white-box cipher that can only be initialised
// through Apple's own setup handshake:
//
//   1. GET  https://s.mzstatic.com/sap/setupCert.plist               -> certificate
//   2. POST https://fpinit.itunes.apple.com/v1/signSapSetup/legacy   -> reply
//   3. the reply yields a signer that signs every login request body
//
// The browser cannot run this handshake on its own: it would need cleartext
// access to Apple's TLS streams. So the Worker performs the handshake and keeps
// the signer for the login, while the credentials never leave the browser — the
// browser sends a request body, the Worker returns only the signature.
//
// One signer per login session, cached per isolate: Apple ties every signature to
// the setup session it was negotiated in, so the MFA step must reuse the signer
// created for the password step instead of starting a new handshake.

import { Handshake, SapSigner } from './handshake'
import { loadTables } from './tables'
import type { Env } from '../types'

const SETUP_CERT_URL = 'https://s.mzstatic.com/sap/setupCert.plist'
const SETUP_URL = 'https://fpinit.itunes.apple.com/v1/signSapSetup/legacy'
/** Hosts the handshake is allowed to talk to (see assertAppleHost). */
const SAP_SETUP_HOSTS = new Set(['s.mzstatic.com', 'fpinit.itunes.apple.com'])
const MAX_SETUP_BODY = 2 * 1024 * 1024
const MAX_SIGN_BODY = 256 * 1024
const SETUP_ATTEMPTS = 3
const SETUP_TIMEOUT_MS = 10_000
const SIGNER_TTL_MS = 30 * 60 * 1000
const MAX_SIGNERS = 8

const DEFAULT_USER_AGENT =
  'Configurator/2.17 (Macintosh; OS X 15.2; 24C5089c) AppleWebKit/0620.1.16.11.6'

interface SignerEntry {
  signer: SapSigner
  createdAt: number
}

// Per-isolate cache. A signer is only usable by the session that created it:
// signatures are bound to the setup handshake, not to the Apple account.
const signers = new Map<string, SignerEntry>()

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    ...init,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      ...init.headers,
    },
  })
}

export class SapSetupError extends Error {
  constructor(
    readonly step: string,
    message: string,
    /** Machine-readable cause for logs and the client, e.g. `http-500`. */
    readonly causeCode?: string,
    readonly causeDetail?: string
  ) {
    super(message)
    this.name = 'SapSetupError'
  }
}

/** Short, non-sensitive description of a thrown value for logs. */
function causeOf(err: unknown): string {
  if (!(err instanceof Error)) return typeof err
  const code = (err as Error & { code?: string }).code
  if (code) return `${err.name}:${code}`
  return err.name
}

function describe(err: unknown, step: string): SapSetupError {
  if (err instanceof SapSetupError) return err
  const message = err instanceof Error ? err.message : String(err)
  return new SapSetupError(step, message, 'unexpected', causeOf(err))
}

function userAgent(env: Env): string {
  return env.SAP_USER_AGENT || DEFAULT_USER_AGENT
}

/** Minimal plist reader for the two `<data>` payloads Apple returns. */
export function plistData(body: string, key: string): Uint8Array | null {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = new RegExp(
    `<key>\\s*${escaped}\\s*</key>\\s*<data>\\s*([A-Za-z0-9+/=\\s]*?)\\s*</data>`
  ).exec(body)
  if (!match) return null
  const base64 = match[1]!.replace(/\s+/g, '')
  if (!base64) return null
  let binary: string
  try {
    binary = atob(base64)
  } catch {
    return null
  }
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index)
  return bytes.length > 0 && bytes.length <= MAX_SETUP_BODY ? bytes : null
}

function plistWithBuffer(payload: Uint8Array): string {
  let binary = ''
  const chunk = 0x8000
  for (let index = 0; index < payload.length; index += chunk) {
    binary += String.fromCharCode(...payload.subarray(index, index + chunk))
  }
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '<key>sign-sap-setup-buffer</key>',
    `<data>${btoa(binary)}</data>`,
    '</dict>',
    '</plist>',
  ].join('\n')
}

// The two setup endpoints are fixed constants, not caller input, so they do not
// have to pass APPLE_HOST_ALLOWLIST. That allowlist configures the Wisp tunnel
// and the browser proxy allow-list; s.mzstatic.com is deliberately not in it
// (no Apple *resource* lives there), and routing the handshake through it made
// every login fail with `step=request` before a single request left the Worker.
export function isSetupHostAllowed(host: string): boolean {
  return SAP_SETUP_HOSTS.has(host)
}

function assertAppleHost(url: string): URL {
  const parsed = new URL(url)
  if (parsed.protocol !== 'https:') throw new SapSetupError('request', 'SAP setup requires https')
  if (!isSetupHostAllowed(parsed.hostname)) {
    throw new SapSetupError('request', `SAP setup host not allowed: ${parsed.hostname}`)
  }
  return parsed
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  step: string,
  timeoutMs = SETUP_TIMEOUT_MS
): Promise<Response> {
  for (let attempt = 1; attempt <= SETUP_ATTEMPTS; attempt++) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const response = await fetch(url, { ...init, signal: controller.signal })
      if (response.status >= 500 && attempt < SETUP_ATTEMPTS) {
        await response.body?.cancel()
        continue
      }
      return response
    } catch (err) {
      if (attempt === SETUP_ATTEMPTS) {
        const message = err instanceof Error ? err.message : String(err)
        const timedOut = (err as Error & { name?: string })?.name === 'AbortError'
        throw new SapSetupError(
          step,
          `SAP setup request failed: ${message}`,
          timedOut ? 'timeout' : 'network',
          causeOf(err)
        )
      }
    } finally {
      clearTimeout(timer)
    }
  }
  throw new SapSetupError(step, 'SAP setup request failed', 'network')
}

async function exchange(
  env: Env,
  url: string,
  key: string,
  payload: Uint8Array | null,
  step: string
): Promise<Uint8Array> {
  const target = assertAppleHost(url)
  const headers: Record<string, string> = {
    'User-Agent': userAgent(env),
    'Content-Type': 'application/x-apple-plist',
  }
  const response = await fetchWithTimeout(
    target.toString(),
    payload
      ? { method: 'POST', headers, body: plistWithBuffer(payload) }
      : { method: 'GET', headers },
    step
  )
  if (response.status !== 200) {
    await response.body?.cancel()
    throw new SapSetupError(
      step,
      `SAP setup failed (HTTP ${response.status})`,
      `http-${response.status}`
    )
  }
  const text = await response.text()
  if (text.length > MAX_SETUP_BODY) {
    throw new SapSetupError(step, 'SAP setup response too large', 'oversized')
  }
  const body = plistData(text, key)
  if (!body) {
    throw new SapSetupError(step, 'Invalid SAP setup service response', 'unparsable-response')
  }
  return body
}

/** Run a fresh SAP setup exchange with Apple and return a signer. */
export async function connect(env: Env): Promise<SapSigner> {
  const tables = await loadTables()
  const certificate = await exchange(
    env,
    SETUP_CERT_URL,
    'sign-sap-setup-cert',
    null,
    'certificate'
  )
  const entropy = new Uint32Array(3)
  crypto.getRandomValues(entropy)
  const now = Date.now()
  let handshake: Handshake
  try {
    handshake = Handshake.create(
      certificate,
      [entropy[0]!, entropy[1]!, entropy[2]!],
      Math.floor(now / 1000),
      (now % 1000) * 1000,
      tables
    )
  } catch (err) {
    throw describe(err, 'handshake')
  }
  const reply = await exchange(env, SETUP_URL, 'sign-sap-setup-buffer', handshake.request, 'setup')
  let session
  try {
    session = handshake.complete(reply)
  } catch (err) {
    throw describe(err, 'setup')
  }
  return new SapSigner(session, 1, tables)
}

function prune(now: number): void {
  for (const [key, entry] of signers) {
    if (now - entry.createdAt > SIGNER_TTL_MS) signers.delete(key)
  }
  while (signers.size > MAX_SIGNERS) {
    const oldest = signers.keys().next().value
    if (oldest === undefined) break
    signers.delete(oldest)
  }
}

function base64(bytes: Uint8Array): string {
  let binary = ''
  const chunk = 0x8000
  for (let index = 0; index < bytes.length; index += chunk) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunk))
  }
  return btoa(binary)
}

function fromBase64(value: string): Uint8Array {
  const binary = atob(value)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index)
  return bytes
}

/** Sign `body` with the given session's SAP signer, starting the setup if needed. */
export async function signForSession(
  env: Env,
  sessionId: string,
  body: Uint8Array
): Promise<Uint8Array> {
  if (body.length === 0 || body.length > MAX_SIGN_BODY) {
    throw new SapSetupError('sign', 'Invalid request body length')
  }
  const now = Date.now()
  prune(now)
  let entry = signers.get(sessionId)
  if (!entry) {
    try {
      entry = { signer: await connect(env), createdAt: now }
    } catch (err) {
      throw describe(err, 'setup')
    }
    signers.delete(sessionId)
    signers.set(sessionId, entry)
  }
  try {
    return entry.signer.sign(body)
  } catch (err) {
    signers.delete(sessionId)
    throw describe(err, 'sign')
  }
}

/** Drop a session's signer (login finished, or a fresh handshake was asked for). */
function releaseSigner(sessionId: string): void {
  signers.delete(sessionId)
}

/**
 * POST /apple/sap
 *
 *   { "action": "handshake" }                       -> { ok: true }
 *   { "action": "sign", "body": "<base64>" }        -> { signature: "<base64>" }
 *   { "action": "release" }                         -> { ok: true }
 *
 * Only the body is sent: credentials, headers and the login URL stay in the
 * browser.
 */
export async function handleSap(request: Request, env: Env, sessionId: string): Promise<Response> {
  if (request.method !== 'POST') {
    return jsonResponse({ error: 'method not allowed' }, { status: 405 })
  }
  let payload: { action?: string; body?: string }
  try {
    payload = (await request.json()) as { action?: string; body?: string }
  } catch {
    return jsonResponse({ error: 'invalid json' }, { status: 400 })
  }
  const action = payload.action || 'sign'

  if (action === 'handshake') {
    try {
      // Force a fresh setup: an existing signer for this session is stale.
      releaseSigner(sessionId)
      await signForSession(env, sessionId, new Uint8Array([0]))
      return jsonResponse({ ok: true })
    } catch (err) {
      const failure = describe(err, 'setup')
      return jsonResponse(sapError(failure), { status: 502 })
    }
  }

  if (action === 'release') {
    releaseSigner(sessionId)
    return jsonResponse({ ok: true })
  }

  if (action !== 'sign') {
    return jsonResponse({ error: 'unknown action' }, { status: 400 })
  }

  if (typeof payload.body !== 'string' || !payload.body) {
    return jsonResponse({ error: 'missing body' }, { status: 400 })
  }
  let body: Uint8Array
  try {
    body = fromBase64(payload.body)
  } catch {
    return jsonResponse({ error: 'invalid body encoding' }, { status: 400 })
  }

  try {
    const signature = await signForSession(env, sessionId, body)
    return jsonResponse({ signature: base64(signature) })
  } catch (err) {
    const failure = describe(err, 'sign')
    return jsonResponse(sapError(failure), { status: 502 })
  }
}

function sapError(failure: SapSetupError): Record<string, unknown> {
  // Keep one structured line in Worker logs: the next report can quote the step
  // and the classifier even if the UI message was truncated. No credentials or
  // request bodies are logged.
  console.warn(
    `sap ${failure.step} failed: cause=${failure.causeCode || 'unknown'} detail=${failure.causeDetail || '-'} message=${failure.message}`
  )
  return {
    error: 'sap unavailable',
    step: failure.step,
    // `cause` is a short classifier (`http-403`, `timeout`, `network`); the
    // message never contains credentials or request bodies.
    cause: failure.causeCode,
    causeDetail: failure.causeDetail,
    message: failure.message,
    // Lets the client show an actionable message instead of a generic 403.
    hint:
      failure.step === 'certificate' || failure.step === 'setup'
        ? 'Apple SAP setup handshake failed'
        : 'SAP signature could not be produced',
  }
}
