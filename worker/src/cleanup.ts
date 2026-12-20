import type { Env, AssetMetadata } from './types'
import { ASSET_KEY_RE, sweepIncompleteUploads } from './download-guard'

export async function runScheduledCleanup(env: Env, now: Date = new Date()): Promise<number> {
  await sweepIncompleteUploads(env, now.getTime()).catch((err) => {
    console.warn('incomplete upload sweep failed:', err)
  })

  let cursor: string | undefined
  let deleted = 0
  do {
    const page: KVNamespaceListResult<unknown, string> = await env.KV.list({ prefix: 'asset:', cursor })
    for (const { name } of page.keys) {
      const raw = await env.KV.get(name)
      if (!raw) continue
      let asset: AssetMetadata | null
      try {
        asset = JSON.parse(raw) as AssetMetadata | null
      } catch {
        continue
      }
      if (!asset || asset.keep !== false || typeof asset.expiresAt !== 'number' ||
          !Number.isFinite(asset.expiresAt) || asset.expiresAt > now.getTime() ||
          typeof asset.r2Key !== 'string' || ASSET_KEY_RE.exec(asset.r2Key)?.[1] !== name.slice(6)) continue
      try {
        await env.R2.delete(asset.r2Key)
        await env.KV.delete(name)
        deleted++
      } catch (err) {
        console.warn('expired IPA cleanup failed:', err)
      }
    }
    cursor = page.list_complete ? undefined : page.cursor
  } while (cursor)
  return deleted
}
