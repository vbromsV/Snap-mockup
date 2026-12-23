// Offline-cache. Appen startar alltid direkt från telefonen, även på dåligt nät.
// En ny version laddas ner i bakgrunden och börjar gälla när användaren trycker "Uppdatera".
importScripts('version.js');

const CACHE = 'snapmockup-v' + self.APP_VERSION;
const SHARED = 'snapmockup-shared'; // bild som delats till appen, får inte rensas vid uppdatering
const FILES = ['./', 'index.html', 'style.css', 'app.js', 'version.js', 'manifest.webmanifest',
  'icons/icon-192.png', 'icons/icon-512.png', 'icons/apple-touch-icon.png',
  'fonts/anton.woff2', 'fonts/bebasneue.woff2', 'fonts/pacifico.woff2', 'fonts/permanentmarker.woff2',
  'fonts/caveat.woff2', 'fonts/playfairdisplay.woff2', 'fonts/courierprime.woff2'];

self.addEventListener('install', (e) => {
  // cache: 'reload' hämtar filerna på riktigt, så att gamla och nya filer aldrig blandas
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES.map((f) => new Request(f, { cache: 'reload' })))));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k !== CACHE && k !== SHARED).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('message', (e) => {
  if (e.data === 'version' && e.ports[0]) e.ports[0].postMessage(self.APP_VERSION);
  if (e.data === 'activate') self.skipWaiting();
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  // Bild som delats till appen (t.ex. från Google Foto via "Dela")
  if (e.request.method === 'POST' && url.pathname.endsWith('/share-target')) {
    e.respondWith((async () => {
      try {
        const form = await e.request.formData();
        const file = form.get('image');
        if (file && file.size) {
          const c = await caches.open(SHARED);
          await c.put('shared-image', new Response(file, { headers: { 'content-type': file.type || 'image/jpeg' } }));
        }
      } catch (err) { /* ignorera */ }
      return Response.redirect(new URL('./?shared=1', self.registration.scope).href, 303);
    })());
    return;
  }
  if (e.request.method !== 'GET' || url.origin !== self.location.origin) return;
  e.respondWith(
    caches.open(CACHE)
      .then((c) => c.match(e.request, { ignoreSearch: true }))
      .then((hit) => hit || fetch(e.request))
  );
});
