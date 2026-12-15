// Service worker v0.8: guarda la app y las fotos para que abra sin internet.
const V = 'mq-v0.12.0';
const SHELL = ['/', '/index.html', '/app.js', '/qr.js', '/styles.css', '/manifest.webmanifest', '/icon-192.png', '/icon-512.png'];
self.addEventListener('install', (e) => { e.waitUntil(caches.open(V).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting())); });
self.addEventListener('activate', (e) => { e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== V && k.startsWith('mq-')).map((k) => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', (e) => {
  const r = e.request; if (r.method !== 'GET') return;
  const u = new URL(r.url); if (u.origin !== location.origin) return;
  if (u.pathname.startsWith('/api/foto/')) {
    e.respondWith(caches.open(V).then(async (c) => { const hit = await c.match(r); if (hit) return hit; const res = await fetch(r); if (res.ok) c.put(r, res.clone()); return res; }));
    return;
  }
  if (u.pathname.startsWith('/api/')) return; // datos: los maneja la app (IndexedDB)
  // Archivos de la app: copia guardada al instante (sirve con senal mala) y se actualiza en segundo plano.
  e.respondWith(caches.match(r).then((hit) => {
    const red = fetch(r).then((res) => { if (res.ok) { const cp = res.clone(); caches.open(V).then((c) => c.put(r, cp)); } return res; });
    if (hit) { red.catch(() => {}); return hit; }
    return red.catch(() => caches.match('/index.html'));
  }));
});
