/* Service Worker：缓存应用壳，离线可用；核心脚本 network-first 保证更新及时生效 */
const CACHE = 'longshot-v27';
const ASSETS = [
  './',
  './index.html',
  './app.js',
  './core.js',
  './i18n.js',
  './manifest.json',
  './icon.svg',
  './icon-180.png',
  './icon-192.png',
  './icon-512.png',
  './intro/',
  './intro/index.html',
  './en/',
  './en/index.html',
  './en/manifest.json',
  './en/intro/',
  './en/intro/index.html',
  './brand/toputils-mark.png',
  './brand/logo.png',
  './favicon.ico',
  './brand/toputils-badge.png',
  './brand/bead.png',
  './brand/statviewer.png',
  './brand/pulse.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(ASSETS)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // 介绍页不拦截：放行给网络，避免 SW 干扰静态页的更新
  if (url.pathname.startsWith('/intro/') || url.pathname.startsWith('/en/intro/')) return;

  // 核心脚本/页面：先网络后缓存，保证新版本部署后能及时更新
  if (/\.(js|html)$/.test(url.pathname) || url.pathname === '/' || url.pathname === '/en/') {
    e.respondWith(
      fetch(req).then(res => {
        if (res && res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then(c => c.put(req, copy));
        }
        return res;
      }).catch(() => caches.match(req))
    );
    return;
  }

  // 其他静态资源：缓存优先
  e.respondWith(
    caches.match(req).then(cached => cached || fetch(req).then(res => {
      if (res && res.ok) {
        const copy = res.clone();
        caches.open(CACHE).then(c => c.put(req, copy));
      }
      return res;
    }))
  );
});
