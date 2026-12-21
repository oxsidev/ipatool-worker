const KEY = 'settings-apple-login-diagnostic'

export function readSettingsLoginDiagnostic() {
  try {
    return localStorage.getItem(KEY) || ''
  } catch {
    return ''
  }
}

// Callers supply diagnostics composed from fixed copy and classified metadata.
export function writeSettingsLoginDiagnostic(diagnostic) {
  try {
    if (diagnostic) localStorage.setItem(KEY, diagnostic)
    else localStorage.removeItem(KEY)
  } catch {
    // The Settings page still displays the in-memory diagnostic.
  }
}
