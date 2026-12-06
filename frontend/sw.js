const CACHE_NAME = 'transitpulse-v40';

const ASSETS_TO_CACHE = [
  '/',
  '/index.html',
  '/routes.html',
  '/routes.js',
  '/stops.html',
  '/stops.js',
  '/profile.html',
  '/profile.js',
  '/starred.html',
  '/favorites.js',
  '/style.css',
  '/favicon.svg',
  '/ui.js',
  '/storage.js',
  '/api.js',
  '/nav.js',
  '/badge-art.js',
  '/register.html',
  '/register.js',
  '/starred-ui.js',
  '/manifest.webmanifest',
  '/poster.html',
  '/icons/poster-qr.svg',
  '/icons/icon.svg',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/apple-touch-icon.png',
  '/fonts/barlow-condensed-latin-600-normal.woff2',
  '/fonts/barlow-condensed-latin-700-normal.woff2',
  '/fonts/barlow-condensed-latin-800-normal.woff2',
  '/fonts/public-sans-latin-400-normal.woff2',
  '/fonts/public-sans-latin-600-normal.woff2',
  '/fonts/public-sans-latin-700-normal.woff2'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => {
      return Promise.allSettled(
        ASSETS_TO_CACHE.map((url) =>
          cache.add(url).catch((err) => {
            console.warn('Failed to cache:', url, err);
          })
        )
      );
    })
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => {
      return Promise.all(
        keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key))
      );
    })
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);

  if (url.origin !== self.location.origin) return;

  if (url.pathname === '/ping' ||
      url.pathname === '/routes' ||
      url.pathname.startsWith('/routes/') ||
      url.pathname.startsWith('/eta') ||
      url.pathname.startsWith('/operators') ||
      url.pathname.startsWith('/sighting') ||
      url.pathname.startsWith('/favorites') ||
      url.pathname === '/profile' ||
      url.pathname === '/feedback' ||
      url.pathname.startsWith('/analytics') ||
      url.pathname === '/register' ||
      url.pathname.startsWith('/admin') ||
      url.pathname === '/sw.js') {
    return;
  }

  if (url.pathname.startsWith('/fonts/') || url.pathname.startsWith('/icons/')) {
    event.respondWith(
      caches.match(event.request).then((cachedResponse) => {
        return cachedResponse || fetch(event.request);
      })
    );
    return;
  }

  event.respondWith(
    fetch(event.request)
      .then((networkResponse) => {
        if (networkResponse && networkResponse.ok) {
          const clone = networkResponse.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone));
        }
        return networkResponse;
      })
      .catch(() => caches.match(event.request))
  );
});
