import fs from 'node:fs';
import path from 'node:path';
import { check, section } from '../shared.mts';
import { dpage, H, newTerm, settled } from '../daemon.mts';

await section('View focus', async () => {
  const p = await dpage();
  p.setDefaultTimeout(5000);
  const ids: string[] = [], files: string[] = [];
  try {
    await p.bringToFront();
    // Sample at send, not when CDP later notifies Node. Otherwise the visible
    // Backspace can arrive after the cutoff, or a leaked Graph key after the check.
    const sent = await p.evaluateHandle(() => {
      const input: string[] = [], send = WebSocket.prototype.send;
      WebSocket.prototype.send = function (data) {
        send.call(this, data);
        if (typeof data !== 'string' || !new URL(this.url).pathname.endsWith('/pty')) return;
        const m = JSON.parse(data); if (m.t === 'in') input.push(m.d);
      };
      return input;
    });
    const term = await newTerm(p, 'View focus shell'); ids.push(term);
    const focusShell = () => p.evaluate(id => window.__canvas.typeInto(window.__canvas.S.nodes[id]), term);
    await focusShell();
    const entry = p.locator(`.node[data-id="${term}"] .xterm-helper-textarea`);
    await p.waitForFunction(id => document.activeElement?.closest('.node')?.getAttribute('data-id') === id &&
      document.activeElement.classList.contains('xterm-helper-textarea'), term);
    // Verify that the real terminal sends input before switching. Neither key submits a command.
    await sent.evaluate(a => a.splice(0));
    await p.keyboard.press('x'); await p.keyboard.press('Backspace');
    const visible = await sent.evaluate(a => a.splice(0));
    check('Focused canvas shell is sending input before view navigation', visible.join('') === 'x\x7f', visible);
    await p.evaluate(() => window.__canvas.openView('graph'));
    await p.keyboard.press('z');
    const graph = await p.evaluate(() => ({
      viewportInert: document.querySelector<HTMLElement>('#viewport')!.inert,
      destination: !!document.activeElement?.closest('#v-graph'),
    }));
    const input = await sent.jsonValue();
    check('Programmatic Graph navigation keeps the covered shell from receiving keys and focuses Graph',
      graph.viewportInert && graph.destination && !input.length, { ...graph, input: input.slice() });
    await p.keyboard.press('Tab');
    check('Tab from Graph reaches a visible Graph control', await p.locator('#g-q').evaluate(e => document.activeElement === e));
    await p.evaluate(() => window.__canvas.openView('canvas'));
    await focusShell();
    await p.waitForFunction(id => document.activeElement?.closest('.node')?.getAttribute('data-id') === id, term);
    await p.keyboard.press('Control+Space');
    await sent.evaluate(a => a.splice(0));
    await p.evaluate(() => window.__canvas.openView('graph'));
    await p.keyboard.press('Control+Space');
    const afterLeader = await sent.jsonValue();
    check('An open leader menu cannot send its pass-through key to the covered shell', !afterLeader.length, afterLeader);

    const artifact = await p.evaluate(async () => (await window.__canvas.newArtifact('Focus artifact', '<button>Example</button>', {})).id);
    ids.push(artifact);
    await p.evaluate(id => window.__canvas.openView('artifact', { kind: 'artifact', id }), artifact);
    await p.keyboard.press('Control+Space');
    check('Artifact navigation focuses its visible pane and the leader stays accessible', await p.evaluate(() =>
      !!document.activeElement?.closest('.artifact-view') && !document.querySelector<HTMLElement>('#which-key')!.hidden));
    await p.keyboard.press('Escape');
    await p.evaluate(() => window.__canvas.openView('canvas'));
    await p.waitForFunction(() => window.__perf?.frame?.online);
    for (const retarget of [false, true]) {
      const buf = `focus-delayed-${retarget}.md`, file = path.join(H.notesDir, buf);
      fs.writeFileSync(file, 'a page for the delayed jump'); files.push(file);
      const late = await p.evaluate(buf => {
        const C = window.__canvas;
        // The previous jump can leave the camera here. Start outside the preload area
        // so lazy frame loading cannot open this page before the gate is armed.
        Object.assign(C.S.cam, { x: 0, y: 0, z: 1 });
        C.applyCam();
        return C.addNode({ kind: 'buffer', name: buf, buf, x: 90000, y: 90000, w: 440, h: 320 }).id;
      }, buf);
      ids.push(late);
      const state = await p.evaluate(async ({ late, term, buf, retarget }) => {
        const C = window.__canvas, Ed = window.Ed, open = Ed.sync.open;
        const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
        const frames = () => new Promise<void>(r => requestAnimationFrame(() => requestAnimationFrame(() => r())));
        Ed.sync.open = (id, opts) => id !== buf ? open(id, opts) : (started.resolve(), finish.promise.then(() => open(id, opts)));
        const oldMotion = C.MOTION.slow;
        try {
          C.MOTION.slow = 0;
          await C.openView('canvas', { kind: 'page', id: late, pos: 9 });
          await Promise.race([started.promise, new Promise((_, reject) => setTimeout(() => reject(new Error('Jump did not start opening its page')), 3000))]);
          await frames(); // camera landed and the jump is waiting for the real replica
          if (retarget) await C.openView('canvas', { kind: 'node', id: term });
          else await C.openView('graph');
          finish.resolve();
          const b = await C.frWhenBuf(C.S.nodes[late]);
          await frames();
          return { opened: b?.id, view: document.body.dataset.view, selected: C.activeId,
            focused: document.activeElement?.closest('.node')?.getAttribute('data-id'), point: b?.pt };
        } finally { finish.resolve(); Ed.sync.open = open; C.MOTION.slow = oldMotion; }
      }, { late, term, buf, retarget });
      check(retarget ? 'Retargeting Canvas cancels the previous delayed page focus' : 'A delayed Canvas jump cannot move the point or reclaim focus from Graph',
        state.opened === buf && state.focused !== late && state.point !== 9 && (retarget ? state.selected === term : state.view === 'graph'), state);
      await p.evaluate(() => window.__canvas.openView('canvas'));
    }
    await focusShell(); await entry.evaluate(e => { if (document.activeElement !== e) throw new Error('Canvas shell did not regain keyboard access'); });
  } finally {
    try { await p.evaluate(ids => { for (const id of ids) window.__canvas.removeNode(id); }, ids); await settled(p); }
    finally { await p.close(); for (const file of files) fs.rmSync(file, { force: true }); }
  }
});
