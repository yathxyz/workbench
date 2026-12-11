// Shell-only service worker: caches the app shell so the PWA opens offline; API calls, boards and pages are never cached.
// Keep proxy sign-in responses online, but never let them replace the last usable offline shell.
const worker = self as unknown as ServiceWorkerGlobalScope;
const scope = new URL(worker.registration.scope);
const cachePrefix = 'workbench-shell:' + encodeURIComponent(scope.pathname) + ':';
const CACHE = cachePrefix + 'v13';
const atMount = (path: string) => scope.href + path.slice(1);
// The shipped local runtime works on read-only deployments. Hosts with edwind may also serve
// their own runtime and console; cache that separately so its version can match its daemon.
const LOCAL_EDWIN = '/vendor/edwin/', HOST_EDWIN = '/edwin/';
const SHELL: Readonly<Record<string, string>> = {
  '/': 'text/html', '/index.html': 'text/html', '/style.css': 'text/css',
  '/app.js': 'text/javascript', '/bridge.js': 'text/javascript', '/vendor/vendor.js': 'text/javascript',
  '/vendor/xterm.css': 'text/css', '/fonts/fonts.css': 'text/css', '/manifest.webmanifest': 'application/manifest+json',
  '/icon.svg': 'image/svg+xml',
};
// pdf.js (1.7 MB) is cached the first time a pdf card loads it, not at install: most boards hold no PDF. So is each
// CMap a PDF asks for.
const PDFJS = ['/vendor/pdfjs/pdf.min.mjs', '/vendor/pdfjs/pdf.worker.min.mjs'];
const edwinTypes: Readonly<Record<string, string>> = {
  js: 'text/javascript', mjs: 'text/javascript', scm: 'text/plain', txt: 'text/plain',
  json: 'application/json', map: 'application/json', wasm: 'application/wasm', css: 'text/css', svg: 'image/svg+xml',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', woff: 'font/woff', woff2: 'font/woff2',
};
const FONT = /^\/fonts\/[\w.-]+\.woff2$/;
const workbenchMarker = '<meta name="workbench-shell" content="1">';
// The daemon-matched Edwin console already has a distinctive persistent-session key.
const edwinMarker = 'wb-edwin-console-pending';
const htmlMarkers: Readonly<Record<string, string>> = {
  '/': workbenchMarker, '/index.html': workbenchMarker, [HOST_EDWIN]: edwinMarker, [HOST_EDWIN + 'index.html']: edwinMarker,
};
function expectedType(path: string): string | undefined {
  if (SHELL[path]) return SHELL[path];
  if (FONT.test(path)) return 'font/woff2';
  if (PDFJS.includes(path)) return 'text/javascript';
  if (/^\/vendor\/pdfjs\/cmaps\/[\w.-]+\.bcmap$/.test(path)) return 'application/octet-stream';
  if (htmlMarkers[path]) return 'text/html';
  if ([LOCAL_EDWIN, HOST_EDWIN].some(root => path.startsWith(root + 'modules/') && path.endsWith('/LICENSE'))) return 'text/plain';
  if (path.startsWith(LOCAL_EDWIN) || path.startsWith(HOST_EDWIN))
    return edwinTypes[path.slice(path.lastIndexOf('.') + 1).toLowerCase()] ?? 'application/octet-stream';
}
async function markedHtml(r: Response, marker: string): Promise<boolean> {
  const reader = r.clone().body?.getReader();
  if (!reader) return false;
  const decoder = new TextDecoder();
  let tail = '', remaining = 32 * 1024;
  try {
    while (remaining > 0) {
      const { value, done } = await reader.read();
      if (done) return false;
      const chunk = value.subarray(0, remaining);
      remaining -= chunk.length;
      const text = tail + decoder.decode(chunk, { stream: true });
      if (text.includes(marker)) return true;
      tail = text.slice(1 - marker.length);
    }
    return false;
  } finally {
    // The original response still belongs to the page/cache. Don't wait for its tee branch.
    void reader.cancel().catch(() => {});
  }
}
function cacheable(r: Response, path: string, expected = expectedType(path)): boolean | Promise<boolean> {
  if (!expected || r.status !== 200 || r.redirected || r.type !== 'basic') return false;
  const actual = r.headers.get('Content-Type')?.split(';', 1)[0].trim().toLowerCase();
  if (actual !== expected && !(expected === 'text/javascript' && actual === 'application/javascript')) return false;
  const marker = htmlMarkers[path];
  return marker ? markedHtml(r, marker) : true;
}
async function put(c: Cache, path: string) {
  const url = atMount(path), r = await fetch(url, { cache: 'no-cache', redirect: 'error' });
  if (!await cacheable(r, path)) throw new Error('not cacheable: ' + path);
  await c.put(url, r);
}
async function cacheEdwin(c: Cache, root: string, host: boolean) {
  const manifest = root + 'manifest.json';
  await put(c, manifest);
  const assetBase = atMount(root);
  const { files, scm } = await (await c.match(atMount(manifest)))!.json() as { files: string[]; scm: string[] };
  const assets = new Set([...files, ...scm]);
  for (const file of scm) if (file.startsWith('modules/')) assets.add(file.slice(0, file.lastIndexOf('/') + 1) + 'LICENSE');
  const pending = Array.from(assets, file => {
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
      Promise.all(Object.keys(SHELL).map(p => put(c, p)))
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
  const expected = expectedType(path);
  if (!expected) return; // API, sockets, user files and other apps go straight to the network.
  const cached = async () => {
    const r = await caches.match(atMount(path), { cacheName: CACHE });
    if (r && await cacheable(r, path, expected)) return r;
  };
  if (FONT.test(path)) {
    e.respondWith(cached().then(hit => hit ?? fetch(e.request)));
  } else {
    e.respondWith(fetch(e.request).then(async r => {
      if (!url.search && await cacheable(r, path, expected)) {
        const copy = r.clone();
        e.waitUntil(caches.open(CACHE).then(c => c.put(atMount(path), copy)));
      }
      return r;
    }, async error => {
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
