import assert from 'node:assert/strict';
import { ORIGIN } from '../daemon.mts';
import { check, section, state, until, watchErrors } from '../shared.mts';

await section('The navigator addresses the selected daemon', async () => {
  const p = await state.browser.newPage({ serviceWorkers: 'block' }); watchErrors(p);
  const a = new URL(ORIGIN), b = new URL(ORIGIN), v6 = new URL(ORIGIN), secure = new URL(ORIGIN), named = new URL(ORIGIN);
  const port = Number(a.port); a.port = String(port % 65535 + 1); b.port = String((port + 1) % 65535 + 1);
  v6.hostname = `[fd00::${port.toString(16)}]`; secure.protocol = 'https:'; secure.port = a.port; named.port = String((port + 2) % 65535 + 1);
  const urls = [a, b, v6, secure, named].map(u => u.origin), opens: { origin: string; cwd?: string; spawn?: boolean }[] = [];
  try {
    await p.route('**/api/board', r => r.request().method() === 'GET' ? r.continue() : r.fulfill({ status: 204 }));
    await p.routeWebSocket(u => u.pathname === '/rpc' && u.searchParams.has('token'), () => {});
    await p.routeWebSocket(u => u.pathname === '/pty', ws => ws.onMessage(frame => {
      const m: PtyClientMsg = JSON.parse(String(frame));
      if (m.t === 'open') opens.push({ origin: new URL(ws.url()).origin.replace(/^ws/, 'http'), cwd: m.cwd, spawn: m.spawn });
    }));
    await p.goto(ORIGIN); await p.waitForFunction(() => window.__canvas?.BOOTED);
    await p.waitForFunction(() => window.L?.get('wb-ranger-map') !== undefined);
    const candidates = [
      ['plain-folder', '/checks/folder/'], ['encoded-folder', '/checks/folder/%3F%23'],
      ['empty-query', '/checks/folder?'], ['empty-fragment', '/checks/folder#'], ['both-empty', '/checks/folder?#'],
      ['query-value', '/checks/folder?mode=read'], ['fragment-value', '/checks/folder#part'],
    ];
    const resolved = await p.evaluate(candidates => {
      const c = window.__canvas, start = c.HOSTLIST.length;
      c.HOSTLIST.push(...candidates.map(([name, path]) => ({ name, url: location.origin + path })));
      try { return candidates.map(([name]) => c.addrToKey('fs:@' + name + '~')); }
      finally { c.HOSTLIST.length = start; }
    }, candidates);
    check('Folder bases accept path segments (including encoded ? and #) but reject every query or fragment delimiter',
      !!resolved[0] && !!resolved[1] && resolved[0] !== resolved[1] && resolved.slice(2).every(key => key === null), resolved);
    const roots = await p.evaluate(urls => {
      const c = window.__canvas, original = window.fetch;
      window.fetch = (input, init) => {
        const u = new URL(input instanceof Request ? input.url : input, location.href), dir = u.searchParams.get('path');
        const i = urls.indexOf(u.origin);
        if (u.pathname === '/api/ls') return Promise.resolve(Response.json({ path: dir === '~' ? '/home' : dir, entries: [{ name: 'file-' + i, dir: false }] }));
        if (u.pathname === '/api/cat') return Promise.resolve(Response.json({ text: `${i}:${dir}` }));
        if (u.origin !== location.origin) throw new Error('Unexpected non-fixture request: ' + u);
        return original(input, init);
      };
      c.HOSTLIST.push({ name: 'configured-alias', url: urls.at(-1) });
      const ids = urls.map((url, i) => c.addNode({ kind: 'frame', name: 'URL ' + i, mode: 'free', x: 100, y: 120, w: 360, h: 220, in: null, host: { url: url + '/' } }).id);
      const entries: RgEntry[] = c.rgEntries('root');
      return urls.map((url, i) => ({ key: entries.find(e => e.host?.url === url)!.key, id: ids[i] }));
    }, urls);
    const legacy = await p.evaluate(url => {
      const c = window.__canvas;
      const encoded = new TextEncoder().encode(url).toBase64({ alphabet: 'base64url', omitPadding: true });
      return [c.addrToKey('fs:@configured-alias~'), c.addrToKey('fs:@!' + encoded + '~')];
    }, urls[0]);
    assert.deepEqual(legacy, [roots.at(-1)!.key, roots[0].key]);
    for (const [i, { key }] of roots.entries()) {
      assert.ok(await p.evaluate(key => { const c = window.__canvas; return c.goAddr(c.keyToAddr(key)); }, key));
      // Both the listing and the automatic file preview must reach the selected server, not
      // another server's cached '~', the serving daemon, or a destination clipped at a colon.
      await p.waitForFunction(i => document.querySelector('#rg-cur .nm')?.textContent === `file-${i}` && document.querySelector('#rg-prev pre')?.textContent === `${i}:/home/file-${i}`, i, { timeout: 5000 });
    }
    await p.evaluate(key => { const c = window.__canvas; c.goAddr(c.keyToAddr(key).replace(/~$/, '/work')); }, roots[1].key);
    await p.keyboard.press('Shift+S');
    assert.ok(await until(() => opens.some(o => o.origin === urls[1] && o.cwd === '/work' && o.spawn)), 'shell here must open on the selected port');
    const before = await p.evaluate(({ key, id }) => {
      const c = window.__canvas; c.removeNode(id); c.setView('ranger'); c.rgGo(key);
      return { opened: c.goAddr(c.keyToAddr(key)), count: Object.keys(c.S.nodes).length };
    }, roots[2]);
    await p.keyboard.press('Shift+S');
    const missing = await p.evaluate(before => ({
      opened: before.opened, shell: Object.keys(window.__canvas.S.nodes).length !== before.count,
      message: document.querySelector('#rg-cur')?.textContent,
    }), before);
    check('URL-only host directories and previews distinguish ports, IPv6 and schemes, preserve configured aliases, and never fall back to local',
      !missing.opened && !missing.shell && /Unknown host/.test(missing.message || ''), missing);
  } finally { await p.close(); }
});
