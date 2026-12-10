import assert from 'node:assert/strict';
import { ORIGIN, termText } from '../daemon.mts';
import { check, section, state, until, watchErrors } from '../shared.mts';

await section('A shell needs the host bound to its folder', async () => {
  const p = await state.browser.newPage({ serviceWorkers: 'block' }); watchErrors(p);
  const opens: { id: string; url: string; spawn: boolean | undefined }[] = [], captures: string[] = [];
  p.on('request', r => { if (/\/api\/pty\/.*\/capture/.test(r.url())) captures.push(r.url()); });
  try {
    // Don't publish the test's cards to other pages or create real processes.
    await p.route('**/api/board', r => r.request().method() === 'GET' ? r.continue() : r.fulfill({ status: 204 }));
    await p.routeWebSocket(u => u.pathname === '/pty', ws => ws.onMessage(frame => {
      const m: PtyClientMsg = JSON.parse(String(frame));
      if (m.t !== 'open') return;
      opens.push({ id: m.id, url: ws.url(), spawn: m.spawn });
      ws.send(JSON.stringify({ t: 'hello', epoch: 1, new: true, stream: 1, out: 0, cwd: '/' }));
    }));
    await p.routeWebSocket(u => u.pathname === '/rpc' && u.searchParams.has('token'), () => {});
    await p.goto(ORIGIN); await p.waitForFunction(() => window.__canvas?.BOOTED);
    const bad = await p.evaluate(() => {
      const c = window.__canvas, box = { x: 50, y: 50, w: 600, h: 320 };
      const outer = c.addNode({ ...box, kind: 'frame', mode: 'free', name: 'host-folder', host: { name: 'absent-host' }, in: null });
      const inner = c.addNode({ ...box, kind: 'frame', mode: 'free', name: 'inner', in: outer.id });
      return c.addNode({ ...box, kind: 'term', backend: 'pty', name: 'blocked-shell', in: inner.id }).id as string;
    });
    assert.ok(await until(async () => (await termText(p, bad)).includes('@absent-host')), 'the terminal must identify the missing host');
    const error = await p.evaluate(async id => {
      const c = window.__canvas, logs = c.AGENT_TOOLS.find((t: AgentTool) => t.name === 'shell_logs');
      c.live[id].backend.input('\r');
      try { await logs.run({ path: 'blocked-shell' }); } catch (e) { return e.message; }
    }, bad);
    assert.match(error || '', /absent-host/);
    const ids = await p.evaluate(async id => {
      const c = window.__canvas, parent = c.S.nodes[id].in;
      await window.L.call('wb-card-remove', [id]);
      await window.L.call('wb-selection-undo-remove');
      const shell = { kind: 'term', backend: 'pty', x: 50, y: 50, w: 520, h: 280 };
      const remote = c.addNode({ ...shell, name: 'explicit-url', in: parent, hostUrl: location.origin }).id;
      const local = c.addNode({ ...shell, name: 'unbound', in: null }).id;
      return { remote, local };
    }, bad);
    assert.ok(await until(() => [ids.remote, ids.local].every(id => opens.some(o => o.id === id && o.spawn))));
    assert.equal(opens.find(o => o.id === ids.local)!.url, ORIGIN.replace(/^http/, 'ws') + '/pty');
    assert.ok(new URL(opens.find(o => o.id === ids.remote)!.url).searchParams.has('token'), 'the explicit URL overrides the missing inherited binding');
    assert.ok(!captures.some(url => url.includes('/' + bad + '/')), 'no local scrollback lookup');
    check('Removing and restoring an unresolved-host shell never falls back to the serving host',
      await p.evaluate(id => !!window.__canvas.S.nodes[id], bad) && !opens.some(o => o.id === bad), opens);
  } finally { await p.close(); }
});
