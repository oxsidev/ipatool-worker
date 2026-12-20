import { accountFilePattern } from './accountBackup.js'

export const davDefaults = {
  url: 'https://box.oonn.me/dav',
  username: 'alone',
  password: '',
  directory: 'ipatool/accounts',
}

export function davBackupNames(xml, directory, Parser = globalThis.DOMParser) {
  const document = new Parser().parseFromString(xml, 'application/xml')
  if (document.documentElement.namespaceURI !== 'DAV:' ||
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

  async function send(method, target, { depth = 0, body, allow = [] } = {}) {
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
        },
        body,
      })
    } catch {
      throw new Error('无法连接 WebDAV 代理')
    }
    if (response.ok || allow.includes(response.status)) return response
    if (response.status === 401) throw new Error('鉴权失败，请检查管理员会话和 WebDAV 用户名及密码')
    if (response.status === 413) throw new Error('WebDAV 请求或响应超过 256 KiB')
    if (response.status === 504) throw new Error('WebDAV 请求超时')
    throw new Error(`WebDAV ${method} 失败（HTTP ${response.status}）`)
  }

  return {
    async test() {
      for (const target of [...paths].reverse().concat(base)) {
        const response = await send('PROPFIND', target, { allow: [404] })
        if (response.ok) return
      }
      throw new Error('找不到 WebDAV 目录或父目录')
    },
    async ensureDirectory() {
      for (const target of paths) await send('MKCOL', target, { allow: [405] })
    },
    async put(name, data) {
      await send('PUT', new URL(name, folder), { body: JSON.stringify(data) })
    },
    async list() {
      const response = await send('PROPFIND', folder, { depth: 1, allow: [404] })
      if (response.status === 404) return []
      return davBackupNames(await response.text(), folder, Parser)
    },
    async get(name) {
      const response = await send('GET', new URL(name, folder))
      return response.text()
    },
  }
}
