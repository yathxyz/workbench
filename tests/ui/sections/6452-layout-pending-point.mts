import fs from 'node:fs';
import path from 'node:path';
import { dpage, H } from '../daemon.mts';
import { check, section } from '../shared.mts';

await section('A pending file destination survives splitting and parking before its frame opens', async () => {
  const p = await dpage(true, { isolated: true }); p.setDefaultTimeout(6000);
  const folder = fs.mkdtempSync(path.join(H.notesDir, 'layout-pending-point-'));
  const file = (name: string) => `${path.basename(folder)}/${name}.md`;
  const slow = file('slow'), other = file('other');
  const lines = Array.from({ length: 60 }, (_, i) => `Entry ${i + 1}\n`);
  const line = 50, expected = lines.slice(0, line - 1).join('').length;
  const selector = '#v-editor-layout .layout-groups .layout-group';
  const left = p.locator(selector).nth(0), right = p.locator(selector).nth(1);
  const activeFrame = '.layout-tab-panel:not([hidden]) .edwin-frame';
  const point = (index: number) => p.evaluate(({ selector, index, activeFrame }) => {
    const group = document.querySelectorAll(selector)[index];
    const f = window.Ed.E.frames.find(f => f.root === group.querySelector(activeFrame));
    return f && { id: f.buffer.id, pos: f.point() };
  }, { selector, index, activeFrame });
  try {
    fs.writeFileSync(path.join(H.notesDir, slow), lines.join(''));
    fs.writeFileSync(path.join(H.notesDir, other), 'A different file\n');
    await p.bringToFront();
    await p.waitForFunction(() => window.__perf?.frame?.online);
    const gate = await p.evaluateHandle(({ slow, line }) => {
      const sync = window.Ed.sync, call = sync.call, hold = Promise.withResolvers<void>();
      const gate = { held: 0, release() { sync.call = call; hold.resolve(); } };
      sync.call = async req => {
        const result = await call(req);
        if (req.cmd === 'visit-id' && req.args[0] === slow && result.value?.buf === slow) {
          ++gate.held;
          await hold.promise;
        }
        return result;
      };
      void window.__canvas.openView('editor-layout', { kind: 'file', path: slow, line });
      return gate;
    }, { slow, line });
    try {
      await p.waitForFunction(gate => gate.held === 1, gate);
      await p.locator('#v-editor-layout').getByRole('button', { name: 'Split right', exact: true }).click();
      await p.waitForFunction(gate => gate.held === 2, gate);
      check('Both groups are waiting for real visits to the linked file, with neither frame initialized',
        await left.getByText('Opening…', { exact: true }).isVisible() && await right.getByText('Opening…', { exact: true }).isVisible() &&
        await left.locator(activeFrame).count() === 0 && await right.locator(activeFrame).count() === 0);

      await p.evaluate(other => window.__canvas.openView('editor-layout', { kind: 'file', path: other }), other);
      await left.getByRole('tab', { name: other, selected: true }).waitFor();
      await gate.evaluate(g => g.release());
      await right.locator(activeFrame).waitFor();
      const clone = await point(1), afterStaleOpen = await point(0);
      check('The split frame lands at the pending line', clone?.id === slow && clone.pos === expected, { expected, clone });
      check('The stale original visit leaves the replacement in the left group',
        afterStaleOpen?.id === other && await left.locator('.edwin-frame').count() === 1, afterStaleOpen);

      await left.getByRole('tab', { name: slow, exact: true }).click();
      await left.locator(activeFrame).waitFor();
      const resumed = await point(0);
      check('Selecting the parked tab lands at the still-pending line', resumed?.id === slow && resumed.pos === expected, { expected, resumed });
    } finally { await gate.evaluate(g => g.release()); await gate.dispose(); }
  } finally { await p.close(); fs.rmSync(folder, { recursive: true, force: true }); }
});
