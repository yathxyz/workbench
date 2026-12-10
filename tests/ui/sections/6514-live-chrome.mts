import { newDaemonPage, ORIGIN } from '../daemon.mts';
import { check, section } from '../shared.mts';

await section('Live help, native toolbar activation and a targeted context action', async () => {
  const p = await newDaemonPage({ isolated: true });
  p.setDefaultTimeout(5000);
  try {
    const headers = { etag: '"chrome-live"', 'x-workbench-board-scope': 'chrome-live-fixture' };
    await p.route('**/api/board', r => r.fulfill(r.request().method() === 'GET'
      ? { json: { v: 5, nodes: {}, edges: [], strokes: [], shapes: [], views: {}, cam: { x: 0, y: 0, z: 1 } }, headers }
      : { status: 204, headers }));
    await p.goto(ORIGIN + '/');
    await p.waitForFunction(() => window.__canvas?.BOOTED && !!window.L?.get('wb-toolbar-draw'));
    const draw = p.locator('#toggle-draw'), dock = p.locator('#dock-draw'), help = p.locator('#help');
    await draw.click();
    await dock.waitFor();
    await p.evaluate(() => {
      const L = window.L, global = L.get('wb-global-map');
      for (const key of ['C-k', '<super-k>']) L.call('define-key', [global, key, false]);
      L.call('define-key', [global, '<f8>', L.intern('wb-palette-open')]);
      L.call('define-key', [global, '<f9>', L.intern('wb-toolbar-draw')]);
      L.CMD('wb-toolbar-draw', '', '', 'Open Help from Draw', () => L.call('wb-help'));
    });
    await p.locator('.k-pal').filter({ hasText: /^F8$/ }).waitFor();
    await draw.focus(); await p.keyboard.press('Space');
    await help.waitFor();
    const global = help.locator('details[data-map="global"]');
    check('Native Space on Draw calls the live command; Help and Search show the rebound shortcut',
      await dock.isVisible() && await global.getByText('F8', { exact: true }).isVisible() && await global.getByText('Ctrl-K', { exact: true }).count() === 0);
    await p.locator('#help-close').focus(); await p.keyboard.press('Enter');
    await help.waitFor({ state: 'hidden' });
    await p.keyboard.press('F9'); await help.waitFor();
    check('The rebound key runs the same replacement as the toolbar button', await help.isVisible());
    await p.locator('#help-close').click();

    const spot = await p.locator('#viewport').evaluate(elt => {
      const r = elt.getBoundingClientRect(), x = Math.round(r.width * .6), y = Math.round(r.height * .45);
      return { x: r.left + x, y: r.top + y, world: window.__canvas.s2w(x, y) };
    });
    await p.mouse.click(spot.x, spot.y, { button: 'right' });
    const row = p.locator('#pal-list .pi[data-command="wb-new-page-here"]');
    check('The context row names the command and shows that it will place a page here', (await row.textContent())?.includes('New page here'));
    await row.click();
    check('Picking the named context action creates the card at the clicked world location', await p.waitForFunction(({ x, y }) =>
      Object.values<BoardNode>(window.__canvas.S.nodes).some(n => n.kind === 'buffer' && n.x === Math.round(x) && n.y === Math.round(y)), spot.world).then(h => h.jsonValue()));
  } finally { await p.close(); }
});
