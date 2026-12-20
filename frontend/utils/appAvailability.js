export function catalogAvailability(results, knownApp) {
  if (!Array.isArray(results)) return 'unknown'
  if (results.length) return 'available'
  return knownApp ? 'unavailable' : 'not-found'
}

export function appleAvailability(result) {
  const message = result?.customerMessage
  if (typeof message !== 'string') return 'unknown'
  const regional = /not (?:currently )?available in (?:your|this) (?:country|region|storefront|store)|(?:当前|您所在的|你所在的)(?:国家或地区|国家|地区|商店).{0,8}(?:不可用|无法提供|未上架)|(?:不适用于|无法在|未在)(?:当前|您所在的|你所在的)(?:国家或地区|国家|地区|商店)/i
  return regional.test(message) ? 'unavailable' : 'unknown'
}

export function availabilityHint(region) {
  return `此应用在当前账号地区（${region}）可能已下架或不可用，请在 App Store 核对账号地区和已购项目`
}
