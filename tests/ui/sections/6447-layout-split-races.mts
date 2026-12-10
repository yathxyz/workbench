import fs from 'node:fs';
import path from 'node:path';
import { dpage, H } from '../daemon.mts';
import { check, section } from '../shared.mts';

await section('A delayed split restore cannot replace a newer group’s editor or take its focus', async () => {
  const p = await dpage(true, { isolated: true }); p.setDefaultTimeout(6000);
  const folder = fs.mkdtempSync(path.join(H.notesDir, 'layout-split-race-'));
  const file = (name: string) => path.join(path.basename(folder), name + '.md');
  const restored = file('restored'), current = file('current'), newer = file('newer');
  const selector = '#v-editor-layout .layout-groups .layout-group';
  const groups = p.locator(selector), left = groups.nth(0), right = groups.nth(1);
  const button = (name: string) => p.locator('#v-editor-layout').getByRole('button', { name, exact: true });
  const open = (file: string) => p.evaluate(file => window.__canvas.openView('editor-layout', { kind: 'file', path: file, line: 2 }), file);
  try {
    for (const id of [restored, current, newer]) fs.writeFileSync(path.join(H.notesDir, id), 'First line\nSecond line\n');
    await p.bringToFront();
    await p.waitForFunction(() => window.__perf?.frame?.online);
    await open(current);
    await button('Split right').click();
    await right.locator('.edwin-frame').waitFor();
    // Persist from the normal UI, then leave so the next layout entry can be gated before it starts restoring.
    await open(restored);
    await left.getByRole('tab', { name: restored, selected: true }).waitFor();
    await p.evaluate(() => window.__canvas.openView('canvas'));
    await p.reload();
    await p.waitForFunction(() => window.__canvas?.BOOTED && window.__perf?.frame?.online && document.body.dataset.view === 'canvas');

    const gate = await p.evaluateHandle(file => {
      const sync = window.Ed.sync, call = sync.call;
      const hold = Promise.withResolvers<void>();
      const gate = { answer: undefined as string | null | undefined, release() { sync.call = call; hold.resolve(); } };
      // Hold the real /edit visit-id reply at the browser, after edwind has answered but before frame creation.
      sync.call = async req => {
        const result = await call(req);
        if (req.cmd === 'visit-id' && req.args[0] === file) {
          gate.answer = result.error ? null : result.value?.buf ?? null;
          await hold.promise;
        }
        return result;
      };
      return gate;
    }, restored);
    try {
      await p.evaluate(() => window.__canvas.openView('editor-layout'));
      await p.waitForFunction(gate => gate.answer !== undefined, gate);
      await left.getByText('Opening…', { exact: true }).waitFor();
      check('The restored file has a real visit reply held while its group still has no frame',
        await gate.evaluate(g => g.answer) === restored && await left.locator('.edwin-frame').count() === 0);
      await right.getByRole('tab', { name: current, selected: true }).click();
      await open(newer);
      const rightInput = right.locator('.edwin-frame textarea');
      await p.waitForFunction(selector => {
        const right = document.querySelectorAll(selector)[1];
        return right?.getAttribute('data-active') === 'true' && document.activeElement?.closest('.edwin-frame')?.closest('.layout-group') === right;
      }, selector);
      const focus = await rightInput.elementHandle();
      check('The new right-hand editor has focus before the pending restore is released',
        await focus.evaluate(el => document.activeElement === el) && await right.getByRole('tab', { name: newer, selected: true }).count() === 1 &&
        await left.locator('.edwin-frame').count() === 0);
      await gate.evaluate(g => g.release());
      // Wait until the released frame is actually mounted and rendered, not merely until the reply is delivered.
      await left.locator('.edwin-frame .ln').filter({ hasText: 'Second line' }).waitFor();
      const landing = await p.evaluate(selector => Array.from(document.querySelectorAll(selector), group => {
        const frames = window.Ed.E.frames.filter(f => f.root.isConnected && f.root.closest('.layout-group') === group);
        return { frames: frames.map(f => ({ file: f.buffer.id, pos: f.point() })), active: group.getAttribute('data-active') === 'true' };
      }), selector);
      check('The delayed buffer renders only in its original group and leaves the newer editor focused',
        landing.length === 2 && landing[0].frames.length === 1 && landing[0].frames[0].file === restored && landing[0].frames[0].pos === 11 &&
        landing[1].frames.length === 1 && landing[1].frames[0].file === newer && landing[1].frames[0].pos === 11 &&
        !landing[0].active && landing[1].active && await focus.evaluate(el => document.activeElement === el), landing);
    } finally { await gate.evaluate(g => g.release()); await gate.dispose(); }
  } finally { await p.close(); fs.rmSync(folder, { recursive: true, force: true }); }
});
