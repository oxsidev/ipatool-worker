// App Store storefront identification.
// One account maps to one storefront. Callers must not walk this table to
// probe other countries — catalogRequests() returns that one country or none.

export const STOREFRONT_TO_REGION = {
  '143441': 'US',
  '143442': 'FR',
  '143443': 'DE',
  '143444': 'GB',
  '143445': 'AT',
  '143446': 'BE',
  '143447': 'FI',
  '143448': 'GR',
  '143449': 'IE',
  '143450': 'IT',
  '143451': 'LU',
  '143452': 'NL',
  '143453': 'PT',
  '143454': 'ES',
  '143455': 'CA',
  '143456': 'SE',
  '143457': 'NO',
  '143458': 'DK',
  '143459': 'CH',
  '143460': 'AU',
  '143461': 'NZ',
  '143462': 'JP',
  '143463': 'HK',
  '143464': 'SG',
  '143465': 'CN',
  '143466': 'KR',
  '143467': 'IN',
  '143468': 'MX',
  '143469': 'RU',
  '143470': 'TW',
  '143471': 'VN',
  '143472': 'ZA',
  '143473': 'MY',
  '143474': 'PH',
  '143475': 'TH',
  '143476': 'ID',
  '143477': 'PK',
  '143478': 'PL',
  '143479': 'SA',
  '143480': 'TR',
  '143481': 'AE',
  '143482': 'HU',
  '143483': 'CL',
  '143484': 'NP',
  '143485': 'PA',
  '143486': 'LK',
  '143487': 'RO',
  '143488': 'MV',
  '143489': 'CZ',
  '143490': 'BD',
  '143491': 'IL',
  '143492': 'UA',
  '143493': 'KW',
  '143494': 'HR',
  '143495': 'CR',
  '143496': 'SK',
  '143497': 'LB',
  '143498': 'QA',
  '143499': 'SI',
  '143500': 'RS',
  '143501': 'CO',
  '143502': 'VE',
  '143503': 'BR',
  '143504': 'GT',
  '143505': 'AR',
  '143506': 'SV',
  '143507': 'PE',
  '143508': 'DO',
  '143509': 'EC',
  '143510': 'HN',
  '143511': 'JM',
  '143512': 'NI',
  '143513': 'PY',
  '143514': 'UY',
  '143515': 'MO',
  '143516': 'EG',
  '143517': 'KZ',
  '143518': 'EE',
  '143519': 'LV',
  '143520': 'LT',
  '143521': 'MT',
  '143522': 'LI',
  '143523': 'MD',
  '143524': 'AM',
  '143525': 'BW',
  '143526': 'BG',
  '143527': 'CI',
  '143528': 'JO',
  '143529': 'KE',
  '143530': 'MK',
  '143531': 'MG',
  '143532': 'ML',
  '143533': 'MU',
  '143534': 'NE',
  '143535': 'SN',
  '143536': 'TN',
  '143537': 'UG',
  '143538': 'AI',
  '143539': 'BS',
  '143540': 'AG',
  '143541': 'BB',
  '143542': 'BM',
  '143543': 'VG',
  '143544': 'KY',
  '143545': 'DM',
  '143546': 'GD',
  '143547': 'MS',
  '143548': 'KN',
  '143549': 'LC',
  '143550': 'VC',
  '143551': 'TT',
  '143552': 'TC',
  '143553': 'GY',
  '143554': 'SR',
  '143555': 'BZ',
  '143556': 'BO',
  '143557': 'CY',
  '143558': 'IS',
  '143559': 'BH',
  '143560': 'BN',
  '143561': 'NG',
  '143562': 'OM',
  '143563': 'DZ',
  '143564': 'AO',
  '143565': 'BY',
  '143566': 'UZ',
  '143568': 'AZ',
  '143571': 'YE',
  '143572': 'TZ',
  '143573': 'GH',
  '143575': 'AL',
  '143592': 'MN',
}

export const REGION_NAMES = {
  CN: '国区',
  US: '美区',
  JP: '日区',
  HK: '港区',
  TW: '台区',
  MO: '澳门',
  GB: '英区',
  DE: '德区',
  FR: '法区',
  CA: '加区',
  AU: '澳区',
  KR: '韩区',
  IN: '印区',
  BR: '巴西区',
  RU: '俄区',
  SG: '新加坡',
}

const HEADER_KEYS = ['x-set-apple-store-front', 'x-apple-store-front', 'x-apple-storefront']

export function normalizeStorefront(raw) {
  if (raw == null) return ''
  const trimmed = String(raw).trim()
  if (!trimmed) return ''
  const alpha = trimmed.replace(/[^a-zA-Z]/g, '').toUpperCase()
  if (alpha === 'UK') return 'GB'
  if (alpha.length >= 2 && alpha.length <= 3) return alpha
  const digits = trimmed.match(/^\d+/)?.[0]
  if (digits && STOREFRONT_TO_REGION[digits]) return STOREFRONT_TO_REGION[digits]
  return ''
}

export function formatRegionLabel(region) {
  const code = normalizeStorefront(region)
  if (!code) return '地区未识别'
  const name = REGION_NAMES[code]
  return name ? `${name} ${code}` : code
}

// Apple's storefront headers reach us through /apple/proxy, which rebuilds them
// with Headers.forEach() and therefore always lower-cases the names. Look them
// up case-insensitively instead of by exact key, or this returns '' forever.
export function headerValue(headers, name) {
  if (!headers || typeof headers !== 'object') return undefined
  const wanted = name.toLowerCase()
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === wanted) return value
  }
  return undefined
}

export function regionFromHeaders(headers) {
  for (const key of HEADER_KEYS) {
    const region = normalizeStorefront(headerValue(headers, key))
    if (region) return region
  }
  return ''
}

function firstRegion(values) {
  for (const value of values) {
    const region = normalizeStorefront(value)
    if (region) return region
  }
  return ''
}

/**
 * Identify the store to show and search. `countries` is either empty or the
 * single account store — never a list of other regions to scan.
 */
export function identifyStoreRegion({
  accountInfo,
  address,
  headerRegion,
  headers,
  accountRegion,
  app,
} = {}) {
  const info = accountInfo && typeof accountInfo === 'object' ? accountInfo : {}
  const addr = (address && typeof address === 'object' ? address : null) || info.address || {}
  const fromInfo = firstRegion([
    addr.countryCode,
    info.countryCode,
    info.countryISOCode,
    info.country,
    info.storefront,
    info.storeFront,
    info.storefrontId,
    info.storeFrontId,
  ])
  const fromHeader = normalizeStorefront(headerRegion) || regionFromHeaders(headers)
  const fromSaved = normalizeStorefront(accountRegion)
  const appRegion = firstRegion([app?.country, app?.countryCode, app?.storefront, app?.storeFront])
  const region = fromInfo || fromHeader || fromSaved || ''
  let source = 'unknown'
  if (fromInfo) source = 'account'
  else if (fromHeader) source = 'storefront'
  else if (fromSaved) source = 'saved'
  return {
    region,
    appRegion,
    mismatch: Boolean(region && appRegion && region !== appRegion),
    source,
    label: region ? formatRegionLabel(region) : '地区未识别',
    countries: region ? [region] : [],
  }
}

/** The only catalog request for this account. Extra region hints are ignored. */
export function catalogRequests(region) {
  const country = normalizeStorefront(region)
  if (!country) return []
  return [{ country }]
}
