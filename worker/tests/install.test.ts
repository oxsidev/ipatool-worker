import { describe, expect, it } from 'vitest'
import type { Env, AssetMetadata } from '../src/types'
import { handleManifest, handleDownload, handleInstallPage } from '../src/install'
import { buildLinkSegment, generateAssetId, signLink } from '../src/links'

const SECRET = 'test-install-token-secret-0123456789'

interface Store {
  metadata: Record<string, AssetMetadata>
  objects: Record<string, any>
  kv: Map<string, string>
}

function makeStore(metadata: Record<string, AssetMetadata>, objects: Record<string, any> = {}): Store {
  const kv = new Map<string, string>()
  for (const [id, meta] of Object.entries(metadata)) kv.set(`asset:${id}`, JSON.stringify(meta))
  return { metadata, objects, kv }
}

function fakeEnv(store: Store, extra: Partial<Env> = {}): Env {
  const kv: any = {
    async get(key: string) {
      return store.kv.get(key) ?? null
    },
    async put(key: string, value: string) {
      store.kv.set(key, value)
    },
    async delete(key: string) {
      store.kv.delete(key)
    },
    async list() {
      return { keys: [], list_complete: true, cursor: undefined }
    },
  }
  const R2: any = {
    async head(key: string) {
      const obj = store.objects[key]
      return obj ? { size: obj.size } : null
    },
    async get(key: string) {
      const obj = store.objects[key]
      if (!obj) return null
      return {
        body: new ReadableStream({
          start(c) {
            c.enqueue(obj.body)
            c.close()
          },
        }),
        size: obj.size,
        range: obj.range,
      }
    },
  }
  return {
    USERNAME: 'owner',
    APPLE_HOST_ALLOWLIST: '',
    SESSION_TTL_SECONDS: '60',
    PASSWORD_BCRYPT: '',
    INSTALL_TOKEN_SECRET: SECRET,
    KV: kv,
    R2,
    ASSETS: {} as any,
    ...extra,
  } as Env
}

const fakeCtx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext

const LEGACY_ID = '3f2a6c1e-8b4d-4a9f-9c2e-1d7b5a6f0c33'
const NEW_ID = 'Zk3sP9xQ2mNv7RtY1wLb4HcJ8dFg6KaE5uTi0oXs-A_'

function meta(overrides: Partial<AssetMetadata> = {}): AssetMetadata {
  return {
    bundleId: 'com.test.app',
    version: '1.0.0',
    title: 'TestApp',
    size: 1234,
    contentType: 'application/octet-stream',
    uploadedAt: 0,
    r2Key: `app/com.test/1.0.0/${NEW_ID}.pFZNTg.ipa`,
    status: 'ready',
    ...overrides,
  }
}

