import { newDaemonPage, ORIGIN, termText } from '../daemon.mts';
import { check, section, until } from '../shared.mts';
import type { WebSocketRoute } from 'playwright-core';

await section('Native confirmation for ending processes', async () => {
  const p = await newDaemonPage({ isolated: true });
  p.setDefaultTimeout(4000);
  let socket: WebSocketRoute | undefined;
  const kills: object[] = [];
  let resetWrites = 0;
  const hello = (epoch: number) => socket!.send(JSON.stringify({ t: 'hello', epoch, new: true }));
  const headers = { etag: '"process-confirm"', 'x-workbench-board-scope': 'process-confirm' };
  await p.route('**/api/board', route => {
    if (route.request().method() === 'GET') return route.fulfill({
      json: { v: 5, nodes: {}, edges: [], strokes: [], shapes: [], views: {}, cam: { x: 0, y: 0, z: 1 } }, headers,
    });
    if (route.request().postData() === '{"v":0}') resetWrites++;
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
    check('Reset asks for native confirmation before it sends its write or ends an owned session',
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
    await card.locator('.hdel').click();
    const remove = dialog.getByRole('button', { name: 'Delete card', exact: true });
    check('Owned shell deletion also requires a native approval that identifies the consequence', await remove.isVisible() && await dialog.getByText(/ends/i).isVisible() && kills.length === 1);
    await p.keyboard.press('Escape');
    check('Cancelling owned shell deletion keeps the card and process', await card.count() === 1 && kills.length === 1);
    await card.locator('.hdr .name').click({ button: 'right' });
    await p.locator('#pal-list .pi').filter({ has: p.locator('.l', { hasText: /^Delete$/ }) }).click();
    check('The card menu requests native approval instead of a second palette action',
      await remove.isVisible() && !await p.isVisible('#palette') && await card.count() === 1 && kills.length === 1);
    await remove.click();
    const ended = !!await until(() => kills.length === 2);
    check('Approving owned shell deletion ends that process and removes the card',
      ended && JSON.stringify(kills[1]) === '{"t":"kill","epoch":42}' && !await card.count(),
      { kills, card: await card.count(), toast: await p.locator('#toast').textContent() });
  } finally { await p.close(); }
});
