/* 🎡 은진랜드 — Service Worker (PWA)
 * - 화면(document) 요청: 네트워크 우선, 실패 시 캐시된 셸로 폴백
 * - 아이콘·매니페스트: 캐시 우선 + 백그라운드 갱신
 * - /api/*: 절대 가로채거나 캐시하지 않음 (항상 실시간 서버 응답)
 */
const VERSION = 'v17';
const CACHE = 'eunjinland-' + VERSION;
const CORE = [
  '/',
  '/manifest.webmanifest',
  '/assets/eunjin-mascot.png',
  '/icons/icon-192.png?v=17',
  '/icons/icon-512.png?v=17',
  '/icons/icon-maskable-512.png?v=17',
  '/icons/apple-touch-icon.png?v=17',
  '/icons/favicon-32.png?v=17',
];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    await Promise.all(CORE.map(async (url) => {
      try {
        const res = await fetch(new Request(url, { cache: 'reload' }));
        if (res && res.ok) await cache.put(url, res);
      } catch (e) { /* 개별 실패는 무시하고 설치 진행 */ }
    }));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.map((k) => (k === CACHE ? null : caches.delete(k))));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/')) return; // 실시간 상태는 캐시하지 않습니다.

  if (req.mode === 'navigate') {
    event.respondWith((async () => {
      try {
        const fresh = await fetch(req);
        const cache = await caches.open(CACHE);
        cache.put('/', fresh.clone()).catch(() => {});
        return fresh;
      } catch (e) {
        const cache = await caches.open(CACHE);
        const cached = (await cache.match('/')) || (await cache.match('/index.html'));
        return cached || new Response('오프라인 상태입니다.', { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
      }
    })());
    return;
  }

  // 정적 자산: 캐시 우선 + 백그라운드 갱신
  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const cached = await cache.match(req);
    const network = fetch(req).then((res) => {
      if (res && res.ok) cache.put(req, res.clone()).catch(() => {});
      return res;
    }).catch(() => null);
    return cached || (await network) || new Response('', { status: 504 });
  })());
});
