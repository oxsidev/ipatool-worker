// Minimal service worker for PWA install + static asset caching.
// Caches:
//   - the SPA shell (HTML + JS + CSS) for offline UI
//   - the WASM bundle (long-immutable)
// Does NOT cache /apple/proxy, /wisp, /r2, /m, /d, /i — these need fresh
// network access (Apple TLS sessions, R2 streaming, OTA installd).

// Bump CACHE when the shell's shape changes: activate() deletes every cache it
// does not recognise, so a stale build's hashed chunks do not linger. Assets are
// content-hashed, so old chunks are also harmless to keep — but the HTML entry
// is not, and that is what the navigation handler below refreshes.
const CACHE = 'ipatool-v3'
const SHELL = ['/']

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE).then((cache) => cache.addAll(SHELL))
  )
  self.skipWaiting()
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))
    )
  )
  self.clients.claim()
})

const NETWORK_ONLY_PREFIXES = ['/auth/', '/api/', '/wisp', '/apple/', '/r2/', '/m/', '/d/', '/i/', '/healthz']

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url)
  if (url.origin !== location.origin) return
  if (NETWORK_ONLY_PREFIXES.some((p) => url.pathname.startsWith(p))) return
  if (event.request.method !== 'GET') return

  if (event.request.mode === 'navigate') {
    event.respondWith(fetch(event.request).then(async response => {
      if (response.ok && response.type === 'basic') {
        try {
          const cache = await caches.open(CACHE)
          // Always store the shell under '/': the offline fallback below reads
          // '/', so caching a deep link's HTML under its own URL would leave the
          // fallback serving whatever was cached first, forever.
          await cache.put('/', response.clone())
        } catch { /* The online page is still usable. */ }
      }
      return response
    }).catch(async () => (await caches.match('/')) || Response.error()))
    return
  }

  event.respondWith(
    caches.match(event.request).then((cached) => {
      if (cached) {
        // Stale-while-revalidate for shell/JS/CSS/WASM.
        event.waitUntil(
          fetch(event.request)
            .then((resp) => {
              if (resp.ok) caches.open(CACHE).then((c) => c.put(event.request, resp.clone()))
            })
            .catch(() => {})
        )
        return cached
      }
      return fetch(event.request).then((resp) => {
        // Only same-origin basics are cacheable: an opaque or redirected reply
        // stored under a hashed asset URL would shadow the real file later.
        if (resp.ok && resp.type === 'basic') {
          const copy = resp.clone()
          caches.open(CACHE).then((c) => c.put(event.request, copy))
        }
        return resp
      })
    })
  )
})
