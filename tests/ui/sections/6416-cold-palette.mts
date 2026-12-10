import { ORIGIN } from '../daemon.mts';
import { check, section, state, until } from '../shared.mts';

await section('Palette actions without Edwin', async () => {
  const ctx = await state.browser.newContext({ serviceWorkers: 'block' });
  try {
    const page = await ctx.newPage();
    const errors: string[] = []; page.on('pageerror', e => errors.push(e.message));
    await page.route('**/api/info', async r => { const response = await r.fetch(); await r.fulfill({ json: { ...await response.json(), edit: false } }); });
    await page.route('**/api/board', r => r.fulfill(r.request().method() === 'GET'
      ? { json: { v: 5, nodes: {}, edges: [], strokes: [], shapes: [], views: {}, cam: { x: 0, y: 0, z: 1 } }, headers: { etag: '"palette"' } }
      : { status: 204, headers: { etag: '"saved"' } }));
    await page.goto(ORIGIN + '/'); await page.waitForFunction(() => window.__canvas?.BOOTED);
    const select = async (label: string) => {
      await page.keyboard.press('Control+k'); await page.fill('#pal-in', '>' + label); await page.locator('#pal-list .pi').filter({ hasText: label }).first().click();
    };
    await select('Agents: every session');
    check('Agents opens through the palette with no Edwin runtime', await until(() => page.locator('body').getAttribute('data-view').then(v => v === 'agents'), 1500));
    await page.evaluate(() => window.__canvas.CMDS.push({ k: 'command', cmd: true, l: 'Unavailable palette action', run: async () => { throw new Error('Action no longer available'); } }));
    await select('Unavailable palette action');
    check('A rejected palette action tells the owner and does not escape as an unhandled rejection',
      await until(() => page.locator('#toast').textContent().then(s => s?.includes('Action no longer available')), 1500) && !errors.length, errors);
  } finally { await ctx.close(); }
});
