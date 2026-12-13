/* Mythologer service worker: caches the static shell, never touches the backend. */
const CACHE = 'mythologer-static-v7-15'; // v7.15
const BASE = '/Mythologer/';
const SHELL = [BASE, BASE + 'index.html', BASE + 'manifest.json', BASE + 'favicon.png', BASE + 'icon-192.png', BASE + 'icon-512.png', BASE + 'articles.json', BASE + 'changelog.json'];
const BACKEND_HOST = 'mythologer-backend.onrender.com'; // change this too if the backend moves (see the note in index.html)

self.addEventListener('install', event => {
  // Cache each file on its own so one missing file cannot block installation.
  event.waitUntil(
    caches.open(CACHE)
      .then(cache => Promise.all(SHELL.map(url => cache.add(url).catch(() => {}))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k.startsWith('mythologer-static-') && k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  // The API (and anything else on the backend) always goes straight to the network: no caching at all.
  if (url.hostname === BACKEND_HOST) return;

  const sameOrigin = url.origin === self.location.origin;
  const isFont = url.hostname === 'fonts.googleapis.com' || url.hostname === 'fonts.gstatic.com';
  if (!sameOrigin && !isFont) return; // cover images etc. are left to the browser
  if (sameOrigin && !url.pathname.startsWith(BASE)) return;

  // Pages and data that change when you deploy: network first, cached copy when offline.
  const fresh = req.mode === 'navigate' || url.pathname.endsWith('/articles.json') || url.pathname.endsWith('/changelog.json') || url.pathname.endsWith('/index.html') || url.pathname.endsWith('/manifest.json');
  if (fresh) {
    event.respondWith(
      fetch(req).then(res => {
        if (res.ok) {
          // Only the app's own address is stored as the home shell; an article page (/a/<id>/) is stored as itself.
          const key = req.mode === 'navigate' && (url.pathname === BASE || url.pathname === BASE + 'index.html') ? BASE : req;
          const copy = res.clone(); caches.open(CACHE).then(c => c.put(key, copy));
        }
        return res;
      }).catch(() => caches.match(req).then(hit => hit || caches.match(BASE)))
    );
    return;
  }

  // Everything else static (icons, fonts, images in the repo): cached copy first, refreshed in the background.
  event.respondWith(
    caches.match(req).then(hit => {
      const network = fetch(req).then(res => {
        if (res.ok || res.type === 'opaque') { const copy = res.clone(); caches.open(CACHE).then(c => c.put(req, copy)); }
        return res;
      }).catch(() => hit);
      return hit || network;
    })
  );
});
