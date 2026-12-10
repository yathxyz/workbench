// Shell-only service worker: caches the app shell so the PWA opens offline; API calls, boards and pages are never cached.
// Only a plain same-origin 200 is cached: after a sign-in expiry a subresource fetch follows the redirect to the IdP's
// login page, and caching that as /app.js would break the PWA until the cache name changes.
const worker = self as unknown as ServiceWorkerGlobalScope;
const scope = new URL(worker.registration.scope);
const cachePrefix = 'workbench-shell:' + encodeURIComponent(scope.pathname) + ':';
const CACHE = cachePrefix + 'v11';
const atMount = (path: string) => scope.href + path.slice(1);
// The shipped local runtime works on read-only deployments. Hosts with edwind may also serve
// their own runtime and console; cache that separately so its version can match its daemon.
const LOCAL_EDWIN = '/vendor/edwin/', HOST_EDWIN = '/edwin/';
const SHELL = ['/', '/index.html', '/style.css', '/app.js', '/bridge.js', '/vendor/vendor.js', '/vendor/xterm.css', '/fonts/fonts.css', '/manifest.webmanifest', '/icon.svg'];
// pdf.js (1.7 MB) is cached the first time a pdf card loads it, not at install: most boards hold no PDF. So is each
// CMap a PDF asks for.
const PDFJS = ['/vendor/pdfjs/pdf.min.mjs', '/vendor/pdfjs/pdf.worker.min.mjs'];
const shell = (p: string) => SHELL.includes(p) || p.startsWith(LOCAL_EDWIN) || p.startsWith(HOST_EDWIN) || PDFJS.includes(p) || /^\/vendor\/pdfjs\/cmaps\/[\w.-]+\.bcmap$/.test(p);
const cacheable = (r: Response) => r.ok && !r.redirected && r.type === 'basic';
async function put(c: Cache, path: string) {
  const url = atMount(path), r = await fetch(url, { cache: 'no-cache' });
  if (!cacheable(r)) throw new Error('not cacheable: ' + path);
  await c.put(url, r);
}
async function cacheEdwin(c: Cache, root: string, host: boolean) {
  const manifest = root + 'manifest.json';
  await put(c, manifest);
  const assetBase = atMount(root);
  const { files, scm } = await (await c.match(atMount(manifest)))!.json() as { files: string[]; scm: string[] };
  const pending = [...files, ...scm].map(file => {
    const url = new URL(file, assetBase);
    if (!url.href.startsWith(assetBase)) throw new Error('invalid Edwin asset: ' + file);
    return put(c, '/' + url.pathname.slice(scope.pathname.length));
  });
  if (host) await Promise.allSettled([...pending, put(c, root), put(c, root + 'index.html')]);
  else await Promise.all(pending);
}
// The font files are the ones fonts.css names (the build generates both), cached with the shell so that a launch after
// one visit renders in them offline, and fetched again whenever the cache name changes.
const fontFiles = (css: string) => [...css.matchAll(/url\("([\w.-]+\.woff2)"\)/g)].map(m => '/fonts/' + m[1]);
worker.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE)
    .then(c => Promise.all([
      Promise.all(SHELL.map(p => put(c, p)))
        .then(() => c.match(atMount('/fonts/fonts.css'))).then(r => r!.text())
        .then(css => Promise.all(fontFiles(css).map(p => put(c, p)))),
      cacheEdwin(c, LOCAL_EDWIN, false),
      cacheEdwin(c, HOST_EDWIN, true).catch(e => console.warn('sw: host Edwin runtime not cached', e)),
    ]))
    .then(() => worker.skipWaiting()));
});
worker.addEventListener('activate', e => {
  // Cache Storage is origin-wide, even when two apps have different worker scopes.
  const ours = (key: string) => key.startsWith(cachePrefix) || (scope.pathname === '/' && /^workbench-shell-v\d+$/.test(key));
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE && ours(k)).map(k => caches.delete(k)))).then(() => worker.clients.claim()));
});
worker.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== scope.origin || !url.pathname.startsWith(scope.pathname)) return;
  const path = '/' + url.pathname.slice(scope.pathname.length);
  const cached = () => caches.match(atMount(path), { cacheName: CACHE });
  // Only serve the shell or its generated fonts. API, sockets, user files and other apps go directly to the network.
  if (/^\/fonts\/[\w.-]+\.woff2$/.test(path)) {
    e.respondWith(cached().then(hit => hit ?? fetch(e.request)));
  } else if (shell(path)) {
    e.respondWith(fetch(e.request).then(r => {
      if (!url.search && cacheable(r)) {
        const copy = r.clone();
        e.waitUntil(caches.open(CACHE).then(c => c.put(atMount(path), copy)));
      }
      return r;
    }).catch(async error => {
      const hit = await cached(); if (hit) return hit; throw error;
    }));
  }
});
// F-A12: a notification names its card's sid. A click focuses an open Workbench page, which shows the card full
// screen, or opens the entry document in this worker's mount.
worker.addEventListener('notificationclick', e => {
  const sid = String(e.notification.data?.sid || e.notification.tag || ''); e.notification.close();
  e.waitUntil(worker.clients.matchAll({ type: 'window' }).then(cs => {
    const c = cs.find(client => {
      const u = new URL(client.url); return u.origin === scope.origin && (u.pathname === scope.pathname || u.pathname === scope.pathname + 'index.html');
    });
    if (c) { c.postMessage({ t: 'focus', sid }); return c.focus().then(() => undefined); }
    return worker.clients.openWindow(atMount('/?focus=' + encodeURIComponent(sid))).then(() => undefined);
  }));
});
