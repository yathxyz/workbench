import { dpage } from '../daemon.mts';
import { check, section, shot } from '../shared.mts';

await section('Layout tab commands use the live Edwin map', async () => {
  const p = await dpage(true, { isolated: true });
  try {
    const group = p.locator('#v-editor-layout .layout-group');
    const chosen = group.locator('[role=tab][aria-selected=true]');
    const open = (id: string) => p.evaluate(id => window.__canvas.openView('editor-layout', { kind: 'scratch', id }), id);
    await open('alpha'); await open('beta'); await open('alpha');
    check('Opening the same target selects its existing tab', await group.getByRole('tab').count() === 2 && await chosen.innerText() === 'alpha');
    await p.evaluate(() => { const L = window.L; L.call('define-key', [L.get('wb-editor-layout-map'), 'C-c n', L.intern('wb-layout-next-tab')]); });
    await p.keyboard.press('Control+c'); await p.keyboard.press('n');
    await chosen.filter({ hasText: 'beta' }).waitFor({ timeout: 5000 });
    check('A binding changed in Edwin selects the other Workbench tab', await chosen.innerText() === 'beta');
    await p.keyboard.press('Control+x'); await p.keyboard.press('t'); await p.keyboard.press('0');
    await chosen.filter({ hasText: 'alpha' }).waitFor({ timeout: 5000 });
    check('The Edwin close-tab sequence closes only the current tab and retires its empty scratch',
      await group.getByRole('tab').count() === 1 && await p.evaluate(() =>
        !window.Ed.E.buffers.some(b => b.name === '*scratch beta*') && window.Ed.E.buffers.some(b => b.name === '*scratch alpha*')));
    await p.getByRole('button', { name: 'Close tab', exact: true }).click();
    await group.getByText('No open tabs.', { exact: false }).waitFor();
    await p.getByRole('button', { name: 'New tab', exact: true }).click(); await group.locator('.edwin-frame').waitFor();
    check('The last tab may be closed and a fresh scratch opened without a board card', await group.getByRole('tab').count() === 1 && (await chosen.innerText()).startsWith('scratch-'));
    await shot(p, 'editor-layout-tabs');
  } finally { await p.close(); }
});
