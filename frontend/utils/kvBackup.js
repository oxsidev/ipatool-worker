import { encryptAccount, parseBackup } from './accountBackup.js'
import { backupRegion } from '../../shared/accountBackupNames.js'
import { apiFetch, notifyAdminSessionExpired } from './api.js'
import { readBackupSetting } from './backupSettings.js'

const path = '/api/account-backups'
export const kvEnabledSetting = 'kvEnabled'

export async function readKvEnabled(read = readBackupSetting) {
  return (await read(kvEnabledSetting)) === true
}

async function send(target, options) {
  let result
  try {
    result = await apiFetch(target, options)
  } catch {
    throw new Error('无法连接 Worker KV，请检查网络')
  }
  const { response, data } = result
  if (response.status === 401) {
    notifyAdminSessionExpired(response)
    throw new Error('管理员会话已过期，请重新登录')
  }
  if (!response.ok) throw new Error(data.error || 'Worker KV 操作失败')
  return data
}

export function listKvBackups(cursor) {
  return send(cursor ? `${path}?cursor=${encodeURIComponent(cursor)}` : path)
}

export async function loadKvBackup(name, listed) {
  const file = parseBackup(JSON.stringify(await send(`${path}/${encodeURIComponent(name)}`)))
  if (['email', 'region', 'updatedAt'].some(key => file[key] !== listed[key])) {
    throw new Error('备份已更新，请重新读取列表')
  }
  return file
}

export async function deleteKvBackup(name) {
  await send(`${path}/${encodeURIComponent(name)}`, { method: 'DELETE' })
}

export async function backupToKv(emails, load, master) {
  if (emails.length > 100) throw new Error('一次最多备份 100 个本地账号')
  const results = []
  for (const email of emails) {
    try {
      const account = await load(email)
      if (!account?.password) {
        results.push({ email, ok: false, message: '已跳过，缺少密码' })
        continue
      }
      const file = await encryptAccount({ ...account, region: backupRegion(account.region) }, master)
      const { name } = await send(path, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(file),
      })
      results.push({ email, name, ok: true, message: '备份成功' })
    } catch (error) {
      results.push({ email, ok: false, message: error.message })
    }
  }
  return results
}
