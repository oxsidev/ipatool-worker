export function backupRegion(region) {
  return typeof region === 'string' && /^[a-z]{2}$/i.test(region.trim())
    ? region.trim().toUpperCase()
    : 'ZZ'
}

export function accountFilename(email, region) {
  const prefix = email.split('@')[0].replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^\.+/, '').slice(0, 120).replace(/[.]+$/, '')
  return `${backupRegion(region)}-${prefix || 'account'}.json`
}
