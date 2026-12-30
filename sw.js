// Network first, so a new deployment shows up on the next load. The cache only serves offline starts.
const CACHE = 'live-connect';
const SHELL = [
    './', 'manifest.webmanifest', 'assets/css/app.css',
    'assets/fonts/bricolage-grotesque.woff2', 'assets/fonts/instrument-sans.woff2',
    'assets/images/icons.svg', 'assets/images/logo/logo.svg', 'assets/images/app/icon-192.png',
    'assets/vendor/peerjs.min.js', 'assets/vendor/qrcode.min.js',
    ...['main', 'call', 'chat', 'config', 'files', 'media', 'session', 'share', 'sound', 'util'].map(name => `assets/js/${name}.js`)
];

self.addEventListener('install', event => {
    event.waitUntil(caches.open(CACHE)
        .then(cache => cache.addAll(SHELL.map(url => new Request(url, { cache: 'no-cache' }))))
        .then(() => self.skipWaiting()));
});

self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));

self.addEventListener('fetch', event => {
    const { request } = event;
    const sameOrigin = new URL(request.url).origin === self.location.origin;
    if (request.method !== 'GET' || !sameOrigin || request.headers.has('range')) return;
    event.respondWith((async () => {
        const cache = await caches.open(CACHE);
        try {
            // "no-cache" revalidates, so old and new files are never mixed after a deployment.
            const response = await fetch(request.url, { cache: 'no-cache' });
            if (response.ok) event.waitUntil(cache.put(request.url, response.clone()));
            return response;
        } catch (err) {
            const saved = await cache.match(request.mode === 'navigate' ? './' : request.url);
            if (saved) return saved;
            throw err;
        }
    })());
});

self.addEventListener('notificationclick', event => {
    event.notification.close();
    event.waitUntil(self.clients.matchAll({ type: 'window' }).then(windows => {
        const target = windows.find(w => w.url === event.notification.data?.url) ?? windows[0];
        return target ? target.focus() : self.clients.openWindow('./');
    }));
});
