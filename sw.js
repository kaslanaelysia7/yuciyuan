/* 鱼次元 Service Worker
   作用有两个：
   1) 让浏览器认为这是个可安装的 PWA（Chrome 要求有 SW + fetch 处理）
   2) 断网时至少还能打开外壳，不至于白屏
   策略：接口一律不缓存（聊天要实时），页面与静态资源走「先网络、失败再读缓存」。 */

const CACHE = 'yueliao-v1';
const SHELL = [
  './',
  './app.js',
  './icon-192.png',
  './icon-512.png',
  './manifest.webmanifest',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((cache) => cache.addAll(SHELL).catch(() => undefined))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  // 接口、事件流不碰，保证消息永远是最新的
  if (url.pathname.startsWith('/api/')) return;

  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res && res.ok && res.type === 'basic') {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(req, copy)).catch(() => undefined);
        }
        return res;
      })
      .catch(async () => {
        const hit = await caches.match(req);
        if (hit) return hit;
        if (req.mode === 'navigate') {
          const shell = await caches.match('./');
          if (shell) return shell;
        }
        return new Response('离线了，等网络回来再看', {
          status: 503,
          headers: { 'content-type': 'text/plain; charset=utf-8' },
        });
      })
  );
});
