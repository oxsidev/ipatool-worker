import { accountFilename } from '../../shared/accountBackupNames.js'
import { methodNotAllowed } from './http'
import type { Env } from './types'
import { BodyTooLarge, limitedBody } from './limited-body'

export const accountBackupPath = '/api/account-backups'
const prefix = 'account-backup:'
const maxNames = 32
const namePattern = /^[A-Z]{2}-[a-zA-Z0-9_-](?:[a-zA-Z0-9._-]{0,118}[a-zA-Z0-9_-])?(?:-(?:[2-9]|[12][0-9]|3[0-2]))?\.json$/
const maxBytes = 16 * 1024
const pageSize = 100
const headers = { 'cache-control': 'no-store' }

interface Metadata {
  format: 'ipatool-account'
  version: 1
  email: string
  region: string
  updatedAt: string
}

function json(data: unknown, status = 200) {
  return Response.json(data, { status, headers })
}

function metadata(value: unknown): Metadata | undefined {
  if (!value || typeof value !== 'object') return
  const { format, version, email, region, updatedAt } = value as Partial<Metadata>
  if (format !== 'ipatool-account' || version !== 1 ||
      typeof email !== 'string' || email.trim() !== email || new TextEncoder().encode(email).length > 254 || !/^[^@\s\x00-\x1f\x7f]+@[^@\s\x00-\x1f\x7f]+$/u.test(email) ||
      typeof region !== 'string' || region.length !== 2 || !/^[A-Z]{2}$/.test(region) ||
      typeof updatedAt !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(updatedAt)) return
  const time = new Date(updatedAt)
  if (!Number.isFinite(time.getTime()) || time.toISOString() !== updatedAt) return
  return { format, version, email, region, updatedAt }
}

function base64Length(value: unknown) {
  if (typeof value !== 'string') return 0
  try {
    const bytes = atob(value)
    return btoa(bytes) === value ? bytes.length : 0
  } catch {
    return 0
  }
}

function candidateKeys({ email, region }: Metadata) {
  const stem = accountFilename(email, region).slice(0, -5)
  return Array.from({ length: maxNames }, (_, index) =>
    prefix + stem + (index === 0 ? '' : `-${index + 1}`) + '.json')
}

export class AccountBackupWriter {
  private pending = Promise.resolve()

  constructor(private state: DurableObjectState, private env: Env) {}

  async fetch(request: Request): Promise<Response> {
    const operation = this.pending.then(() => this.mutate(request))
    this.pending = operation.then(() => {}, () => {})
    try {
      return await operation
    } catch {
      return json({ error: '暂时无法访问 Worker KV，请稍后重试' }, 503)
    }
  }

  private async mutate(request: Request) {
    const { storage } = this.state
    const kv = this.env.KV
    if (request.method === 'DELETE') {
      const name = new URL(request.url).pathname.slice(accountBackupPath.length + 1)
      if (!namePattern.test(name)) return json({ error: '备份名称无效' }, 400)
      const key = prefix + name
      if (await storage.get(key) !== undefined) {
        await kv.delete(key)
        await storage.delete(key)
      }
      return new Response(null, { status: 204, headers })
    }

    const file = await request.json<Metadata>()
    const { email, region } = file
    const keys = candidateKeys(file)
    const owners = await storage.get<string>(keys)
    // Candidate sets can overlap when an email prefix itself ends in a number.
    const existing = keys.find(key => owners.get(key) === email)
    let target = existing
    if (!target) {
      for (const key of keys) {
        if (!owners.has(key) && await kv.get(key) === null) {
          target = key
          // Persist ownership before writing to KV so retries survive restarts.
          await storage.put(key, email)
          break
        }
      }
    }
    if (!target) return json({ error: '同名账号备份已达上限' }, 409)
    const { format, version, updatedAt } = file
    await kv.put(target, JSON.stringify(file), { metadata: { format, version, email, region, updatedAt } })
    return json({ name: target.slice(prefix.length) }, 201)
  }
}

function writer(env: Env) {
  const binding = env.ACCOUNT_BACKUP_WRITER
  if (!binding) throw new Error('Missing account backup writer binding')
  return binding.get(binding.idFromName('account-backups'))
}

async function writeBackup(request: Request, env: Env) {
  if (request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
    return json({ error: '备份请求必须使用 JSON' }, 415)
  }
  let file
  try {
    const body = await limitedBody(request, maxBytes)
    file = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body ?? undefined))
  } catch (error) {
    return error instanceof BodyTooLarge
      ? json({ error: '单个账号备份不能超过 16 KiB' }, 413)
      : json({ error: '备份 JSON 无效' }, 400)
  }
  const meta = metadata(file)
  if (!meta || Object.keys(file).length !== 8 ||
      base64Length(file.salt) !== 16 || base64Length(file.iv) !== 12 || base64Length(file.ciphertext) <= 16) {
    return json({ error: '请提交一份有效的加密账号备份' }, 400)
  }
  return writer(env).fetch(new Request(request.url, {
    method: 'PUT',
    body: JSON.stringify({ ...meta, salt: file.salt, iv: file.iv, ciphertext: file.ciphertext }),
  }))
}

export async function handleAccountBackups(request: Request, url: URL, env: Env) {
  const { method } = request
  const kv = env.KV
  try {
    if (url.pathname === accountBackupPath) {
      if (method === 'PUT') return await writeBackup(request, env)
      if (method !== 'GET') return methodNotAllowed('GET, PUT')
      const cursor = url.searchParams.get('cursor') ?? undefined
      if (cursor !== undefined && (!cursor || cursor.length > 4096)) {
        return json({ error: '备份列表分页参数无效' }, 400)
      }
      const page = await kv.list<Metadata>({ prefix, limit: pageSize, cursor })
      const records = []
      for (const key of page.keys) {
        const name = key.name.slice(prefix.length)
        const file = metadata(key.metadata)
        if (key.name.startsWith(prefix) && file && candidateKeys(file).includes(key.name)) records.push({ name, file })
      }
      return json({ records, cursor: page.list_complete ? null : page.cursor })
    }

    const name = url.pathname.slice(accountBackupPath.length + 1)
    if (!namePattern.test(name)) return json({ error: '备份名称无效' }, 400)
    if (method === 'GET') {
      const file = await kv.get(prefix + name)
      if (file === null) return json({ error: '找不到此账号备份' }, 404)
      return new Response(file, { headers: { ...headers, 'content-type': 'application/json' } })
    }
    if (method === 'DELETE') {
      return await writer(env).fetch(new Request(url, { method }))
    }
    return methodNotAllowed('GET, DELETE')
  } catch {
    return json({ error: '暂时无法访问 Worker KV，请稍后重试' }, 503)
  }
}
