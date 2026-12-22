// Opens the trial with no signal. Everything it needs is put in the cache by the page.
const CACHE = 'wigwam-trial'
self.addEventListener('install', () => self.skipWaiting())
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()))
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url)
  if (e.request.method !== 'GET' || url.origin !== location.origin) return
  const page = e.request.mode === 'navigate'
  e.respondWith(
    (async () => {
      const cache = await caches.open(CACHE)
      const kept = await cache.match(page ? new URL('./', self.registration.scope).href : e.request, { ignoreSearch: page, ignoreVary: true })
      if (!page && kept) return kept
      try {
        const res = await fetch(e.request)
        if (res.ok) await cache.put(page ? new URL('./', self.registration.scope).href : e.request, res.clone())
        return res
      } catch (err) {
        if (kept) return kept
        throw err
      }
    })(),
  )
})
