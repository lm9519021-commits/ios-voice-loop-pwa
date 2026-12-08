/**
 * sw.js
 * 离线优先 Service Worker：预缓存全部本地静态资源，添加到 iPhone 主屏幕后断网亦可秒开
 */
const CACHE_NAME = 'ios-voice-loop-pwa-v3';

const PRECACHE_ASSETS = [
  './',
  './index.html',
  './style.css',
  './db.js',
  './audio-engine.js',
  './app.js',
  './manifest.json',
  './icons/icon.svg',
  './icons/apple-touch-icon.png',
  './icons/icon-192.png',
  './icons/icon-512.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(PRECACHE_ASSETS))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key !== CACHE_NAME)
            .map((oldKey) => caches.delete(oldKey))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;

  // 仅拦截同源 HTTP(S) GET 请求，放行 blob: / data: 等内存音频流
  if (req.method !== 'GET') return;
  if (!req.url.startsWith(self.location.origin)) return;

  event.respondWith(
    caches.match(req, { ignoreSearch: true }).then((cachedResp) => {
      if (cachedResp) {
        return cachedResp;
      }

      return fetch(req)
        .then((networkResp) => {
          if (networkResp && networkResp.status === 200 && networkResp.type === 'basic') {
            const respClone = networkResp.clone();
            caches.open(CACHE_NAME).then((cache) => {
              cache.put(req, respClone);
            });
          }
          return networkResp;
        })
        .catch(() => {
          // 离线导航兜底返回主页面
          if (req.mode === 'navigate') {
            return caches.match('./index.html');
          }
          return new Response('Offline', { status: 503, statusText: 'Offline' });
        });
    })
  );
});
