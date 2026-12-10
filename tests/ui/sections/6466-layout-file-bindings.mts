import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { ORIGIN } from '../daemon.mts';
import { check, section, state, until } from '../shared.mts';

const alias = 'layout-twin', home = '/fixture-home', timeout = 5000;
const stale = `fs:@${alias}:~`, legacy = `fs:@${alias}~`, cold = '/unvisited-alias';

async function fileServer(label: string) {
  const origin = new URL(ORIGIN), token = `test-file-token-${label}`;
  const reads: { endpoint: string; path: string | null; token: string | string[] | undefined }[] = [];
  const server = createServer((req, res) => {
    res.setHeader('Access-Control-Allow-Origin', ORIGIN);
    res.setHeader('Access-Control-Allow-Headers', 'X-Token');
    if (req.method === 'OPTIONS') { res.writeHead(204).end(); return; }
    const u = new URL(req.url!, origin), path = u.searchParams.get('path');
    reads.push({ endpoint: u.pathname, path, token: req.headers['x-token'] });
    if (req.method !== 'GET' || req.headers['x-token'] !== token) { res.writeHead(403).end(); return; }
    const data = u.pathname === '/api/ls'
      ? { path: path === '~' ? home : path, entries: [{ name: 'which.txt', dir: false }, { name: `${label}.txt`, dir: false }] }
      : u.pathname === '/api/cat' ? { text: `${label}:${path}` } : null;
    res.writeHead(data ? 200 : 404, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
  });
  server.listen(0, origin.hostname);
  await once(server, 'listening');
  origin.port = String((server.address() as AddressInfo).port);
  return { host: { name: alias, url: origin.origin, token }, reads, close: () => new Promise<void>(resolve => {
    server.close(() => resolve()); server.closeAllConnections();
  }) };
}

await section('Files and Navigator distinguish configured destinations that share an alias', async () => {
  const a = await fileServer('first'), b = await fileServer('second');
  const p = await state.browser.newPage({ serviceWorkers: 'block' });
  p.setDefaultTimeout(timeout);
  const side = p.locator('#v-editor-layout .layout-sidebar');
  const button = (name: string) => side.getByRole('button', { name, exact: true });
  const showFiles = () => p.evaluate(() => window.__canvas.openView('editor-layout'));
  const go = (addr: string) => p.evaluate(addr => window.__canvas.goAddr(addr), addr);
  const preview = (label: string) => until(() => p.evaluate(text =>
    document.querySelector('#rg-prev pre')?.textContent === text, `${label}:${home}/which.txt`), timeout, 25);
  const bind = (name: string, host: Host) => p.evaluate(({ name, host }) => {
    window.__canvas.addNode({ kind: 'frame', mode: 'free', name, host, x: 100, y: 120, w: 360, h: 220, in: null });
  }, { name, host });
  const localCold: string[] = [];
  p.on('request', r => {
    const url = new URL(r.url());
    if (url.origin === ORIGIN && /^\/api\/(ls|cat)$/.test(url.pathname) && url.searchParams.get('path')?.startsWith(cold)) localCold.push(r.url());
  });
  try {
    await p.route('**/api/board', r => r.request().method() === 'GET' ? r.continue() : r.fulfill({ status: 204 }));
    await p.goto(ORIGIN);
    await p.waitForFunction(() => window.__canvas?.BOOTED);
    await bind('First file binding', a.host);
    check('the legacy address resolves while its alias denotes only one host', await go(legacy) && await preview('first'));
    const before = await p.evaluate(url => {
      const c = window.__canvas;
      return c.rgEntries('root').find((e: RgEntry) => e.host?.url === url)!.key;
    }, a.host.url);
    await bind('Second file binding', b.host);

    const roots = await p.evaluate(urls => {
      const c = window.__canvas, entries: RgEntry[] = c.rgEntries('root');
      return urls.map(url => {
        const key = entries.find(e => e.host?.url === url)!.key;
        return { key, addr: c.keyToAddr(key) };
      });
    }, [a.host.url, b.host.url]);
    check('the original directory key retains its destination and the duplicate gets a distinct key', roots[0].key === before && roots[0].key !== roots[1].key, roots);

    await showFiles();
    await button('Places').click();
    await side.getByRole('button', { name: `@${alias} files (${b.host.url})`, exact: true }).click();
    const listed = await until(async () => await button('second.txt').count() ? 'second' : await button('first.txt').count() ? 'first' : undefined, timeout, 25);
    check('Files opens the selected remote root, not the first host’s cached home', listed === 'second' && await button('which.txt').isDisabled() &&
      b.reads.some(r => r.endpoint === '/api/ls' && r.path === '~' && r.token === b.host.token), { listed, requests: b.reads.length });

    const bPreview = await go(roots[1].addr) && await preview('second');
    const aPreview = await go(roots[0].addr) && await preview('first');
    check('Navigator keeps same-path listings and previews on their own remote hosts', bPreview && aPreview &&
      b.reads.some(r => r.endpoint === '/api/cat' && r.path === `${home}/which.txt` && r.token === b.host.token));
    const secretFree = await p.evaluate(tokens => {
      const saved = Object.keys(localStorage).filter(k => k.endsWith(':v1:editor-layout')).map(k => localStorage.getItem(k)).join();
      return !!saved && !tokens.some(t => saved.includes(t) || location.hash.includes(t));
    }, [a.host.token, b.host.token]);
    check('directory keys, addresses, the hash and saved layout do not include binding tokens', secretFree &&
      !roots.some(r => [a.host.token, b.host.token].some(token => r.key.includes(token) || r.addr.includes(token))));

    const staleState = await p.evaluate(({ legacy, stale, alias, cold }) => {
      const c = window.__canvas;
      const resolved = c.addrToKey(legacy), routed = c.goAddr(`fs:@${alias}${cold}`);
      c.rgGo(stale);
      const message = document.querySelector('#rg-cur')?.textContent;
      c.rgGo(`fs:@${alias}:${cold}`);
      return { resolved, routed, message };
    }, { legacy, stale, alias, cold });
    await showFiles();
    const unavailable = await until(() => side.locator('.layout-sidebar-status').textContent().then(text => /(?:Unknown|Ambiguous) host/.test(text || '')), timeout, 25);
    check('an alias that became ambiguous cannot use a warm listing or route a cold address', !staleState.resolved && !staleState.routed &&
      /(?:Unknown|Ambiguous) host/.test(staleState.message || '') && unavailable, staleState);
    check('an ambiguous legacy key does not fetch from either remote host or the local host', ![...a.reads, ...b.reads].some(r => r.path?.startsWith(cold)) && !localCold.length);
  } finally {
    await p.close();
    await Promise.all([a.close(), b.close()]);
  }
});
