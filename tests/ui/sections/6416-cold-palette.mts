import { ORIGIN } from '../daemon.mts';
import { check, section, state, until } from '../shared.mts';

await section('Palette actions with local Edwin and no editor transport', async () => {
  const ctx = await state.browser.newContext({ serviceWorkers: 'block' });
  try {
    const page = await ctx.newPage();
    const errors: string[] = []; page.on('pageerror', e => errors.push(e.message));
    await page.route('**/api/info', async r => { const response = await r.fetch(); await r.fulfill({ json: { ...await response.json(), edit: false } }); });
    const headers = { etag: '"palette"', 'x-workbench-board-scope': 'palette-cold-fixture' };
    await page.route('**/api/board', r => r.fulfill(r.request().method() === 'GET'
      ? { json: { v: 5, nodes: {}, edges: [], strokes: [], shapes: [], views: {}, cam: { x: 0, y: 0, z: 1 } }, headers }
      : { status: 204, headers }));
    await page.goto(ORIGIN + '/');
    await page.waitForFunction(() => window.__canvas?.BOOTED && !!window.L?.get('wb-view-agents'));
    const select = async (label: string, command: string) => {
      await page.keyboard.press('Control+k'); await page.fill('#pal-in', '>' + label);
      await page.locator(`#pal-list .pi[data-command="${command}"]`).click();
    };
    await select('View: Agents', 'wb-view-agents');
    check('Agents opens through the palette with only local Edwin', await until(() => page.locator('body').getAttribute('data-view').then(v => v === 'agents'), 1500));
    await page.evaluate(() => window.L.CMD('wb-test-unavailable', '', '', 'Unavailable palette action', async () => {
      throw new Error('Action no longer available');
    }));
    await select('Unavailable palette action', 'wb-test-unavailable');
    check('A rejected palette action tells the owner and does not escape as an unhandled rejection',
      await until(() => page.locator('#toast').textContent().then(s => s?.includes('Action no longer available')), 1500) && !errors.length, errors);
  } finally { await ctx.close(); }
});
