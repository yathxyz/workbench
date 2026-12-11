import { check, section, state } from '../shared.mts';
import { ORIGIN, api } from '../daemon.mts';
import type { BrowserContext } from 'playwright-core';

const { browser } = state;

// DELTA-1 §A.4: index.html preloads a font file, and the service worker caches every font file fonts.css names at
// install, so a launch after one visit renders in them offline. Its own context: the daemon context blocks workers.
await section('§A.4', async () => {
  const mount = new URL(ORIGIN + '/');
  const css = await (await api('/fonts/fonts.css')).text(), want = [...css.matchAll(/url\("([^"]+)"\)/g)].map(m => mount.pathname + 'fonts/' + m[1]);
  const html = await (await api('/')).text(), pre = [...html.matchAll(/<link [^>]*rel="preload"[^>]*>/g)].map(l => l[0].match(/href="([^"]+)"/)?.[1]).filter(Boolean).map(h => new URL(h!, ORIGIN + '/').pathname);
  check('§A.4: index.html preloads a font file fonts.css names', pre.length > 0 && pre.every(h => want.includes(h)), JSON.stringify({ pre, want }));
  const sctx = await browser.newContext({ serviceWorkers: 'allow' });
  try {
    const p = await sctx.newPage(); await p.goto(ORIGIN + '/icon.svg');
    const siblingPath = mount.pathname === '/' ? '/checks/sibling/' : `${mount.pathname.slice(0, -1)}-sibling/`;
    const siblingName = `workbench-shell:${encodeURIComponent(siblingPath)}:v1`;
    const siblingUrl = new URL(siblingPath + 'index.html', mount).href;
    const have = await p.evaluate(async ({ siblingName, siblingUrl, entry }) => {
      const sibling = await caches.open(siblingName);
      await sibling.put(siblingUrl, await fetch(entry));
      await navigator.serviceWorker.register('sw.js');
      await Promise.race([navigator.serviceWorker.ready, new Promise((_, no) => setTimeout(() => no(new Error('no active service worker after 15 s')), 15000))]);
      const out = []; for (const k of await caches.keys()) for (const q of await (await caches.open(k)).keys()) out.push(new URL(q.url).pathname);
      return out;
    }, { siblingName, siblingUrl, entry: mount.href });
    check('§A.4: the service worker caches every font file fonts.css names when it installs', want.length >= 4 && want.every(w => have.includes(w)), JSON.stringify({ want, have }));
    await p.waitForFunction(() => !!navigator.serviceWorker.controller);
    check('Worker activation preserves a sibling Workbench mount’s cached shell document', await p.evaluate(async ({ siblingName, siblingUrl, html }) =>
      (await (await caches.match(siblingUrl, { cacheName: siblingName }))?.text()) === html, { siblingName, siblingUrl, html }));
    const manifest = await (await api('/manifest.webmanifest')).json();
    check('The installed app launches and stays in the public mount',
      new URL(manifest.start_url, mount).href === mount.href && new URL(manifest.scope, mount).href === mount.href);
    for (const root of ['edwin/', 'vendor/edwin/']) {
      const man = await (await api('/' + root + 'manifest.json')).json() as { api: number; files: string[]; scm: string[] };
      const runtime = ['manifest.json', ...man.files, ...man.scm].map(f => mount.pathname + root + f);
      check(`§A.4: install caches the complete ${root} runtime`, man.api === 1 && runtime.length > 20 && runtime.every(w => have.includes(w)),
        JSON.stringify({ missing: runtime.filter(w => !have.includes(w)) }));
      const module = man.scm.find(f => /^modules\/notmuch\/[^/]+\/notmuch\.scm$/.test(f));
      const license = module && new URL('LICENSE', new URL(root + module, mount)).href;
      const cached = license && await p.evaluate(async url => {
        const r = await caches.match(url);
        return r?.headers.get('Content-Type')?.startsWith('text/plain') && (await r.text()).includes('GNU GENERAL PUBLIC LICENSE');
      }, license);
      check(`§A.4: the offline notmuch module in ${root} carries its own license`, !!cached);
    }
  } finally { await sctx.close(); }
});

await section('Shell install, refresh and offline fallback validate their representations', async () => {
  const entry = ORIGIN + '/', index = ORIGIN + '/index.html', app = ORIGIN + '/app.js';
  const target = ORIGIN + '/bridge.js';
  const login = '<!doctype html><title>Sign in</title><p>Please sign in</p>';
  const script = await (await api('/bridge.js')).text();
  let url = app, response: 'login' | 'empty' | 'redirect' = 'login', reads = 0, abortAfterFirst = false;
  // Change only what the worker sees on a real HTTP fetch (Response.type "basic").
  const proxy = (ctx: BrowserContext) => ctx.route(u => u.href === url, route => {
    if (!route.request().serviceWorker()) return route.continue();
    if (reads++ && abortAfterFirst) return route.abort('failed');
    if (response === 'empty') return route.fulfill({ status: 204, contentType: 'text/javascript' });
    if (response === 'redirect') return route.fulfill({ status: 302, headers: { Location: target } });
    return route.fulfill({ contentType: 'text/html; charset=utf-8', body: login });
  });
  for (const [label, path] of [['app.js', app], ['the mount entry', entry]]) {
    const ctx = await browser.newContext({ serviceWorkers: 'allow' });
    try {
      const p = await ctx.newPage(); await p.goto(ORIGIN + '/icon.svg');
      url = path; reads = 0; await proxy(ctx);
      const rejected = await p.evaluate(async () => {
        const registration = await navigator.serviceWorker.register('sw.js');
        const candidate = registration.installing ?? registration.waiting ?? registration.active;
        if (!candidate) return null;
        if (candidate.state !== 'activated' && candidate.state !== 'redundant') await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('worker install did not settle')), 15000);
          candidate.addEventListener('statechange', () => {
            if (candidate.state === 'activated' || candidate.state === 'redundant') { clearTimeout(timer); resolve(); }
          });
        });
        return candidate.state;
      });
      check(`An install served direct 200 HTML sign-in instead of ${label} does not activate`, reads === 1 && rejected === 'redundant', rejected);
    } finally { await ctx.close(); }
  }

  const warm = await browser.newContext({ serviceWorkers: 'allow' });
  try {
    const p = await warm.newPage(); await p.goto(ORIGIN + '/icon.svg');
    await p.evaluate(() => { void navigator.serviceWorker.register('sw.js'); });
    await p.waitForFunction(() => !!navigator.serviceWorker.controller);
    const expect = await p.evaluate(async urls => Promise.all(urls.map(async url => !!await caches.match(url))), [entry, index, app]);
    check('A normal install caches both entry URLs and the JavaScript shell', expect.every(Boolean), expect);
    abortAfterFirst = true;
    await proxy(warm);
    for (const [label, path, mode, status, body] of [
      ['200 HTML sign-in at app.js', app, 'login', 200, login],
      ['200 HTML sign-in at the mount entry', entry, 'login', 200, login],
      ['200 HTML sign-in at index.html', index, 'login', 200, login],
      ['204 at app.js', app, 'empty', 204, ''],
      ['redirect to a 200 JavaScript response at app.js', app, 'redirect', 200, script],
    ] as const) {
      url = path; response = mode; reads = 0;
      const outcome = await p.evaluate(async ({ path, body }) => {
        const before = await (await caches.match(path))?.text();
        const r = await fetch(path, { cache: 'no-store' });
        const expectedBody = await r.text() === body;
        const offline = await fetch(path, { cache: 'no-store' });
        return { status: r.status, expectedBody, kept: before !== undefined && before !== body && await offline.text() === before };
      }, { path, body });
      check(`The worker passes through ${label} but keeps the real offline shell`,
        reads === 2 && outcome.status === status && outcome.expectedBody && outcome.kept, outcome);
    }
    url = ''; // Restore the real network for the positive case.
    const online = await p.evaluate(async app => {
      let removed = false;
      for (const key of await caches.keys()) if (await (await caches.open(key)).delete(app)) removed = true;
      const r = await fetch(app, { cache: 'no-store' });
      return { removed, status: r.status };
    }, app);
    await p.waitForFunction(async app => !!await caches.match(app), app, { timeout: 5000 });
    check('A genuine online JavaScript response repopulates a missing shell cache entry', online.removed && online.status === 200, online);
  } finally { await warm.close(); }
});
