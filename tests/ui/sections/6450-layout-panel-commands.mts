import { check, section, shot } from '../shared.mts';
import { dpage, puts, settled } from '../daemon.mts';

await section('Sessions panel is local geometry, not a session launcher', async () => {
  const p = await dpage(true, { isolated: true });
  try {
    await p.evaluate(() => window.__canvas.openView('editor-layout', { kind: 'scratch', id: 'panel control' }));
    const layout = p.locator('#v-editor-layout'), panel = layout.getByRole('region', { name: 'Session panel' });
    const toggle = layout.getByRole('button', { name: 'Sessions', exact: true });
    const sockets: string[] = [];
    await settled(p);
    p.on('websocket', ws => { const path = new URL(ws.url()).pathname; if (path === '/acp' || path === '/pty') { const at = sockets.push(path) - 1; ws.once('framesent', f => { sockets[at] += ' ' + f.payload; }); } });
    const before = Date.now();
    await layout.locator('.layout-text textarea').first().focus();
    await p.keyboard.press('Control+c'); await p.keyboard.press('l'); await p.keyboard.press('p');
    await panel.getByText('No session selected.', { exact: false }).waitFor();
    const size = panel.getByRole('slider', { name: 'Panel height' });
    await size.focus(); await size.press('Home'); await size.press('ArrowRight');
    const fits = await panel.boundingBox();
    check('An Edwin command opens the bottom panel and the native slider adjusts its actual height', await size.inputValue() === '97' && !!fits && Math.abs(fits.height - 97) < 2);
    await panel.getByRole('button', { name: 'Add session…' }).click();
    await p.getByPlaceholder('Open session in panel').waitFor(); await p.keyboard.press('Escape');
    await toggle.click(); await panel.waitFor({ state: 'hidden' });
    check('Opening, browsing and hiding an empty panel attaches no session and saves no board', !sockets.length && !puts(before).some(e => e.r.frame().page() === p), JSON.stringify(sockets));
    await p.evaluate(() => window.__canvas.openView('graph')); await p.reload();
    await p.waitForFunction(() => window.__canvas?.BOOTED); await p.evaluate(() => window.__canvas.openView('editor-layout'));
    check('A closed panel stays closed across reload', await toggle.getAttribute('aria-expanded') === 'false');
    await toggle.click(); await size.waitFor();
    check('The device restores panel height', await size.inputValue() === '97');
    await shot(p, 'editor-layout-panel');
  } finally { await p.close(); }
});
