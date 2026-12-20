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

describe('bounded cleanup scan', () => {
  /**
   * KV that pages like the real binding. The delete log exists because the
   * interesting failure mode is deleting keys *while* paging past them: a real
   * namespace has no stable index, so a resume mark must be a name, never a
   * position, and a run must not re-derive its position from a shrinking list.
   */
  class PagedKV extends FakeKV {
    pageSize = 3
    deletes: string[] = []
    /**
     * A real namespace cursor names the last key returned, so paging is immune
     * to keys being deleted behind it. An index-based fake would make the test
     * fail on the harness, not on the Worker.
     */
    async list({ prefix, cursor }: { prefix?: string; cursor?: string }) {
      const all = Array.from(this.store.keys()).filter(k => !prefix || k.startsWith(prefix)).sort()
      const start = cursor ? all.findIndex(k => k > cursor) : 0
      if (start < 0) return { keys: [], list_complete: true, cursor: '' }
      const slice = all.slice(start, start + this.pageSize)
      const done = start + this.pageSize >= all.length
      return {
        keys: slice.map(name => ({ name, expiration: undefined })),
        list_complete: done,
        cursor: done ? '' : slice[slice.length - 1]!,
      }
    }
    override async delete(key: string) {
      this.deletes.push(key)
      this.store.delete(key)
    }
  }

  function setup(count: number, retention: Partial<AssetMetadata> = { keep: false, expiresAt: +now - 1000 }) {
    const kv = new PagedKV()
    const r2 = new FakeR2()
    for (let i = 0; i < count; i++) {
      const [k, v] = asset(`id${i}`, retention)
      kv.store.set(k, JSON.stringify(v))
      r2.store.set(v.r2Key, true)
    }
    const env = { KV: kv as unknown as KVNamespace, R2: r2 as unknown as R2Bucket } as unknown as Env
    return { env, kv, r2 }
  }

  it('stops at the key budget and resumes from the saved mark next run', async () => {
    const { env, kv, r2 } = setup(9)
    // Budget of 4 keys: the first run deletes 4 and remembers the first key it
    // did NOT examine, so the next run cannot skip it.
    expect(await runScheduledCleanup(env, now, 4)).toBe(4)
    expect(kv.store.get('cleanup:asset-resume')).toBe('asset:id4')
    // Continuing from a name, not from a position: the records skipped by the
    // budget are still deleted even though the first run removed earlier keys.
    expect(await runScheduledCleanup(env, now, 4)).toBe(4)
    expect(await runScheduledCleanup(env, now, 4)).toBe(1)
    // A finished scan clears the mark so the next run starts over.
    expect(kv.store.has('cleanup:asset-resume')).toBe(false)
    expect(r2.store.size).toBe(0)
    expect(kv.store.size).toBe(0)
  })

  it('never skips or repeats a record across resume boundaries', async () => {
    const { env, kv } = setup(9)
    let runs = 0
    while ([...kv.store.keys()].some(k => k.startsWith('asset:')) && runs++ < 20) {
      await runScheduledCleanup(env, now, 2)
    }
    // Every asset key deleted exactly once: a positional cursor would have
    // skipped the keys that shifted left after each delete.
    expect(kv.deletes.filter(k => k.startsWith('asset:')).sort())
      .toEqual(Array.from({ length: 9 }, (_, i) => `asset:id${i}`).sort())
  })

  it('clears the resume mark once the whole namespace was examined', async () => {
    const { env, kv } = setup(5, { keep: true })
    // A budget smaller than the namespace leaves a mark pointing at the record
    // this run did not reach, so nothing is ever silently skipped.
    expect(await runScheduledCleanup(env, now, 4)).toBe(0)
    expect(kv.store.get('cleanup:asset-resume')).toBe('asset:id4')
    // The run that reaches the end of the namespace clears it, so the next pass
    // starts from the top instead of resuming at a name that may be gone.
    expect(await runScheduledCleanup(env, now, 4)).toBe(0)
    expect(kv.store.has('cleanup:asset-resume')).toBe(false)
    expect(kv.store.size).toBe(5)
  })
})
