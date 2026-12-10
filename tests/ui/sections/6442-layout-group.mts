import { check, section, shot } from '../shared.mts';
import { dpage, puts, settled } from '../daemon.mts';

await section('Editor layout is a peer view with a local sidebar', async () => {
  const p = await dpage(true, { isolated: true });
  try {
    await settled(p);
    await p.locator('#view-name').click();
    await p.locator('#pal-list .pi').filter({ hasText: 'Editor layout' }).click();
    const pane = p.locator('#v-editor-layout');
    await pane.locator('.layout-text.edwin-frame').waitFor();
    await p.evaluate(() => window.__canvas.openView('editor-layout', { kind: 'scratch', id: 'group test' }));
    const frame = pane.locator('.layout-text.edwin-frame');
    await frame.locator('textarea').first().focus();
    await p.keyboard.press('Control+c'); await p.keyboard.press('l'); await p.keyboard.press('s');
    await pane.locator('.layout-sidebar').waitFor({ state: 'hidden', timeout: 5000 });
    const before = Date.now();
    await pane.getByRole('button', { name: 'Files', exact: true }).click();
    const width = pane.getByRole('slider', { name: 'Sidebar width' });
    await width.focus(); await width.press('End');
    await p.evaluate(() => window.__canvas.openView('graph'));
    await p.reload(); await p.waitForFunction(() => window.__canvas?.BOOTED);
    await p.evaluate(() => window.__canvas.openView('editor-layout'));
    check('Keyboard command and native controls use the same local sidebar settings after reload', await width.inputValue() === '600' && await pane.locator('.layout-sidebar').isVisible());
    check('Changing layout geometry does not save the board', !puts(before).some(e => e.r.frame().page() === p));
    await shot(p, 'editor-layout-files');
  } finally { await p.close(); }
});
