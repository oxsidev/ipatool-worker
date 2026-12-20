const KEY = 'ipa:favorites'

function entry(app, versionId = '') {
  const trackId = String(app?.trackId ?? '')
  if (!/^\d+$/.test(trackId)) return null
  return {
    trackId,
    trackName: String(app.trackName || trackId).slice(0, 256),
    versionId: String(versionId).slice(0, 128),
  }
}

export function sameFavorite(a, b) {
  return a.trackId === String(b.trackId) && a.versionId === b.versionId
}

export function readFavorites(storage) {
  try {
    const saved = JSON.parse(storage.getItem(KEY))
    return Array.isArray(saved) ? saved.map(item => entry(item, item?.versionId)).filter(Boolean) : []
  } catch {
    return []
  }
}

export function toggleFavorite(storage, favorites, app, versionId = '') {
  const item = entry(app, versionId)
  if (!item) throw new Error('应用 ID 无效')
  const saved = favorites.some(favorite => sameFavorite(favorite, item))
    ? favorites.filter(favorite => !sameFavorite(favorite, item))
    : [...favorites, item]
  storage.setItem(KEY, JSON.stringify(saved))
  return saved
}
