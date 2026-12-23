/* Keeps the app and recently seen map tiles available without a connection. */
const VERSION = 'dev', FILES = ['./', 'rtl-text.js', 'icon.svg', 'manifest.webmanifest', /* build files */];
const APP = `parkloop-app-${VERSION}`, TILES = 'parkloop-tiles-v1', MAX_TILES = 1500;

self.addEventListener('install', (e) => e.waitUntil(caches.open(APP).then((c) => c.addAll(FILES)).then(() => self.skipWaiting())));
self.addEventListener('activate', (e) => e.waitUntil(caches.keys()
  .then((keys) => Promise.all(keys.filter((k) => k !== APP && k !== TILES).map((k) => caches.delete(k)))).then(() => self.clients.claim())));

async function trim(cache) {
  const keys = await cache.keys();
  await Promise.all(keys.slice(0, Math.max(0, keys.length - MAX_TILES)).map((k) => cache.delete(k)));
}
async function cacheFirst(name, request, after) {
  const cache = await caches.open(name), hit = await cache.match(request, { ignoreVary: true });
  if (hit) return hit;
  const response = await fetch(request);
  if (response.ok) { await cache.put(request, response.clone()); after?.(cache); }
  return response;
}
async function networkFirst(name, request) {
  const cache = await caches.open(name);
  try {
    const response = await fetch(request);
    if (response.ok) await cache.put(request, response.clone());
    return response;
  } catch (error) {
    const hit = await cache.match(request, { ignoreSearch: true, ignoreVary: true });
    if (hit) return hit;
    throw error;
  }
}
self.addEventListener('fetch', (e) => {
  const { request } = e, url = new URL(request.url);
  if (request.method !== 'GET' || (url.origin === location.origin && url.pathname.includes('/api/'))) return;
  if (url.origin === location.origin) e.respondWith(url.pathname.includes('/assets/') ? cacheFirst(APP, request) : networkFirst(APP, request));
  else if (url.host === 'tiles.openfreemap.org') e.respondWith(url.pathname === '/planet' ? networkFirst(TILES, request)
    : cacheFirst(TILES, request, (cache) => { if (Math.random() < 0.02) void trim(cache); }));
});