describe('install routes: signed links', () => {
  it('serves a manifest for a valid signed link and points /d/ at the same signed capability', async () => {
    const store = makeStore({ [NEW_ID]: meta() })
    const env = fakeEnv(store)
    const segment = await buildLinkSegment(env, NEW_ID, Date.now())
    const url = new URL(`https://example.workers.dev/m/${segment}.plist`)
    const resp = await handleManifest(new Request(url), env, url, segment)
    expect(resp.status).toBe(200)
    const xml = await resp.text()
    expect(xml).toContain('<key>bundle-identifier</key>')
    expect(xml).toContain('<string>com.test.app</string>')
    expect(xml).toContain('<string>1.0.0</string>')
    expect(xml).toContain('<string>TestApp</string>')
    expect(xml).toContain('software-package')
    expect(xml).toMatch(new RegExp(`/d/${NEW_ID}\\.\\d+\\.[A-Za-z0-9_-]{22}\\.ipa`))
  })

  it('serves the install page for a valid signed link', async () => {
    const store = makeStore({ [NEW_ID]: meta() })
    const env = fakeEnv(store)
    const segment = await buildLinkSegment(env, NEW_ID, Date.now())
    const url = new URL(`https://example.workers.dev/i/${segment}`)
    const resp = await handleInstallPage(new Request(url), env, url, segment)
    expect(resp.status).toBe(200)
    const html = await resp.text()
    expect(html).toContain('itms-services://')
    expect(html.toLowerCase()).toContain('action=download-manifest')
    expect(html).toContain('TestApp')
  })

  it('keeps legacy unsigned links working while they are allowed', async () => {
    const store = makeStore({ [LEGACY_ID]: meta({ r2Key: `app/com.test/1.0.0/${LEGACY_ID}.ipa` }) })
    const env = fakeEnv(store)
    const url = new URL(`https://example.workers.dev/m/${LEGACY_ID}.plist`)
    const resp = await handleManifest(new Request(url), env, url, LEGACY_ID)
    expect(resp.status).toBe(200)
    expect(await resp.text()).toContain('com.test.app')
  })

  it('refuses legacy links when INSTALL_LEGACY_LINKS=off, with the same 404', async () => {
    const store = makeStore({ [LEGACY_ID]: meta({ r2Key: `app/com.test/1.0.0/${LEGACY_ID}.ipa` }) })
    const env = fakeEnv(store, { INSTALL_LEGACY_LINKS: 'off' })
    const url = new URL(`https://example.workers.dev/m/${LEGACY_ID}.plist`)
    const resp = await handleManifest(new Request(url), env, url, LEGACY_ID)
    expect(resp.status).toBe(404)
    expect(await resp.text()).toBe('Not Found')
  })

  it('escapes XML metacharacters in titles', async () => {
    const store = makeStore({ [NEW_ID]: meta({ title: 'Evil<title>"&\'</xml>' }) })
    const env = fakeEnv(store)
    const segment = await buildLinkSegment(env, NEW_ID, Date.now())
    const url = new URL(`https://example.workers.dev/m/${segment}.plist`)
    const resp = await handleManifest(new Request(url), env, url, segment)
    const xml = await resp.text()
    expect(xml).not.toContain('<title>"')
    expect(xml).toContain('Evil&lt;title&gt;&quot;&amp;&apos;&lt;/xml&gt;')
  })
})

describe('install routes: uniform not-found', () => {
  async function statusAndBody(segment: string, pathKind: 'm' | 'i' | 'd' = 'm', envOverrides = {}) {
    const store = makeStore({ [NEW_ID]: meta() })
    const env = fakeEnv(store, envOverrides)
    const url = new URL(`https://example.workers.dev/${pathKind}/${segment}${pathKind === 'm' ? '.plist' : ''}`)
    const handler =
      pathKind === 'm'
        ? handleManifest
        : pathKind === 'i'
          ? handleInstallPage
          : (r: Request, e: Env, _c: any, u: URL, s: string) => handleDownload(r, e, fakeCtx, u, s)
    const resp =
      pathKind === 'd'
        ? await handleDownload(new Request(url), env, fakeCtx, url, segment)
        : await (handler as any)(new Request(url), env, url, segment)
    return { status: resp.status, body: await resp.text(), headers: resp.headers }
  }

  it('answers identically for unknown, malformed, expired and forged links', async () => {
    const env = fakeEnv(makeStore({ [NEW_ID]: meta() }))
    const valid = await buildLinkSegment(env, NEW_ID, Date.now())
    const [assetId, exp, sig] = valid.split('.') as [string, string, string]
    // A correctly signed link whose expiry has already passed.
    const pastExp = Math.floor(Date.now() / 1000) - 60
    const expired = `${NEW_ID}.${pastExp}.${await signLink(env, NEW_ID, pastExp)}`
    const forgedSig = `${assetId}.${exp}.${'A'.repeat(22)}`
    const unknownId = await buildLinkSegment(env, generateAssetId(), Date.now())

    const cases = [
      'doesnotexist',
      'a.b.c.d',
      '../../../etc/passwd',
      expired,
      forgedSig,
      unknownId,
      // Legacy bare id is deliberately accepted while legacy links are on; it
      // is covered by its own test above and by the INSTALL_LEGACY_LINKS=off case.
      `${assetId}.${exp}`,
      `${assetId}.${sig}.${exp}`,
    ]
    const results = await Promise.all(cases.map((c) => statusAndBody(c)))
    for (const [i, r] of results.entries()) {
      expect(`${cases[i]}:${r.status}:${r.body}`).toBe(`${cases[i]}:404:Not Found`)
      expect(r.headers.get('content-type')).toBe('text/plain; charset=utf-8')
    }
    // The valid link is the only 200.
    const ok = await statusAndBody(valid)
    expect(ok.status).toBe(200)
  })

  it('404s when metadata exists but the R2 object is missing', async () => {
    const store = makeStore({ [NEW_ID]: meta() })
    const env = fakeEnv(store)
    const segment = await buildLinkSegment(env, NEW_ID, Date.now())
    const url = new URL(`https://example.workers.dev/d/${segment}.ipa`)
    const resp = await handleDownload(new Request(url), env, fakeCtx, url, segment)
    expect(resp.status).toBe(404)
    expect(await resp.text()).toBe('Not Found')
  })

  it('404s for a failed upload record so a broken upload is never installable', async () => {
    const store = makeStore({ [NEW_ID]: meta({ failed: true }) })
    const env = fakeEnv(store)
    const segment = await buildLinkSegment(env, NEW_ID, Date.now())
    const url = new URL(`https://example.workers.dev/m/${segment}.plist`)
    const resp = await handleManifest(new Request(url), env, url, segment)
    expect(resp.status).toBe(404)
  })
})

