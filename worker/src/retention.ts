import type { Env } from './types'
import { jsonResponse } from './download-guard'
import { methodNotAllowed } from './http'

const POLICY_KEY = 'ipa:retention-days'
const DAY = 86_400_000

function validDays(days: unknown): days is number {
  return typeof days === 'number' && Number.isInteger(days) && days >= 1 && days <= 3650
}

export async function retentionDays(env: Env): Promise<number | null> {
  const days = Number(await env.KV.get(POLICY_KEY))
  return validDays(days) ? days : null
}

export function expirationFor(days: number | null, now: number): number | null {
  return days === null ? null : now + days * DAY
}

export async function handleRetentionPolicy(req: Request, env: Env): Promise<Response> {
  if (req.method === 'GET') return jsonResponse({ days: await retentionDays(env) })
  if (req.method !== 'PUT') return methodNotAllowed('GET, PUT')
  const body = await req.json<{ days?: unknown; confirm?: boolean }>().catch(() => null)
  if (body?.confirm !== true || (body.days !== null && !validDays(body.days))) {
    return jsonResponse({ error: '请确认保留策略，天数须为 1 至 3650 的整数' }, { status: 400 })
  }
  await env.KV.put(POLICY_KEY, body.days === null ? 'long-term' : String(body.days))
  return jsonResponse({ days: body.days })
}
