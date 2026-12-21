// Caches the app shell only. Tracker replies are cross-origin and never touched here.
const CACHE = 'miles-shell-v4';
const SHELL = ['./', 'index.html', 'style.css', 'app.js', 'manifest.webmanifest', 'icon-180.png', 'icon-512.png'];
self.addEventListener('install', e => e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting())));
self.addEventListener('activate', e => e.waitUntil(
  caches.keys().then(ks => Promise.all(ks.filter(k => k.startsWith('miles-shell-') && k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim())));
// Serve instantly from cache, update in the background for next time.
self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET' || new URL(e.request.url).origin !== location.origin) return;
  const fresh = caches.open(CACHE).then(c => fetch(e.request).then(r => { if (r.ok) return c.put(e.request, r.clone()).then(() => r); return r; }));
  e.waitUntil(fresh.catch(() => {}));
  e.respondWith(caches.open(CACHE).then(c => c.match(e.request)).then(hit => hit || fresh));
});
