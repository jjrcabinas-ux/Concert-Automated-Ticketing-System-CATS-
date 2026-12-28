// Lets the gate page open again without internet. It handles the gate page only.
const CACHE = 'cats-gate';
const PARTS = ['/style.css', '/app.js', '/gate.js', '/vendor/jsQR.js', '/icon.svg'];

self.addEventListener('install', (e) => { self.skipWaiting(); e.waitUntil(caches.open(CACHE).then((c) => c.addAll([...PARTS, '/admin/checkin']))); });
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', (e) => {
  const u = new URL(e.request.url), page = u.pathname === '/admin/checkin';
  if (e.request.method !== 'GET' || u.origin !== location.origin || !(page || PARTS.includes(u.pathname))) return;
  // Always the newest version when there is a connection; the saved copy only when there isn't.
  e.respondWith((async () => {
    const c = await caches.open(CACHE), key = u.pathname;
    try {
      const res = await fetch(e.request, { signal: AbortSignal.timeout(page ? 5000 : 8000) });
      if (res.ok && !res.redirected) c.put(key, res.clone());
      return res;
    } catch { return (await c.match(key)) || Response.error(); }
  })());
});
