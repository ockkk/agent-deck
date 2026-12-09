// 화면 뼈대(페이지, 로고, 아이콘)를 저장해 두어 맥에 닿지 않을 때도 앱이 열리게 한다. /api 는 건드리지 않는다.
const CACHE = 'agent-deck-v1';
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== location.origin || u.pathname.startsWith('/api/')) return;
  e.respondWith(
    fetch(e.request).then((r) => {
      if (r.ok) { const copy = r.clone(); caches.open(CACHE).then((c) => c.put(u.pathname, copy)); }
      return r;
    }).catch(() => caches.match(u.pathname).then((r) => r || Response.error())),
  );
});
