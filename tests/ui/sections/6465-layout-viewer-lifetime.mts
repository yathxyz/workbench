import { routeSocket } from '../native-socket.mts';
import fs from 'node:fs';
import { H, newDaemonPage, ORIGIN } from '../daemon.mts';
import { check, section, TMP, until } from '../shared.mts';

await section('Editor layout releases dead parked viewers and disposes its mount lifetime', async () => {
  const p = await newDaemonPage({ isolated: true });
  p.setDefaultTimeout(5000);
  const a = 'layout_lifetime_6465_a', b = 'layout_lifetime_6465_b';
  const layout = p.locator('#v-editor-layout');
  const panel = layout.locator('.layout-panel');
  const active = panel.locator('.layout-session:not([hidden])');
  const api = async (path: string, method: string, body?: unknown) => {
    const r = await fetch(H.api + '/v1' + path, { method,
      headers: { Authorization: 'Bearer ' + fs.readFileSync(H.apiTokenFiles.near, 'utf8').trim(), 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${await r.text()}`);
  };
  const start = (sid: string) => api('/sessions', 'POST', { sid, agent: 'stub', cwd: TMP });
  const forget = (sid: string) => api(`/sessions/${sid}?forget=true`, 'DELETE');
  const epoch = (sid: string, after = 0) => p.waitForFunction(({ sid, after }) => {
    const s = window.__canvas?.SESS?.[sid];
    return s?.alive && s.createdAt > after ? s.createdAt as number : false;
  }, { sid, after }).then(h => h.jsonValue() as Promise<number>);
  const open = async (sid: string) => {
    await p.evaluate(sid => window.__canvas.openView('editor-layout', { kind: 'session', sid }), sid);
    await active.getByRole('button', { name: 'Edwin', exact: true }).click();
    const editor = active.locator('.ag-editor-host.edwin-frame');
    await editor.waitFor();
    return (await editor.elementHandle())!;
  };
  const gone = (sid: string) => p.waitForFunction(sid => !window.__canvas.SESS[sid]?.alive, sid);
  const released = (editor: Awaited<ReturnType<typeof open>>) => editor.evaluate(el =>
    !el.isConnected && !window.Ed.E.frames.some(f => f.root === el));
  const sent: AcpClientMsg[] = [], recv: { sid: string; m: AcpServerMsg }[] = [];
  await routeSocket(p, /\/acp$/, ws => {
    const server = ws.connectToServer();
    let sid = '';
    ws.onMessage(wire => {
      const m = JSON.parse(String(wire)) as AcpClientMsg;
      if (m.t === 'open') sid = m.id;
      if (sid === a || sid === b) sent.push(m);
      server.send(wire);
    });
    server.onMessage(wire => {
      if (sid === a || sid === b) recv.push({ sid, m: JSON.parse(String(wire)) });
      ws.send(wire);
    });
  });
  try {
    await start(a); await start(b);
    await p.goto(ORIGIN + '/'); await p.bringToFront();
    await p.waitForFunction(() => window.__canvas?.BOOTED && window.__perf?.frame?.online);
    const oldA = await epoch(a), oldB = await epoch(b);
    const editorA = await open(a), editorB = await open(b);
    check('Changing the active session parks the live previous editor in the same frame',
      await editorA.evaluate(el => !!el.closest('.layout-session[hidden][inert]') && window.Ed.E.frames.some(f => f.root === el)));
    await api(`/sessions/${a}/prompt`, 'POST', { text: 'Result while parked' });
    if (!await until(() => recv.some(({ sid, m }) => sid === a && m.t === 'info' && m.info.state === 'done'), 5000)) {
      throw new Error('Parked viewer did not receive the real result');
    }
    await forget(a); await gone(a);
    check('A dead inactive tab releases its Edwin frame without being selected', await until(() => released(editorA), 1500));
    await start(a);
    const newA = await epoch(a, oldA);
    check('An inactive tab neither acknowledges its parked result nor attaches the replacement',
      sent.filter(m => m.t === 'open').length === 2 && !sent.some(m => m.t === 'seen'));

    await p.evaluate(() => window.__canvas.openView('canvas'));
    await layout.waitFor({ state: 'hidden' });
    check('Leaving the layout parks its live selected viewer', await editorB.evaluate(el =>
      el.isConnected && window.Ed.E.frames.some(f => f.root === el)));
    await forget(b); await gone(b);
    check('A selected viewer that dies while the whole layout is hidden releases its frame',
      await until(() => released(editorB), 1500));
    await start(b);
    const newB = await epoch(b, oldB);
    check('A hidden layout does not attach a new incarnation', !sent.some(m => m.t === 'open' && m.epoch === newA && m.id === a ||
      m.t === 'open' && m.epoch === newB && m.id === b));

    const liveA = await open(a), liveB = await open(b), heldPanel = (await panel.elementHandle())!;
    const lifecycle = await p.evaluate(() => {
      const root = document.querySelector<HTMLElement>('#v-editor-layout')!;
      const key = `${window.__canvas.viewKey()}:v1:editor-layout`;
      const read = () => JSON.parse(localStorage.getItem(key) || 'null');
      const flush = () => dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
      localStorage.removeItem(key); flush();
      const savedBefore = read()?.panel?.tabs?.length;
      // A real registry teardown without navigating away, so the disposed state can be checked.
      dispatchEvent(new PageTransitionEvent('pagehide', { persisted: false }));
      const savedAtDispose = read()?.panel?.tabs?.length;
      // Probe the old mount's callbacks independently of its hidden guard.
      root.hidden = false;
      localStorage.removeItem(key); flush();
      const afterPagehide = read();
      localStorage.removeItem(key);
      Object.defineProperty(document, 'hidden', { value: true, configurable: true });
      try { document.dispatchEvent(new Event('visibilitychange')); }
      finally { Reflect.deleteProperty(document, 'hidden'); }
      const afterVisibility = read();
      root.hidden = true;
      return { savedBefore, savedAtDispose, afterPagehide, afterVisibility };
    });
    check('Disposal releases both visible and parked viewers and the panel’s retained tab bodies',
      await released(liveA) && await released(liveB) && await heldPanel.evaluate(el => !el.isConnected && !el.querySelector('[role=tab], [role=tabpanel]')));
    check('Page suspension saves the live layout, but neither lifecycle event saves after disposal',
      lifecycle.savedBefore === 4 && lifecycle.savedAtDispose === 4 && lifecycle.afterPagehide === null && lifecycle.afterVisibility === null, lifecycle);
  } finally {
    await p.close(); await forget(a).catch(() => {}); await forget(b).catch(() => {});
  }
});
