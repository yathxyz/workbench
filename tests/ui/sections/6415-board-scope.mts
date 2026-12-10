import { ORIGIN } from '../daemon.mts';
import { check, section, state } from '../shared.mts';

await section('Device view state belongs to one board', async () => {
  const ctx = await state.browser.newContext({ serviceWorkers: 'block' });
  try {
    const page = await ctx.newPage();
    const board = () => ({ v: 5, boardId: 'same-customer-board', nodes: {}, edges: [], strokes: [], shapes: [], views: {}, cam: { x: 0, y: 0, z: 1 } });
    const boards = [board(), board()], tags = ['"first"', '"second"'], scopes = ['configured-first', 'configured-second'];
    let serving = 0;
    await page.route('**/api/info', async r => { const response = await r.fetch(); await r.fulfill({ json: { ...await response.json(), edit: false } }); });
    await page.route('**/api/board', async r => {
      if (r.request().method() === 'PUT') {
        boards[serving] = r.request().postDataJSON(); tags[serving] = '"updated-' + serving + '"';
        return r.fulfill({ status: 204, headers: { etag: tags[serving], 'x-workbench-board-scope': scopes[serving] } });
      }
      await r.fulfill({ json: boards[serving], headers: { etag: tags[serving], 'x-workbench-board-scope': scopes[serving] } });
    });
    const load = async () => { await page.goto(ORIGIN + '/'); await page.waitForFunction(() => window.__canvas?.BOOTED); };
    const graph = page.locator('#g-all');
    await load();
    const text = await page.evaluate(() => {
      const c = window.__canvas, node = c.addNode({ kind: 'ref', name: 'Source', text: 'Board-only selection', x: 10, y: 10, w: 240, h: 120 });
      c.pickClear(); c.pickToggle(node.id, true);
      const data = new DataTransfer();
      document.body.dispatchEvent(new ClipboardEvent('copy', { clipboardData: data, bubbles: true, cancelable: true }));
      return data.getData('text/plain');
    });
    check('A plain-text copy can recover richer clipboard items on its own board', text === 'Board-only selection' && await page.evaluate(t => !!window.__canvas.clipRecall(t), text));
    await page.evaluate(() => window.__canvas.openView('graph'));
    const orig = await graph.isChecked(); await graph.setChecked(!orig);
    // Force an ordinary save: the next GET has a different revision of the same board.
    const saved = page.waitForResponse(r => r.url().endsWith('/api/board') && r.request().method() === 'PUT');
    await page.evaluate(() => { const c = window.__canvas; c.S.views.remember = { x: 1, y: 2, z: 1 }; c.dirty(); }); await saved;
    serving = 1; await load();
    check('Another board on the same origin and host does not inherit the active view', await page.locator('body').getAttribute('data-view') === 'canvas');
    check('A different board under the same origin and host does not reinterpret matching clipboard text', await page.evaluate(t => window.__canvas.clipRecall(t) === null, text));
    await page.evaluate(() => window.__canvas.openView('graph'));
    check('Another board has its own Graph filters', await graph.isChecked() === orig);
    await page.evaluate(() => window.__canvas.openView('canvas'));
    serving = 0; await load();
    check('Returning to the first board restores its view and filter across board saves',
      await page.locator('body').getAttribute('data-view') === 'graph' && await graph.isChecked() !== orig);
  } finally { await ctx.close(); }
});
