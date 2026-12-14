import { ORIGIN, forgetFixtureSession, newDaemonPage } from '../daemon.mts';
import { check, section, TMP } from '../shared.mts';

await section('The foreground surface owns keys while board transients are visible', async () => {
  const p = await newDaemonPage({ isolated: true });
  p.setDefaultTimeout(5000);
  let agent: string | undefined;
  try {
    const headers = { etag: '"transient-keys"', 'x-workbench-board-scope': 'transient-keys' };
    await p.route('**/api/board', r => r.request().method() === 'GET'
      ? r.fulfill({ json: { v: 5, side: false, nodes: {}, edges: [], strokes: [], shapes: [], views: {}, cam: { x: 0, y: 0, z: 1 } }, headers })
      : r.fulfill({ status: 204, headers }));
    await p.goto(ORIGIN); await p.bringToFront();
    await p.waitForFunction(() => window.__canvas?.BOOTED && window.__perf?.frame?.ready);
    const id = agent = await p.evaluate(cwd => {
      const C = window.__canvas;
      const n = C.addNode({ kind: 'acp', agent: 'stub', name: 'Arrange test', cwd, x: 200, y: 170, w: 600, h: 440 });
      C.jumpNode(n, 1);
      window.L.call('wb-dock-toggle');
      return n.id;
    }, TMP);
    const draft = p.locator(`.node[data-id="${id}"] .ag-in textarea`);
    const dock = p.locator('body.side-open #side-term .xterm-helper-textarea');
    await dock.waitFor(); await draft.waitFor();
    const position = () => p.evaluate(id => [window.__canvas.S.nodes[id].x, window.__canvas.S.nodes[id].y].join(','), id);
    const arrange = async () => {
      await p.evaluate(id => { (document.activeElement as HTMLElement)?.blur(); window.__canvas.activate(id); }, id);
      await p.keyboard.press('m');
      await p.locator(`.node[data-id="${id}"].arranging`).waitFor();
    };
    const clearArrange = () => p.evaluate(() => { if (window.__canvas.ARR.on) window.L.call('wb-arrange-cancel'); });

    const bytes = await p.evaluateHandle(() => {
      const bytes: string[] = [];
      window.__canvas.live.dock.term.onData((s: string) => bytes.push(s));
      return bytes;
    });
    await arrange(); const dockPosition = await position();
    await dock.focus(); await p.keyboard.press('h');
    check('A focused dock receives h instead of moving the arranged card',
      (await bytes.jsonValue()).join('') === 'h' && await position() === dockPosition);
    await clearArrange();

    await draft.fill(''); await arrange(); const draftPosition = await position();
    await draft.focus(); await p.keyboard.press('h');
    check('A focused agent draft receives h instead of moving the arranged card',
      await draft.inputValue() === 'h' && await position() === draftPosition);
    await clearArrange();

    await arrange();
    await p.evaluate(() => window.L.call('wb-help'));
    const help = p.locator('#help'); await help.waitFor();
    await p.keyboard.press('Escape');
    check('Escape closes foreground Help on the first press, even if Arrange was open', await help.isHidden());
    if (await help.isVisible()) await p.keyboard.press('Escape');
    await clearArrange();

    await arrange();
    await p.keyboard.press('Control+Space'); await p.keyboard.press('g');
    const overview = p.locator('#overview'); await overview.waitFor();
    await p.keyboard.press('Escape');
    check('Overview opened through the leader closes on Escape instead of returning to Arrange',
      await overview.isHidden() && !await p.locator(`.node[data-id="${id}"].arranging`).count());
    if (await overview.isVisible()) await p.keyboard.press('Escape');

    await p.evaluate(() => { (document.activeElement as HTMLElement)?.blur(); window.L.call('wb-hints'); });
    const hints = p.locator('#hints'); await hints.waitFor();
    await draft.fill(''); await p.keyboard.press('j');
    check('Moving to a draft leaves Hints and types the label as text', await draft.inputValue() === 'j' && await hints.isHidden());
  } finally {
    try { if (agent) await p.evaluate(id => window.__canvas.removeNode(id), agent); }
    finally { try { if (agent) await forgetFixtureSession(agent); } finally { await p.close(); } }
  }
});
