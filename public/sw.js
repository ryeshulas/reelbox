// Minimal service worker so Reelbox can be installed as an app.
// It deliberately caches nothing: media and settings always come fresh from the server.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', (e) => {
  if (e.request.mode === 'navigate') {
    e.respondWith(fetch(e.request).catch(() => new Response(
      '<!doctype html><meta name="viewport" content="width=device-width"><body style="background:#000;color:#aaa;font:16px system-ui;display:grid;place-items:center;height:100vh;margin:0">Reelbox can\'t reach the server right now.</body>',
      { headers: { 'Content-Type': 'text/html' } })));
  }
});
