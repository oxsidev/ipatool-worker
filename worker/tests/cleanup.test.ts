import { describe, expect, it } from 'vitest'
import { runScheduledCleanup } from '../src/cleanup'
import { expirationFor, handleRetentionPolicy, retentionDays } from '../src/retention'
import { handleAssetRetention } from '../src/r2'
import type { Env, AssetMetadata } from '../src/types'

class FakeKV {
  store = new Map<string, string>()
  async get(key: string) { return this.store.get(key) ?? null }
  async put(key: string, value: string) { this.store.set(key, value) }
  async delete(key: string) { this.store.delete(key) }
  async list({ prefix }: { prefix?: string; cursor?: string }) {
    const keys = Array.from(this.store.keys())
      .filter((k) => !prefix || k.startsWith(prefix))
      .map((name) => ({ name, expiration: undefined }))
    return { keys, list_complete: true, cursor: '' }
  }
}

class FakeR2 {
  store = new Map<string, boolean>()
  /** Records every `delete()` invocation: arg is the raw value (string|string[]). */
  deleteCalls: Array<string | string[]> = []
  delete = async (key: string | string[]) => {
    this.deleteCalls.push(key)
    const keys = Array.isArray(key) ? key : [key]
    for (const k of keys) this.store.delete(k)
  }
}

function makeMeta(
  bundleId: string,
  version: string,
  uploadedAt: number,
  key: string,
  size = 100
): AssetMetadata {
  return {
    bundleId,
    version,
    title: bundleId,
    size,
    contentType: 'application/octet-stream',
    uploadedAt,
    r2Key: key,
  }
}

function fakeEnv(items: Array<[string, AssetMetadata]>): { env: Env; kv: FakeKV; r2: FakeR2 } {
  const kv = new FakeKV()
  const r2 = new FakeR2()
  for (const [k, v] of items) {
    kv.store.set(k, JSON.stringify(v))
    r2.store.set(v.r2Key, true)
  }
  const env = {
    KV: kv as unknown as KVNamespace,
    R2: r2 as unknown as R2Bucket,
  } as unknown as Env
  return { env, kv, r2 }
}

const now = new Date('2026-12-20T20:00:00Z')

function asset(id: string, retention: Partial<AssetMetadata> = {}): [string, AssetMetadata] {
  return [`asset:${id}`, {
    ...makeMeta('com.test', '1', 1, `app/com.test/1/${id}.ipa`),
    ...retention,
  }]
}

describe('daily cleanup', () => {
  it('deletes at the exact expiration and preserves kept, future and legacy IPAs', async () => {
    const { env, kv, r2 } = fakeEnv([
      asset('boundary', { keep: false, expiresAt: +now }),
      asset('expired', { keep: false, expiresAt: +now - 1 }),
      asset('future', { keep: false, expiresAt: +now + 1 }),
      asset('kept', { keep: true, expiresAt: +now - 1 }),
      asset('legacy'),
      asset('invalid', { keep: false, expiresAt: null }),
      asset('mismatch', { keep: false, expiresAt: +now, r2Key: 'app/com.test/1/legacy.ipa' }),
    ])
    r2.store.set('app/com.test/1/orphan.ipa', true)
    expect(await runScheduledCleanup(env, now)).toBe(2)
    expect([...kv.store.keys()]).toEqual(['asset:future', 'asset:kept', 'asset:legacy', 'asset:invalid', 'asset:mismatch'])
    expect(r2.store.has('app/com.test/1/orphan.ipa')).toBe(true)
  })

  it('keeps metadata available for retry when R2 deletion fails', async () => {
    const { env, kv, r2 } = fakeEnv([asset('expired', { keep: false, expiresAt: +now })])
    const remove = r2.delete
    r2.delete = async () => { throw new Error('R2 unavailable') }
    expect(await runScheduledCleanup(env, now)).toBe(0)
    expect(kv.store.has('asset:expired')).toBe(true)
    r2.delete = remove
    expect(await runScheduledCleanup(env, now)).toBe(1)
    expect(kv.store.has('asset:expired')).toBe(false)
  })
})

function put(body: object) {
  return new Request('https://worker.example/r2/retention', {
    method: 'PUT', body: JSON.stringify(body),
  })
}

describe('retention settings', () => {
  it('defaults to indefinite and validates confirmed policy changes', async () => {
    const { env } = fakeEnv([])
    expect(await retentionDays(env)).toBeNull()
    expect(expirationFor(null, +now)).toBeNull()
    for (const body of [{ days: 7 }, { days: 0, confirm: true }, { days: 1.5, confirm: true }]) {
      expect((await handleRetentionPolicy(put(body), env)).status).toBe(400)
    }
    await handleRetentionPolicy(put({ days: 7, confirm: true }), env)
    expect(expirationFor(await retentionDays(env), +now)).toBe(+now + 7 * 86_400_000)
    await handleRetentionPolicy(put({ days: null, confirm: true }), env)
    expect(await retentionDays(env)).toBeNull()
  })

  it('requires confirmation before changing an individual IPA', async () => {
    const { env } = fakeEnv([asset('legacy')])
    expect((await handleAssetRetention(put({ keep: true }), env, 'legacy')).status).toBe(400)
    expect((await handleAssetRetention(put({ keep: false, days: 7, confirm: true }), env, 'legacy')).status).toBe(409)
    await handleRetentionPolicy(put({ days: 7, confirm: true }), env)
    expect(await (await handleAssetRetention(put({ keep: false, days: 7, confirm: true }), env, 'legacy')).json())
      .toMatchObject({ keep: false, expiresAt: expect.any(Number) })
    expect(await (await handleAssetRetention(put({ keep: true, confirm: true }), env, 'legacy')).json())
      .toEqual({ keep: true, expiresAt: null })
  })
})
