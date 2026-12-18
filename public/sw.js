/**
 * 轻咕听书 Web 离线应用壳 Service Worker（M5）
 *
 * 严格安全与隐私约束：
 * - 仅在纯 Web 浏览器注册，Android Capacitor 原生端绝不注册；
 * - 仅缓存同源静态应用壳（HTML / JS / CSS / SVG / Web Manifest）；
 * - 严禁缓存任何 API 请求（/api/、非 GET、第三方域名）、密钥、音频数据或小说正文。
 */
const SHELL_CACHE = '__QINGGU_SHELL_CACHE__';
const SHELL_PRECACHE = __QINGGU_SHELL_PRECACHE__;

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      .then((cache) => cache.addAll(SHELL_PRECACHE))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key.startsWith('qinggu-app-shell-') && key !== SHELL_CACHE)
            .map((key) => caches.delete(key)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

function isCacheableShellRequest(request) {
  if (request.method !== 'GET') return false;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return false;
  if (url.pathname.startsWith('/api/')) return false;
  // 严禁把音频、书稿文本或 JSON 业务数据放入应用壳公共缓存
  if (/\.(?:mp3|wav|m4a|ogg|aac|webm|txt|json)$/i.test(url.pathname)) return false;
  if (request.mode === 'navigate') return true;
  return /\.(?:html|js|mjs|css|svg|png|webmanifest|woff2?)$/i.test(url.pathname);
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (!isCacheableShellRequest(request)) return;

  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (response.ok) {
            const copy = response.clone();
            void caches.open(SHELL_CACHE).then((cache) => cache.put('./index.html', copy));
          }
          return response;
        })
        .catch(() =>
          caches.open(SHELL_CACHE).then((cache) =>
            cache
              .match(request, { ignoreSearch: true })
              .then((hit) => hit || cache.match('./index.html', { ignoreSearch: true })),
          ),
        ),
    );
    return;
  }

  event.respondWith(
    caches.open(SHELL_CACHE).then((cache) =>
      cache.match(request).then((cached) => {
        if (cached) return cached;
        return fetch(request).then((response) => {
          if (response.ok) {
            const copy = response.clone();
            void cache.put(request, copy);
          }
          return response;
        });
      }),
    ),
  );
});
