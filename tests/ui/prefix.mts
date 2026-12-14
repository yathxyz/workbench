import type { Request } from 'playwright-core';
import { H, ORIGIN, WSL, api, checkEdwinConsole, newDaemonPage, newTerm, sessions, settled, termText, typeIn } from './daemon.mts';
import { check, section, until } from './shared.mts';

await section('Mounted Edwin console', async () => {
  for (const path of ['/edwin/', '/edwin/index.html']) await checkEdwinConsole(path);
});

await section('Edwin consoles at two same-origin prefixes', async () => {
  if (!H.mount || !H.mountAlias) throw new Error('Expected two Workbench mounts');
  const alias = H.caddy + H.mountAlias;
  const rejected = ['/edwin', '/edwin/index.html/', '/edwin/missing/edwin/', '/vendor/edwin/index.html'];
  for (const base of [ORIGIN, alias]) {
    const statuses = await Promise.all(rejected.map(path => fetch(base + path, { redirect: 'manual' }).then(r => r.status)));
    check(`The console at ${base} has no slashless or catch-all route`, statuses.every(status => status === 404), statuses);
  }

  const p = await newDaemonPage({ isolated: true });
  const pending = [H.mount, H.mountAlias].map(mount => `edwin-mount:${encodeURIComponent(mount + '/')}:wb-edwin-console-pending`);
  const open = async (base: string, entry: string) => {
    const url = base + entry, start = WSL.length;
    const response = await p.goto(url);
    await p.waitForFunction(() => window.__edwin?.state === 'online' && document.querySelector('#status .st')?.textContent === 'Server connected');
    const edit = base.replace(/^http/, 'ws') + '/edit', sockets = WSL.slice(start).filter(ws => ws.p === p);
    check(`The console at ${url} connects only to its own edit route`,
      response?.ok() && p.url() === url && sockets.length > 0 && sockets.every(ws => ws.url === edit));
  };
  const file = '/browser/console-scope.txt';
  const save = (text: string, point: number) => p.evaluate(async ({ file, text, point }) => {
    const { L } = window, frame = window.__edwin!.frame!;
    await L.call('visit-file', [file]);
    const previous = frame.buffer.text;
    frame.buffer.text = text;
    await L.call('write-file', [file]);
    frame.setPoint(point);
    await L.call('layout-save', ['desktop']);
    return previous;
  }, { file, text, point });
  const restore = () => p.evaluate(async file => {
    const { L } = window, frame = window.__edwin!.frame!;
    await L.call('visit-file', [file]);
    await L.call('layout-restore', ['desktop']);
    return [frame.buffer.text, frame.point()] as const;
  }, file);
  try {
    await open(ORIGIN, '/edwin/');
    await p.evaluate(keys => { for (const key of keys) sessionStorage.setItem(key, 'null'); }, pending);
    const first = await save('First prefix\n', 1);
    await open(alias, '/edwin/index.html');
    check('Opening the second console consumes its own pending handoff only', await p.evaluate(([first, second]) =>
      sessionStorage.getItem(first) === 'null' && sessionStorage.getItem(second) === null, pending));
    const second = await save('Second prefix\n', 2);
    check('The same Browser filename starts empty at both prefixes', first === '' && second === '', { first, second });

    await open(ORIGIN, '/edwin/index.html');
    const a = await restore();
    check('Returning to the first mount consumes its handoff', await p.evaluate(key => sessionStorage.getItem(key) === null, pending[0]));
    await open(alias, '/edwin/');
    const b = await restore();
    check('Each mount restores its own Browser file and same-named layout across both entry URLs',
      a[0] === 'First prefix\n' && a[1] === 1 && b[0] === 'Second prefix\n' && b[1] === 2, { a, b });
  } finally { await p.close(); }
});

