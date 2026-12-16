// Service worker v0.8: guarda la app y las fotos para que abra sin internet.
const V = 'mq-v0.16.1';
const SHELL = ['/', '/index.html', '/app.js', '/qr.js', '/styles.css', '/manifest.webmanifest', '/icon-192.png', '/icon-512.png'];
self.addEventListener('install', (e) => { e.waitUntil(caches.open(V).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting())); });
self.addEventListener('activate', (e) => { e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== V && k !== 'mq-fotos' && k.startsWith('mq-v')).map((k) => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', (e) => {
  const r = e.request; if (r.method !== 'GET') return;
  const u = new URL(r.url); if (u.origin !== location.origin) return;
  if (u.pathname.startsWith('/api/foto/')) {
    e.respondWith(caches.open('mq-fotos').then(async (c) => { const hit = await c.match(r); if (hit) return hit; const res = await fetch(r); if (res.ok) c.put(r, res.clone()); return res; }));
    return;
  }
  if (u.pathname.startsWith('/api/')) return; // datos: los maneja la app (IndexedDB)
  // Archivos de la app: con internet baja siempre la versión nueva (máx. 4 s); sin señal usa la copia guardada.
  e.respondWith((async () => {
    const c = await caches.open(V);
    try {
      const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 4000);
      const res = await fetch(r, { signal: ctl.signal, cache: 'no-cache' }); clearTimeout(t);
      if (res.ok) c.put(r, res.clone());
      return res;
    } catch {
      return (await c.match(r)) || (await c.match('/index.html')) || Response.error();
    }
  })());
});
