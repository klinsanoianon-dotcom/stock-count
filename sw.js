// Service Worker — caches the app shell so the app opens without Wi-Fi.
// Bump CACHE when any shell file changes, so devices pick up the new version.
const CACHE = 'stock-count-v1.2.0';
const SHELL = ['./', './index.html', './styles.css', './app.js', './config.js', './manifest.webmanifest', './icon.svg',
  './approve.html', './approve.css', './approve.js', './jsQR.js'];
const FONT_HOSTS = ['fonts.googleapis.com', 'fonts.gstatic.com'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return; // API calls are POST: never cached
  const url = new URL(req.url);

  if (FONT_HOSTS.includes(url.hostname)) {
    // Fonts: cache after first load; fall back to system fonts when offline
    e.respondWith(
      caches.open(CACHE).then((c) => c.match(req).then((hit) => hit || fetch(req).then((res) => {
        c.put(req, res.clone());
        return res;
      }).catch(() => new Response('', { status: 504 }))))
    );
    return;
  }
  if (url.origin !== self.location.origin) return;

  // App shell: cache first, then refresh in the background
  e.respondWith(
    caches.open(CACHE).then((c) => c.match(req, { ignoreSearch: true }).then((hit) => {
      const net = fetch(req).then((res) => {
        if (res.ok) c.put(req, res.clone());
        return res;
      }).catch(() => hit || c.match('./index.html'));
      return hit || net;
    }))
  );
});
