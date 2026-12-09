// 오프라인 캐시 (NFR-02). 캐시를 먼저 보여주고 백그라운드에서 갱신한다.
const CACHE = 'sis-v0.8.0';
const CORE = ['./', 'index.html', 'app.js', 'engine.js', 'classify.js', 'style.css', 'manifest.webmanifest', 'icons/icon-192.png', 'icons/icon-512.png', '../schema/index.json'];

self.addEventListener('install', (e) => {
  e.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    await cache.addAll(CORE);
    const idx = await (await fetch('../schema/index.json')).json();
    const extra = [`../schema/${idx.case_model}`, ...(idx.flow ? [`../schema/${idx.flow}`] : []),
      ...idx.documents.map((d) => `../schema/documents/${d}.json`),
      ...idx.offenses.map((d) => `../schema/offenses/${d}.json`),
      ...idx.rules.map((d) => `../schema/rules/${d}.json`),
      ...idx.scenarios.map((d) => `../scenarios/${d}.json`)];
    await cache.addAll(extra);
    self.skipWaiting();
  })());
});

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k !== CACHE) await caches.delete(k);
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== location.origin || url.pathname.startsWith('/api/')) return; // API 는 캐시하지 않음
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const hit = await cache.match(req, { ignoreSearch: true });
    const net = fetch(req).then((res) => { if (res.ok) cache.put(req, res.clone()); return res; }).catch(() => null);
    if (hit) { e.waitUntil(net); return hit; }
    const res = await net;
    if (res) return res;
    if (req.mode === 'navigate') return (await cache.match('index.html')) || Response.error();
    return Response.error();
  })());
});
