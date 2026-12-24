import { newDaemonPage, ORIGIN, termText } from '../daemon.mts';
import { check, section, sleep, until } from '../shared.mts';
import type { WebSocketRoute } from 'playwright-core';

await section('Native confirmation for ending processes', async () => {
  const p = await newDaemonPage({ isolated: true });
  p.setDefaultTimeout(4000);
  let socket: WebSocketRoute | undefined;
  const kills: object[] = [];
  let resetWrites = 0, late = 0;
  const hello = (epoch: number) => socket!.send(JSON.stringify({ t: 'hello', epoch, new: true }));
  const headers = { etag: '"process-confirm"', 'x-workbench-board-scope': 'process-confirm' };
  await p.route('**/api/board', route => {
    if (route.request().method() === 'GET') return route.fulfill({
      json: { v: 5, nodes: {}, edges: [], strokes: [], shapes: [], views: {}, cam: { x: 0, y: 0, z: 1 } }, headers,
    });
    if (route.request().postData() === '{"v":0}') resetWrites++; else if (resetWrites) late++;
    return route.fulfill({ status: 204, headers });
  });
  await p.routeWebSocket(/\/pty$/, ws => {
    ws.onMessage(raw => {
      const msg = JSON.parse(String(raw));
      if (msg.t === 'open' && msg.id === 'native-confirm-pty') { socket = ws; hello(41); }
      if (msg.t === 'kill' && ws === socket) kills.push(msg);
    });
  });
  try {
    await p.goto(ORIGIN + '/');
    await p.waitForFunction(() => window.__canvas?.BOOTED && window.__canvas.FR.ready, undefined, { timeout: 30000 });
    await p.bringToFront();
    const id = 'native-confirm-pty';
    await p.evaluate(id => window.__canvas.addNode({ id, kind: 'term', backend: 'pty', name: 'Disposable shell', x: 200, y: 200, w: 640, h: 300, env: {} }), id);
    const epoch = () => p.evaluate(id => window.__canvas.live[id]?.backend?.epoch, id);
    await until(async () => await epoch() === 41);
    const card = p.locator(`.node[data-id="${id}"]`);
    const dialog = p.locator('dialog.host-confirm:modal');
    const cancel = dialog.getByRole('button', { name: 'Cancel', exact: true });
    const accept = dialog.getByRole('button', { name: 'Kill session', exact: true });
    const open = () => card.locator('.session-kill').click();
    await open();
    const native = await dialog.count() === 1;
    check('Ending a shell opens a native modal, not a confirmation picker', native && !await p.isVisible('#palette'));
    if (!native) return;
    check('The affirmative action is visible and the safe native control is focused', await accept.isVisible() && await cancel.evaluate(e => e === document.activeElement));
    await p.keyboard.press('Escape');
    check('Escape closes without ending the process', !await dialog.count() && kills.length === 0);
    await open(); await dialog.evaluate((e: HTMLDialogElement) => e.close());
    check('Closing the native dialog is cancellation', !await dialog.count() && kills.length === 0);
    await open(); await cancel.press('Enter');
    check('Native activation of Cancel does not end the process', !await dialog.count() && kills.length === 0);
    await p.evaluate(() => window.L.call('wb-help'));
    await p.locator('#reset-board').press('Enter');
    check('Non-undoable board reset asks for native confirmation without ending any session',
      await dialog.getByRole('button', { name: 'Reset board', exact: true }).isVisible() && resetWrites === 0 && kills.length === 0);
    await p.keyboard.press('Escape');
    check('Cancelling reset leaves the board and the process alone', !await dialog.count() && resetWrites === 0 && kills.length === 0);
    await p.locator('#help-close').press('Enter');
    await open();
    hello(42); await until(async () => await epoch() === 42);
    await accept.click();
    check('Approval of the earlier incarnation does not end its replacement', !await dialog.count() && kills.length === 0);
    await open();
    hello(42); socket!.send(JSON.stringify({ t: 'out', d: 'Replacement process ready' }));
    const replacement = await until(async () => (await termText(p, id)).includes('Replacement process ready'));
    await accept.click();
    check('Replacing the shell process within the same session also expires its earlier confirmation', !!replacement && !await dialog.count() && kills.length === 0);
    const tools = await p.evaluate(async () => {
      const tool = window.__canvas.AGENT_TOOLS.find((t: AgentTool) => t.name === 'shell_kill')!;
      return tool.run({});
    });
    check('The shell tool requests native confirmation without claiming to have ended the shell',
      await dialog.count() === 1 && kills.length === 0 && typeof tools === 'string' && tools.startsWith('requested confirmation'));
    await accept.press('Space');
    check('Trusted activation ends only the confirmed incarnation and keeps the card',
      !!await until(() => kills.length === 1) && JSON.stringify(kills) === '[{"t":"kill","session":true,"epoch":42}]' && await card.count() === 1, kills);
    // The reader stays once when the browser asks about leaving.
    await p.evaluate(() => addEventListener('beforeunload', e => { e.preventDefault(); e.returnValue = ''; }, { once: true }));
    const stayed = p.waitForEvent('dialog').then(async d => { const asked = d.type() === 'beforeunload'; await d.dismiss(); return asked; });
    await p.evaluate(() => window.L.call('wb-help'));
    await p.locator('#reset-board').press('Enter');
    await dialog.getByRole('button', { name: 'Reset board', exact: true }).click();
    const asked = await stayed, bar = p.locator('#bar[data-key="conflict"]');
    await bar.waitFor();
    const kept = await p.evaluate(id => {
      const n = window.__canvas.S?.nodes[id]; if (!n) return false;
      n.x += 40; window.__canvas.dirty(); return true;
    }, id);
    await sleep(2000);   // a save after 0.5 s, and the page's address every 1.5 s
    check('A reset whose reload the reader refuses keeps the old board in sight and saves nothing over the empty one',
      asked && kept && late === 0 && /was reset/.test(await bar.innerText()), { asked, kept, late });
    await Promise.all([
      p.waitForEvent('framenavigated', frame => frame === p.mainFrame()),
      bar.getByRole('button', { name: 'Reload', exact: true }).click(),
    ]);
    check('Confirming reset clears the board without sending another kill', resetWrites === 1 && kills.length === 1);
  } finally { await p.close(); }
});
