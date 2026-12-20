import type { Env, AssetMetadata } from './types'
import { ASSET_KEY_RE, sweepIncompleteUploads } from './download-guard'

const MAX_KEYS_PER_RUN = 100
const ASSET_CURSOR_KEY = 'cleanup:asset-cursor'

export async function runScheduledCleanup(
  env: Env,
  now: Date = new Date(),
  maxKeysPerRun = MAX_KEYS_PER_RUN
): Promise<number> {
  await sweepIncompleteUploads(env, now.getTime()).catch((err) => {
    console.warn('incomplete upload sweep failed:', err)
  })

  const cursor = (await env.KV.get(ASSET_CURSOR_KEY)) || undefined
  const page = await env.KV.list({ prefix: 'asset:', cursor, limit: maxKeysPerRun })
  let deleted = 0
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
  if (!page.list_complete) await env.KV.put(ASSET_CURSOR_KEY, page.cursor)
  else if (cursor) await env.KV.delete(ASSET_CURSOR_KEY)
  return deleted
}
