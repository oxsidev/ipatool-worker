import { accountFilePattern } from './accountBackup.js'
import { isOfflineError, markRequestFailed, markRequestSucceeded } from './connectivity.js'
import { notifyAdminSessionExpired } from './api.js'

export const davDefaults = {
  url: 'https://box.oonn.me/dav',
  username: 'alone',
  password: '',
  directory: 'ipatool/accounts',
}

export function davBackupNames(xml, directory, Parser = globalThis.DOMParser) {
  const document = new Parser().parseFromString(xml, 'application/xml')
  if (document.documentElement?.namespaceURI !== 'DAV:' ||
    document.documentElement.localName !== 'multistatus') throw new Error('无法读取 WebDAV 目录列表')
  const names = new Set()
  const root = decodeURIComponent(directory.pathname)
  for (const response of document.getElementsByTagNameNS('DAV:', 'response')) {
    const href = response.getElementsByTagNameNS('DAV:', 'href')[0]?.textContent?.trim()
    if (!href) continue
    try {
      const url = new URL(href, directory)
      if (url.origin !== directory.origin || url.search || url.hash) continue
      const path = decodeURIComponent(url.pathname)
      if (!path.startsWith(root)) continue
      const name = path.slice(root.length)
      if (accountFilePattern.test(name)) names.add(name)
    } catch {
      // Ignore malformed hrefs.
    }
  }
  return [...names]
}

export function createDav({ url, username, password, directory }, request = fetch, Parser) {
  let base
  try {
    base = new URL(url.trim())
    if (base.protocol !== 'https:' || base.username || base.password ||
      /[?#]/.test(url) || /[\\]/.test(url) || /^https:\/\/[^/]*@/i.test(url.trim())) throw new Error()
  } catch {
    throw new Error('请输入有效的 HTTPS WebDAV 地址')
  }
  if (!username.trim() || username.includes(':') || !password) throw new Error('请填写有效的 WebDAV 用户名和密码')
  const parts = directory.trim().replace(/^\/+|\/+$/g, '').split('/')
  if (parts.some(part => !part || part === '.' || part === '..' || part.includes('\\'))) {
    throw new Error('请输入有效的远程目录')
  }
  const basePath = base.pathname.replace(/\/+$/, '') + '/'
  base.pathname = basePath
  const paths = parts.map((_, index) => {
    const target = new URL(base)
    target.pathname = basePath + parts.slice(0, index + 1).map(encodeURIComponent).join('/') + '/'
    return target
  })
  const folder = paths.at(-1)
  const authorization = 'Basic ' + btoa(Array.from(
    new TextEncoder().encode(username + ':' + password), byte => String.fromCharCode(byte),
  ).join(''))

  function fail(method, status) {
    if (status === 401) return new Error('WebDAV 鉴权失败，请检查用户名和密码')
    if (status === 413) return new Error('WebDAV 请求或响应超过 256 KiB')
    if (status === 504) return new Error('WebDAV 请求超时')
    return new Error(`WebDAV ${method} 失败（HTTP ${status}）`)
  }

  async function send(method, target, { depth = 0, body, allow = [], createOnly = false } = {}) {
    let response
    try {
      response = await request('/api/webdav', {
        method: 'POST',
        redirect: 'error',
        headers: {
          'x-dav-method': method,
          'x-dav-url': target.href,
          'x-dav-authorization': authorization,
          'x-dav-depth': String(depth),
          ...(createOnly ? { 'x-dav-if-none-match': '*' } : {}),
        },
        body,
      })
    } catch (error) {
      // A dead link is not a broken WebDAV setup: say so and let the caller
      // offer a retry instead of sending the user to re-enter the config.
      if (isOfflineError(error)) {
        markRequestFailed()
        throw new Error('当前离线，网络恢复后重试 WebDAV', { cause: error })
      }
      throw new Error('无法连接 WebDAV 代理', { cause: error })
    }
    markRequestSucceeded()
    // 401 有两种来源：WebDAV 自身鉴权失败（非 JSON 响应，交给 fail()）与
    // 代理层管理员会话过期（JSON 响应，需要登出重登）。
    if (response.status === 401 && response.headers.get('content-type')?.startsWith('application/json')) {
      notifyAdminSessionExpired(response)
      throw new Error('管理员会话已过期，请重新登录')
    }
    if (response.ok || allow.includes(response.status)) return response
    throw fail(method, response.status)
  }

  async function exists(target) {
    return (await send('PROPFIND', target, { allow: [404] })).ok
  }

  return {
    async test() {
      // Nearest existing ancestor. Creating a directory needs that ancestor, and
      // a fresh install has none of the configured levels yet.
      for (const target of [...paths].reverse().concat(base)) {
        if (await exists(target)) return target
      }
      throw new Error('找不到 WebDAV 目录或父目录')
    },
    async ensureDirectory() {
      // MKCOL is only valid on a missing collection. A 405 means the collection
      // already exists, but RFC 4918 also allows 405 when the parent is missing,
      // so re-probe before trusting it. Anything else (401, 409, 5xx) must fail:
      // continuing would report success and then drop the account from every
      // subsequent backup while the copy in this folder is never refreshed.
      for (const target of paths) {
        const response = await send('MKCOL', target, { allow: [405] })
        if (!response.ok && !(await exists(target))) throw fail('MKCOL', response.status)
      }
    },
    async put(name, data, { createOnly = false } = {}) {
      const response = await send('PUT', new URL(name, folder), {
        body: JSON.stringify(data), createOnly, allow: createOnly ? [412] : [],
      })
      return response.ok
    },
    async list() {
      const response = await send('PROPFIND', folder, { depth: 1, allow: [404] })
      if (response.status === 404) throw new Error('WebDAV 备份目录不存在，请先备份')
      return davBackupNames(await response.text(), folder, Parser)
    },
    async get(name) {
      const response = await send('GET', new URL(name, folder))
      return response.text()
    },
  }
}
