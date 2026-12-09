import { dpage } from '../daemon.mts';
import { check, section } from '../shared.mts';

await section('A delayed wiki lookup belongs to its originating editor tab', async () => {
  const p = await dpage(true, { isolated: true });
  try {
    await p.waitForFunction(() => window.__perf?.frame?.online);
    const layout = p.locator('#v-editor-layout');
    const open = (id: string) => p.evaluate(id => window.__canvas.openView('editor-layout', { kind: 'scratch', id }), id);
    for (const action of ['select', 'close'] as const) {
      const keeper = 'Keep editing ' + action, origin = 'Link origin ' + action, title = 'Deferred wiki destination ' + action;
      await open(keeper); await open(origin);
      let answer!: () => void;
      const held = new Promise<void>(r => { answer = r; });
      await p.route('**/api/nodes?limit=20000', async route => {
        await held; await route.fulfill({ json: { nodes: [{ kind: 'file', title, id: title, path: 'superseded-link.md', line: 1 }] } });
      }, { times: 1 });
      const requested = p.waitForRequest('**/api/nodes?limit=20000');
      await p.evaluate(title => {
        window.__canvas.NOTES.at = 0;
        window.Ed.hooks.openPage!(title);
      }, title);
      await requested;
      try {
        if (action === 'select') await layout.getByRole('tab', { name: keeper, exact: true }).click();
        else await layout.getByRole('button', { name: 'Close tab', exact: true }).click();
        const tab = layout.getByRole('tab', { name: keeper, selected: true });
        await tab.waitFor();
        await p.waitForFunction(() => document.activeElement?.closest('.edwin-frame'));
        await p.keyboard.press('i');
        await p.keyboard.type('Still my draft');
      } finally { answer(); }
      await p.waitForFunction(title => window.__canvas.NOTES.rows.some((row: { title: string }) => row.title === title), title);
      const state = await p.evaluate(() => {
        const group = document.querySelector('#v-editor-layout .layout-group[data-active=true]')!;
        return { tab: group.querySelector('[aria-selected=true]')?.textContent,
          draft: window.Ed.E.frames.find(frame => group.contains(frame.root))?.buffer.text,
          focus: group.contains(document.activeElement) };
      });
      check(`${action}: the answered index lookup must not open another tab over the user's draft`,
        state.tab === keeper && state.draft?.includes('Still my draft') && state.focus, state);
    }
  } finally { await p.close(); }
});