describe('install routes: download integrity', () => {
  it('serves the object with the recorded size and no shared caching', async () => {
    const body = new Uint8Array([1, 2, 3])
    const store = makeStore({ [NEW_ID]: meta({ size: 3 }) }, {
      [`app/com.test/1.0.0/${NEW_ID}.pFZNTg.ipa`]: { body, size: 3 },
    })
    const env = fakeEnv(store)
    const segment = await buildLinkSegment(env, NEW_ID, Date.now())
    const url = new URL(`https://example.workers.dev/d/${segment}.ipa`)
    const resp = await handleDownload(new Request(url), env, fakeCtx, url, segment)
    expect(resp.status).toBe(200)
    expect(resp.headers.get('content-length')).toBe('3')
    const disposition = resp.headers.get('content-disposition')
    expect(disposition).toContain('filename="TestApp - 1.0.0 - com.test.app.ipa"')
    const head = await handleDownload(new Request(url, { method: 'HEAD' }), env, fakeCtx, url, segment)
    expect(head.headers.get('content-disposition')).toBe(disposition)
    expect(resp.headers.get('cache-control')).toBe('private, max-age=300')
    expect(new Uint8Array(await resp.arrayBuffer())).toEqual(body)
  })

  it('refuses to serve a truncated object as a whole IPA', async () => {
    const store = makeStore({ [NEW_ID]: meta({ size: 1000 }) }, {
      [`app/com.test/1.0.0/${NEW_ID}.pFZNTg.ipa`]: { body: new Uint8Array([1]), size: 1 },
    })
    const env = fakeEnv(store)
    const segment = await buildLinkSegment(env, NEW_ID, Date.now())
    const url = new URL(`https://example.workers.dev/d/${segment}.ipa`)
    const resp = await handleDownload(new Request(url), env, fakeCtx, url, segment)
    expect(resp.status).toBe(502)
    expect(await resp.text()).toBe('Bad Gateway')
  })
})

it('allows signed OTA range requests beyond the legacy budget and validates byte ranges', async () => {
  const body = new Uint8Array([1, 2, 3])
  const asset = meta({ size: body.length })
  const store = makeStore({ [NEW_ID]: asset })
  const env = fakeEnv(store)
  const segment = await buildLinkSegment(env, NEW_ID, Date.now())
  const url = new URL(`https://example.workers.dev/d/${segment}.ipa`)
  env.R2 = {
    head: async () => ({ size: body.length }),
    get: async (_key: string, opts: { range: { offset: number; length: number } }) => {
      const { offset, length } = opts.range
      return { size: body.length, range: opts.range, body: new Response(body.slice(offset, offset + length)).body }
    },
  } as unknown as R2Bucket

  const head = await handleDownload(new Request(url, { method: 'HEAD' }), env, fakeCtx, url, segment)
  expect(head.headers.get('content-length')).toBe('3')
  expect(await head.text()).toBe('')
  for (let i = 0; i < 21; i++) {
    const response = await handleDownload(new Request(url, { headers: { range: 'bytes=-2' } }), env, fakeCtx, url, segment)
    expect(response.status).toBe(206)
    expect(response.headers.get('content-range')).toBe('bytes 1-2/3')
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array([2, 3]))
  }
  const invalid = await handleDownload(new Request(url, { headers: { range: 'bytes=3-4' } }), env, fakeCtx, url, segment)
  expect(invalid.status).toBe(416)
  expect(invalid.headers.get('content-range')).toBe('bytes */3')
})
