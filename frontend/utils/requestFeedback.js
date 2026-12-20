function noticeContainer(role) {
  const id = `request-${role}`
  let container = document.getElementById(id)
  if (!container) {
    container = document.createElement('div')
    container.id = id
    container.setAttribute('role', role)
    container.className = 'request-notice'
    document.body.append(container)
  }
  return container
}

export function appleRetryFeedback() {
  let notice
  return {
    onRetry(attempt, delay) {
      if (!notice) {
        notice = document.createElement('p')
        noticeContainer('status').append(notice)
      }
      notice.textContent = `Apple 请求失败，等待 ${(delay / 1000).toFixed(2)} 秒后进行第 ${attempt} 次重试…`
    },
    clear() {
      const container = notice?.parentElement
      notice?.remove()
      if (container && !container.childElementCount) container.remove()
    },
  }
}

export function reportUnexpectedError() {
  console.error('Unhandled frontend error')
  noticeContainer('alert').textContent = '页面遇到异常，请刷新后重试。'
}
