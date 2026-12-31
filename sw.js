/* QCast offline support: keeps the app itself on the phone so it opens fast,
   even with a poor signal. Forecast data always comes fresh from the network. */
const V = 'qcast-v2';
const SHELL = ['./', 'index.html', 'suncalc.js', 'moon-lroc-1k.jpg', 'manifest.webmanifest', 'help.html',
  'icons/icon-192.png', 'icons/icon-512.png', 'icons/apple-touch-icon.png', 'icons/favicon-32.png',
  'https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.js',
  'https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.css'];
const STATIC = /^https:\/\/(cdnjs\.cloudflare\.com|fonts\.googleapis\.com|fonts\.gstatic\.com)\//;

self.addEventListener('install', e => {
  e.waitUntil(caches.open(V).then(c => Promise.allSettled(SHELL.map(u => c.add(u)))).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== V).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});

self.addEventListener('fetch', e => {
  const r = e.request;
  if (r.method !== 'GET') return;
  const u = new URL(r.url);
  const same = u.origin === self.location.origin && u.pathname.startsWith(new URL('./', self.location).pathname);

  // The page itself: newest from the network, the saved copy if offline or slow.
  if (r.mode === 'navigate' && same) {
    e.respondWith((async () => {
      const c = await caches.open(V);
      try {
        const net = await Promise.race([fetch(r), new Promise((_, no) => setTimeout(() => no(new Error('slow')), 5000))]);
        if (net.ok) c.put('index.html', net.clone());
        return net;
      } catch {
        return (await c.match('index.html')) || (await c.match('./')) || Response.error();
      }
    })());
    return;
  }

  // App files, map library and fonts: saved copy straight away, refreshed in the background.
  if ((same && !u.search) || STATIC.test(r.url)) {
    e.respondWith((async () => {
      const c = await caches.open(V);
      const hit = await c.match(r);
      const net = fetch(r).then(res => { if (res.ok || res.type === 'opaque') c.put(r, res.clone()); return res; }).catch(() => null);
      return hit || (await net) || Response.error();
    })());
  }
  // Everything else (forecasts, radar, maps) goes straight to the network.
});