await section('Mounted serving board and independently routed folder', async () => {
  const folder = H.folder;
  if (!H.mount || !folder) throw new Error('Expected two mounted daemons');
  const at = (url: string, base: string, path: string) => {
    const u = new URL(url);
    return u.origin.replace(/^ws/, 'http') + u.pathname === base + path;
  };
  const bound = (url: string) => new URL(url).searchParams.get('token') === folder.token;
  const read = folder.base + '/api/ls?path=~';
  const token = { 'X-Token': folder.token };
  const [outside, near, servingInfo, nearFolder, nearSameOrigin, foreign, denied, crossOrigin, listing] = await Promise.all([
    fetch(H.caddy + '/api/info'),
    fetch(ORIGIN + '-sibling/api/info'),
    api('/api/info'),
    fetch(folder.base + '-sibling/api/ls?path=~', { headers: { Origin: H.caddy, ...token } }),
    fetch(folder.sameOriginBase + '-sibling/api/ls?path=~', { headers: { Origin: H.caddy, ...token } }),
    api('/api/info', { headers: { Origin: folder.origin } }),
    fetch(read, { headers: { Origin: H.caddy, 'X-Token': 'not-the-folder-token' } }),
    fetch(read, { headers: { Origin: folder.origin, ...token } }),
    fetch(read, { headers: { Origin: H.caddy, ...token } }),
  ]);
  const files = listing.ok && await listing.json();
  check('The proxy serves only the application mount and preserves the serving daemon’s Origin check',
    outside.status === 404 && foreign.status === 403, [outside.status, foreign.status]);
  check('Near-prefix siblings are not forwarded to either mounted backend',
    near.status === 404 && !near.headers.has('X-WB-Fixture-Upstream') &&
    nearFolder.status === 404 && !nearFolder.headers.has('X-WB-Fixture-Upstream') &&
    nearSameOrigin.status === 404 && !nearSameOrigin.headers.has('X-WB-Fixture-Upstream') &&
    servingInfo.headers.get('X-WB-Fixture-Upstream') === 'serving' &&
    listing.headers.get('X-WB-Fixture-Upstream') === 'folder', [near.status, nearFolder.status, nearSameOrigin.status]);
  check('The folder relay requires both the board origin and its own token',
    denied.status === 403 && crossOrigin.status === 403 && listing.ok && files.host === folder.host && files.host !== H.host &&
    files.path === folder.home && files.entries.some((e: { name: string }) => e.name === 'folder.txt'),
    [denied.status, crossOrigin.status, listing.status]);

  const p = await newDaemonPage({ isolated: true });
  p.setDefaultTimeout(10000);
  const routedRpc = new Set<string>(), requests: Request[] = [];
  p.on('request', req => { if (req.method() === 'GET') requests.push(req); });
  p.on('websocket', ws => {
    if (!at(ws.url(), folder.base, '/rpc') || !bound(ws.url())) return;
    ws.on('framereceived', ({ payload }) => {
      if (typeof payload !== 'string') return;
      const message: HubMsg = JSON.parse(payload);
      if (message.t === 'session') routedRpc.add(message.session.sid);
      if (message.t === 'sessions') for (const session of message.sessions) routedRpc.add(session.sid);
    });
  });
  const preview = async (file: string, text: string) => {
    await p.locator('#rg-cur').getByText(file, { exact: true }).click();
    await p.waitForFunction(text => document.querySelector('#rg-prev pre')?.textContent?.trim() === text, text);
  };
  const go = (addr: string) => p.evaluate(addr => window.__canvas.goAddr(addr), addr);
  const booted = () => p.waitForFunction(() => window.__canvas?.BOOTED && window.__perf?.frame?.online, undefined, { timeout: 30000 });
  try {
    const main = await p.goto(ORIGIN + '/index.html');
    await booted();
    check('The mounted index.html boots its serving board', main?.ok() && at(p.url(), ORIGIN, '/index.html') &&
      await p.evaluate(host => window.__canvas.INFO?.host === host, H.host));
    const localSid = await newTerm(p, 'Serving fixture shell');
    await p.evaluate(host => {
      window.__canvas.addNode({ kind: 'frame', mode: 'free', name: 'Routed fixture folder', host,
        x: 120, y: 120, w: 440, h: 300, in: null });
    }, { name: 'prefix-folder', url: folder.base, token: folder.token });
    await p.evaluate(host => {
      window.__canvas.addNode({ kind: 'frame', mode: 'free', name: 'Same-origin fixture folder', host,
        x: 620, y: 120, w: 440, h: 300, in: null });
    }, { name: 'same-origin-folder', url: folder.sameOriginBase, token: folder.token });
    if (!await settled(p)) throw new Error('Folder binding did not save');
    await p.reload(); await booted();

    if (!await go('fs:~')) throw new Error('Cannot open serving home');
    await preview('serving.txt', 'Serving board fixture');
    if (!await go('fs:@prefix-folder~')) throw new Error('Cannot open configured folder home');
    await preview('folder.txt', 'Routed folder fixture');
    const hasRead = (base: string, path: string, credential?: string) => requests.some(req =>
      at(req.url(), base, path) && req.headers()['x-token'] === credential);
    check('Navigator lists and previews each daemon’s files at its own mount with the right credentials',
      ['/api/ls', '/api/cat'].every(path => hasRead(ORIGIN, path) && hasRead(folder.base, path, folder.token)) &&
      requests.every(req => !new URL(req.url()).href.startsWith(ORIGIN + '/') || (!req.headers()['x-token'] && !new URL(req.url()).searchParams.has('token'))));

    await p.locator('#v-ranger').focus();
    await p.keyboard.press('Shift+S');
    const routed = await until(() => WSL.find(ws => ws.p === p && ws.open && ws.hello && at(ws.url, folder.base, '/pty') && bound(ws.url)));
    if (!routed?.open) throw new Error('The configured folder PTY did not open');
    const sid = routed.open.id;
    await typeIn(p, sid, 'pwd\r');
    const pwd = await until(async () => (await termText(p, sid)).split('\n').includes(folder.home));
    const serving = await sessions();
    check('Shell here starts a real routed shell on the folder daemon; the board keeps only its own PTYs',
      routed.open.spawn === true && routed.hello?.cwd === folder.home && pwd &&
      serving.some(s => s.sid === localSid && s.alive) && !serving.some(s => s.sid === sid));
    const sockets = WSL.filter(ws => ws.p === p);
    check('The serving RPC, Edwin and PTY do not inherit credentials from the authenticated folder sockets',
      await until(() => routedRpc.has(sid)) && ['/rpc', '/edit', '/pty'].every(path => sockets.some(ws => at(ws.url, ORIGIN, path))) &&
      sockets.every(ws => new URL(ws.url).host !== new URL(H.caddy).host || !new URL(ws.url).searchParams.has('token')));

    // The serving proxy forwards the cookie intact to the folder relay. First prove that
    // a default same-origin fetch sends it all the way there; then exercise the actual navigator.
    await p.context().addCookies([{ name: 'wb-prefix-sentinel', value: 'present', domain: new URL(H.caddy).hostname,
      path: new URL(folder.sameOriginBase).pathname + '/' }]);
    const control = await p.evaluate(async ({ base, token }) => {
      const res = await fetch(base + '/api/ls?path=~', { headers: { 'X-Token': token } });
      return { status: res.status, cookie: res.headers.get('X-WB-Fixture-Cookie') };
    }, { base: folder.sameOriginBase, token: folder.token });
    check('Default same-origin credentials carry the sentinel to the folder relay', control.status === 200 && control.cookie === 'present', control);
    const ls = p.waitForResponse(r => at(r.url(), folder.sameOriginBase, '/api/ls'));
    const cat = p.waitForResponse(r => at(r.url(), folder.sameOriginBase, '/api/cat'));
    const [listed, previewed] = await Promise.all([ls, cat, (async () => {
      if (!await go('fs:@same-origin-folder~')) throw new Error('Cannot open same-origin folder home');
      await preview('folder.txt', 'Routed folder fixture');
    })()]);
    check('Same-origin bound Navigator reads reach the folder backend with its token but without the ambient cookie',
      [listed, previewed].every(r => r.ok() && r.headers()['x-wb-fixture-upstream'] === 'folder' &&
        r.headers()['x-wb-fixture-cookie'] === 'absent' && r.request().headers()['x-token'] === folder.token));
  } finally { await p.close(); }
});
