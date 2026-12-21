import { accountFilename } from '../../shared/accountBackupNames.js'
import { methodNotAllowed } from './http'
import { BodyTooLarge, limitedBody } from './limited-body'

export const accountBackupPath = '/api/account-backups'
const prefix = 'account-backup:'
const namePattern = /^[A-Z]{2}-[a-zA-Z0-9_-][a-zA-Z0-9._-]{0,119}-[0-9a-f]{64}\.json$/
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

async function backupName({ email, region }: Metadata) {
  const identity = new TextEncoder().encode(email)
  const digest = await crypto.subtle.digest('SHA-256', identity)
  const suffix = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
  return `${accountFilename(email, region).slice(0, -5)}-${suffix}.json`
}

async function writeBackup(request: Request, kv: KVNamespace) {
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
  const name = await backupName(meta)
  await kv.put(prefix + name, JSON.stringify({
    ...meta, salt: file.salt, iv: file.iv, ciphertext: file.ciphertext,
  }), { metadata: meta })
  return json({ name }, 201)
}

export async function handleAccountBackups(request: Request, url: URL, kv: KVNamespace) {
  const { method } = request
  try {
    if (url.pathname === accountBackupPath) {
      if (method === 'PUT') return await writeBackup(request, kv)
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
        if (key.name.startsWith(prefix) && namePattern.test(name) && file) records.push({ name, file })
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
      await kv.delete(prefix + name)
      return new Response(null, { status: 204, headers })
    }
    return methodNotAllowed('GET, DELETE')
  } catch {
    return json({ error: '暂时无法访问 Worker KV，请稍后重试' }, 503)
  }
}
