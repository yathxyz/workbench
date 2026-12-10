import fs from 'node:fs';
import path from 'node:path';
import { check, section } from '../shared.mts';
import { dpage, H, newTerm, settled } from '../daemon.mts';

await section('User focus during a delayed canvas jump', async () => {
  // The warm-camera case installs a clock, which applies to the whole context.
  const p = await dpage(true, { isolated: true });
  p.setDefaultTimeout(5000);
  const ids: string[] = [], files: string[] = [];
  const file = (name: string) => {
    const buf = `focus-intent-${name}.md`, f = path.join(H.notesDir, buf);
    fs.writeFileSync(f, 'a page for the delayed jump'); files.push(f);
    return buf;
  };
  const frame = (id: string) => p.locator(`.node[data-id="${id}"] .edwin-frame`);
  const frames = () => p.evaluate(() => new Promise<void>(r => requestAnimationFrame(() => requestAnimationFrame(() => r()))));
  const active = () => p.evaluate(() => ({ id: document.activeElement?.id, card: document.activeElement?.closest('.node')?.getAttribute('data-id') }));
  try {
    await p.bringToFront();
    await p.waitForFunction(() => window.__perf?.frame?.online);
    const term = await newTerm(p, 'Focus intent shell'); ids.push(term);
    const editor = await p.evaluate(buf => window.__canvas.addNode({
      kind: 'buffer', name: buf, buf, x: 90230, y: 90000, w: 240, h: 240,
    }).id, file('editor')); ids.push(editor);
    await p.evaluate(() => { window.__canvas.MOTION.slow = 0; });
    await p.evaluate(id => {
      const C = window.__canvas, n = C.S.nodes[id];
      C.moveTree(n, 90760 - n.x, 90000 - n.y);
    }, term);
    for (const action of ['terminal', 'edwin', 'toolbar', 'none'] as const) {
      const buf = file(action);
      const gate = await p.evaluateHandle(buf => {
        const C = window.__canvas;
        // The jump, rather than lazy loading at the previous landing, must start the open.
        Object.assign(C.S.cam, { x: 0, y: 0, z: 1 });
        C.applyCam();
        const Ed = window.Ed, open = Ed.sync.open;
        const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
        Ed.sync.open = (id, opts) => id !== buf ? open(id, opts) : (started.resolve(), finish.promise.then(() => open(id, opts)));
        return {
          started: Promise.race([started.promise, new Promise((_, reject) => setTimeout(() => reject(new Error('Jump did not start opening its page')), 4000))]),
          release() { finish.resolve(); Ed.sync.open = open; },
        };
      }, buf);
      let late: string | undefined;
      try {
        const id: string = await p.evaluate(buf => window.__canvas.addNode({
          kind: 'buffer', name: buf, buf, x: 90530, y: 90000, w: 175, h: 240,
        }).id, buf);
        late = id;
        const jump = () => p.evaluate(id => window.__canvas.openView('canvas', { kind: 'page', id, pos: 9 }), id);
        await jump();
        await gate.evaluate(g => g.started);
        await frames();
        const root = await active();
        if (action === 'terminal') await p.locator(`.node[data-id="${term}"] .xterm-screen`).click();
        if (action === 'edwin') await frame(editor).click();
        if (action === 'toolbar') await p.locator('#toggle-tree').click();
        if (action === 'none') await p.locator('#toggle-tree').focus(); // an automatic focus change is not a user choice
        const choice = await active();
        await p.locator('#viewport').focus(); // returning to the origin does not undo a newer user choice
        const returned = await active();
        await gate.evaluate(g => g.release());
        const opened = await p.evaluate(async id => (await window.__canvas.frWhenBuf(window.__canvas.S.nodes[id]))?.id, late);
        await frames();
        const after = await active();
        const point = await p.evaluate(id => window.__canvas.pagePoint(window.__canvas.S.nodes[id]), late);
        const moved = action === 'terminal' ? choice.card === term : action === 'edwin' ? choice.card === editor : choice.id === 'toggle-tree';
        check(action === 'none' ? 'Automatic focus changes do not cancel a delayed jump to Edwin'
          : `${action} supersedes a pending page jump even after focus returns to Canvas`,
        root.id === 'viewport' && returned.id === 'viewport' && opened === buf && moved &&
          (action === 'none' ? after.card === late && point === 9 : after.id === 'viewport' && point !== 9),
        { root, choice, returned, after, opened, point });
        if (action === 'toolbar') await p.locator('#toggle-tree').click();
        if (action === 'none') {
          // With the replica warm, hold the camera phase instead.
          await p.clock.install();
          await p.evaluate(() => { window.__canvas.MOTION.slow = 60_000; });
          await p.evaluate(id => window.__canvas.live[id].frame!.setPoint(0), late);
          await p.locator('#viewport').focus();
          await jump();
          await p.keyboard.press('Tab'); await p.locator('#viewport').focus();
          await p.clock.fastForward(61_000); await frames();
          const landed = await active();
          const warmPoint = await p.evaluate(id => window.__canvas.pagePoint(window.__canvas.S.nodes[id]), late);
          check('Tab supersedes a page jump before the camera lands', landed.id === 'viewport' && warmPoint === 0, { landed, warmPoint });
        }
      } catch (e) {
        check(`Focus fixture: ${action}`, false, String(e));
      } finally {
        await gate.evaluate(g => g.release()); await gate.dispose();
        if (late) await p.evaluate(id => window.__canvas.removeNode(id), late);
      }
    }
  } finally {
    try { await p.evaluate(ids => { for (const id of ids) window.__canvas.removeNode(id); }, ids); await settled(p); }
    finally { await p.close(); for (const f of files) fs.rmSync(f, { force: true }); }
  }
});
