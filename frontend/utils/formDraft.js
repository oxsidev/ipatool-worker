// Keeps half-filled forms across a remount or a reload (offline, flaky network,
// tab evicted on iOS). Only whatever the user typed is stored, in
// sessionStorage: it dies with the tab and never touches credentials at rest
// beyond that one tab's lifetime.
//
// The PIN / master passwords are wrapped in password-type inputs; those are
// stored only while the tab is alive for the same reason the UI already keeps
// them in memory.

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
  for (const field of fields ?? Object.keys(initial)) {
    if (field in draft && typeof draft[field] === typeof initial[field]) {
      merged[field] = draft[field]
    }
  }
  return merged
}

// Picks only the given fields out of a reactive form object.
export function pick(form, fields) {
  const value = {}
  for (const field of fields) value[field] = form[field] ?? ''
  return value
}
