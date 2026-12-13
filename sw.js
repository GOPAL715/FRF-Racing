/* FRF Race service worker: network-first app shell with cache fallback, so
   the game boots offline (offline practice vs bots; API is never cached).
   Bump CACHE_VERSION whenever the shell (index/game/style) changes. */
const CACHE_VERSION = 'frf-shell-v2';
const THREE_CDN = 'https://cdn.jsdelivr.net/npm/three@0.160.0/build/three.module.js';
const SHELL = ['./', './index.html', './game.js', './client/trackdefs.js', './style.css', './manifest.webmanifest', './icon.svg', THREE_CDN];

self.addEventListener('install', ev => {
  ev.waitUntil(
    caches.open(CACHE_VERSION)
      .then(c => c.addAll(SHELL))
      .then(() => self.skipWaiting())
      .catch(() => { /* offline install is best-effort */ })
  );
});

self.addEventListener('activate', ev => {
  ev.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE_VERSION).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', ev => {
  const url = new URL(ev.request.url);
  const isThree = url.href === THREE_CDN;
  if (ev.request.method !== 'GET') return;
  if (!isThree && (url.origin !== self.location.origin || url.pathname.startsWith('/api/'))) return;
  ev.respondWith(
    fetch(ev.request)
      .then(res => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE_VERSION).then(c => c.put(ev.request, copy)).catch(() => {});
        }
        return res;
      })
      .catch(() => caches.match(ev.request, { ignoreSearch: true }))
  );
});
