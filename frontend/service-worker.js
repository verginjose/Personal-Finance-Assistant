/* global SHELL_VERSION, SHELL_FILES */
const prefix = 'varavu-shell-';
const cacheName = prefix + SHELL_VERSION;
const assetBase = '/static/' + SHELL_VERSION + '/';

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const reloadOptions = { cache: 'reload', credentials: 'omit', redirect: 'error' };
    const assetOptions = { cache: 'default', credentials: 'omit', redirect: 'error' };
    const shell = await fetch('/index.html', reloadOptions);
    const marker = '<meta name="varavu-build" content="' + SHELL_VERSION + '">';
    if (!shell.ok || !(await shell.clone().text()).includes(marker)) {
      throw new Error('The offline shell and worker builds do not match.');
    }
    const cache = await caches.open(cacheName);
    await cache.addAll(SHELL_FILES.map(path => new Request(path, path.startsWith(assetBase) ? assetOptions : reloadOptions)));
    await cache.put('/index.html', shell);
    // The default worker lifecycle keeps existing tabs on their installed build.

  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const name of await caches.keys()) {
      if (name.startsWith(prefix) && name !== cacheName) await caches.delete(name);
    }
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin) return;
  if (url.pathname === '/api' || url.pathname.startsWith('/api/')) return;
  if (url.pathname.startsWith(assetBase)) {
    event.respondWith((async () => {
      const cache = await caches.open(cacheName);
      return (await cache.match(url.pathname)) || fetch(request);
    })());
  } else if (request.mode === 'navigate') {
    event.respondWith((async () => {
      try {
        const response = await fetch(request);
        if (response.status < 500) return response;
      } catch { /* network unavailable */ }
      const cache = await caches.open(cacheName);
      return (await cache.match('/index.html')) || Response.error();
    })());
  }
});
