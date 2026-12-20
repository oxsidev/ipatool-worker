// Keeps half-filled forms across a remount or a reload (offline, flaky network,
// tab evicted on iOS). sessionStorage dies with the tab, but it is still
// plaintext on disk and readable by anything that can run in the page, so only
// non-secret fields are ever written here: usernames, account emails, search
// terms. Passwords and verification codes stay in component memory and are
// re-typed after a reload.

const PREFIX = 'ipatool-draft:'

function store() {
  try {
    return typeof sessionStorage === 'undefined' ? null : sessionStorage
  } catch {
    return null
  }
}

export function readDraft(key) {
  const target = store()
  if (!target) return null
  try {
    const raw = target.getItem(PREFIX + key)
    if (!raw) return null
    const value = JSON.parse(raw)
    return value && typeof value === 'object' ? value : null
  } catch {
    return null
  }
}

export function writeDraft(key, value) {
  const target = store()
  if (!target) return
  try {
    target.setItem(PREFIX + key, JSON.stringify(value))
  } catch {
    // Quota or private mode: losing the draft is acceptable, failing the form is not.
  }
}

export function clearDraft(key) {
  const target = store()
  if (!target) return
  try {
    target.removeItem(PREFIX + key)
  } catch {
    // ignore
  }
}

// Merges the saved draft over an initial object, ignoring unknown keys so a
// stale draft cannot inject new fields.
export function hydrate(initial, key, fields) {
  const draft = readDraft(key)
  if (!draft) return { ...initial }
  const merged = { ...initial }
  let dropped = false
  for (const field of fields ?? Object.keys(initial)) {
    if (field in draft && typeof draft[field] === typeof initial[field]) {
      merged[field] = draft[field]
    }
  }
  // Drafts written by older builds also carried passwords and verification
  // codes. Anything the caller did not ask for is dropped from storage here, so
  // an upgrade cleans the plaintext out instead of leaving it behind.
  for (const field of Object.keys(draft)) {
    if (!(field in initial)) {
      dropped = true
      break
    }
  }
  if (dropped) writeDraft(key, pick(merged, Object.keys(initial)))
  return merged
}

// Picks only the given fields out of a reactive form object.
export function pick(form, fields) {
  const value = {}
  for (const field of fields) value[field] = form[field] ?? ''
  return value
}
