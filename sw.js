/* Iron Route service worker: offline app shell.
   Bump VERSION on every release so phones pick up the new files. */
const VERSION = 'ir-v3-p5-1';
const SHELL = ['./', './index.html', './manifest.webmanifest',
  './icons/icon-192.png', './icons/icon-512.png', './icons/maskable-512.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(VERSION).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k !== VERSION).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  // The page itself: network first so updates land, cache when offline.
  if (req.mode === 'navigate') {
    e.respondWith(fetch(req.url, { cache: 'no-cache', credentials: 'same-origin' })
      .then(r => { const copy = r.clone(); caches.open(VERSION).then(c => c.put('./index.html', copy)); return r; })
      .catch(() => caches.match('./index.html')));
    return;
  }

  // Own files and Google Fonts: cache first, fill the cache on first use.
  if (url.origin === location.origin || /fonts\.(googleapis|gstatic)\.com$/.test(url.hostname)) {
    e.respondWith(caches.match(req).then(hit => hit || fetch(req).then(r => {
      if (r.ok || r.type === 'opaque') { const copy = r.clone(); caches.open(VERSION).then(c => c.put(req, copy)); }
      return r;
    })));
  }
});

/* Rest timer alert (Phase 4). The page arms this only while it's off screen
   and disarms it when it comes back. The wait is kept alive with waitUntil;
   browsers cap that at a few minutes, which covers normal rests. */
let restArm = null;
self.addEventListener('message', e => {
  const d = e.data || {};
  if (d.type === 'rest-disarm') {
    restArm = null;
    e.waitUntil(self.registration.getNotifications({ tag: 'ir-rest' }).then(ns => ns.forEach(n => n.close())));
    return;
  }
  if (d.type !== 'rest-arm' || !(d.end > 0)) return;
  const arm = restArm = { end: d.end };
  e.waitUntil(new Promise(done => setTimeout(async () => {
    try {
      if (restArm !== arm) return;          // disarmed or re-armed since
      restArm = null;
      const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      if (wins.some(w => w.visibilityState === 'visible')) return;   // on screen: the page dings
      await self.registration.showNotification('Rest is up', {
        body: 'Next set.', tag: 'ir-rest', renotify: true, vibrate: [250, 120, 250],
        icon: 'icons/icon-192.png', badge: 'icons/icon-192.png'
      });
    } catch (err) { /* permission off or unsupported: nothing to show */ }
    finally { done(); }
  }, Math.max(0, d.end - Date.now()))));
});

/* Tapping the notification brings the app back. */
self.addEventListener('notificationclick', e => {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(wins => {
    const w = wins[0];
    return w ? w.focus() : self.clients.openWindow('./');
  }));
});
