/* 刷题题库 · Service Worker
 * 策略：网络优先，断网回落缓存。这样我更新 index.html 后你手机上会自动拿到新版，
 * 而没网时（比如考场路上）依然能打开刷题。
 */
const VERSION = 'shuati-v8';

const CORE = [
  './',
  './index.html',
  './manifest.json',
  './icon-192.png',
  './icon-512.png',
  './icon-maskable-512.png',
  './apple-touch-icon.png',
  './sync.js',
  './mobile-fix.js',
  './extras.js'
];

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(VERSION)
      .then(cache => cache.addAll(CORE))
      .then(() => self.skipWaiting())
      .catch(() => self.skipWaiting())
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(
        keys.filter(k => k !== VERSION).map(k => caches.delete(k))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', event => {
  const req = event.request;

  // 只处理 GET；POST 等直接放行
  if (req.method !== 'GET') return;

  // 只接管本站资源。外部接口（例如你配置的 AI 识别 API）不拦截
  let sameOrigin = false;
  try {
    sameOrigin = new URL(req.url).origin === self.location.origin;
  } catch (e) {
    return;
  }
  if (!sameOrigin) return;

  // 同步接口绝不走缓存（离线时也必须拿到真实结果或直接失败）
  if (new URL(req.url).pathname.indexOf('/api/') === 0) return;

  event.respondWith(
    fetch(req)
      .then(res => {
        if (res && res.status === 200 && res.type === 'basic') {
          const copy = res.clone();
          caches.open(VERSION).then(cache => cache.put(req, copy)).catch(() => {});
        }
        return res;
      })
      .catch(() =>
        caches.match(req).then(hit => hit || caches.match('./index.html'))
      )
  );
});
