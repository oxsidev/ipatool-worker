import type { Env, AssetMetadata } from './types'
import { ASSET_KEY_RE, sweepIncompleteUploads } from './download-guard'

/**
 * Keys examined per cron invocation before the run stops and resumes next time.
 * A full scan of a large namespace inside one cron tick is what silently times
 * the run out mid-way; a bounded slice always makes progress instead of dying
 * with half the namespace unscanned.
 */
const MAX_KEYS_PER_RUN = 1000
/**
 * Resume mark: the last `asset:` key this scan *attempted*, examined or not.
 *
 * It has to be a name and not an offset because the scan deletes keys, and an
 * index into a shrinking namespace points somewhere different on the next run.
 * It has to be the key the loop stopped *at* (not the last one it finished),
 * because that key was never examined.
 */
const ASSET_RESUME_KEY = 'cleanup:asset-resume'

export async function runScheduledCleanup(
  env: Env,
  now: Date = new Date(),
  maxKeysPerRun = MAX_KEYS_PER_RUN
): Promise<number> {
  await sweepIncompleteUploads(env, now.getTime()).catch((err) => {
    console.warn('incomplete upload sweep failed:', err)
  })

  const resumeAfter = (await env.KV.get(ASSET_RESUME_KEY).catch(() => null)) || ''
  return scanAssets(env, now, resumeAfter, maxKeysPerRun)
}

async function scanAssets(
  env: Env,
  now: Date,
  startAfter: string,
  maxKeysPerRun: number
): Promise<number> {
  let cursor: string | undefined
  let examined = 0
  let deleted = 0
  let started = false
  /** False while budget is left over for the next run to finish the scan. */
  let finished = true
  do {
    const page: KVNamespaceListResult<unknown, string> = await env.KV.list({ prefix: 'asset:', cursor })
    for (const { name } of page.keys) {
      // Names an earlier run already looked at are skipped by name. Reaching the
      // first unseen key is what clears the skip: from here every key is new,
      // whether or not its neighbours were deleted by the previous run.
      if (!started) {
        if (name <= startAfter) continue
        started = true
      }
      if (examined >= maxKeysPerRun) {
        // Not examined yet: resume *at* this key next time.
        await env.KV.put(ASSET_RESUME_KEY, name)
        finished = false
        return deleted
      }
      examined++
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
  // Reached the end of the namespace: the next run starts from the beginning.
  // Clearing the mark here (and not only on the delete path) matters because a
  // run can finish the namespace while an earlier run's mark is still stored.
  if (startAfter && finished) await env.KV.delete(ASSET_RESUME_KEY).catch(() => {})
  return deleted
}
