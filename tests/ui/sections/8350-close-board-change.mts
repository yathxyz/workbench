import type { Page } from 'playwright-core';
import { check, section, sleep, until } from '../shared.mts';
import { boardFile, dpage, newDaemonContext, settled, tidied, ORIGIN } from '../daemon.mts';

// N97: a change made on the board just before its tab is closed.
await section('Closing a tab right after a change on the board', async () => {
  const keeper = await dpage(true, { isolated: true });
  await until(() => keeper.evaluate(() => Object.values<BoardNode>(window.__canvas.S.nodes).every(n => n.kind !== 'buffer' || n.buf)), 30000); await settled(keeper);
  const id = await keeper.evaluate(() => window.__canvas.addNode({ kind: 'sketch', name: 'n97-card', x: 29000, y: 21000, w: 300, h: 220 }).id);
  await settled(keeper);
  const x = () => boardFile()!.nodes[id].x;
  // A tab with the card in view, the way it asks before closing, and a drag of the card by its header.
  const tab = async () => {
    // A context of its own: closing a page that owns its context never lets the page ask.
    const context = await newDaemonContext(), p = await context.newPage(); let asked = 0, saves = 0;
    p.on('request', r => { if (r.method() === 'PUT' && r.url() === ORIGIN + '/api/board') saves++; });
    await p.goto(ORIGIN + '/'); await until(() => p.evaluate(() => window.__canvas?.BOOTED));
    p.on('dialog', d => { asked++; void d.accept(); });
    await until(() => p.evaluate(() => window.__perf?.frame?.online), 30000); await settled(p);
    await p.evaluate(id => window.__canvas.jumpNode(window.__canvas.S.nodes[id], 1), id); await sleep(700);
    const drag = async (dx: number) => {
      const box = (await p.locator(`.node[data-id="${id}"] .hdr`).boundingBox())!, from = { x: box.x + 60, y: box.y + box.height / 2 };
      await p.mouse.move(from.x, from.y); await p.mouse.down(); await p.mouse.move(from.x + dx, from.y, { steps: 4 }); await p.mouse.up();
      return p.evaluate(id => window.__canvas.S.nodes[id].x, id);
    };
    const close = async () => { const closed = p.waitForEvent('close'); await p.close({ runBeforeUnload: true }); await closed; await sleep(2000); await context.close(); return asked; };
    return { p, drag, close, saves: () => saves };
  };
  try {
    { const t = await tab(), to = await t.drag(120); await settled(t.p); const asked = await t.close();
      check('N97: a move already saved is on the board, and closing asks nothing', x() === to && !asked, JSON.stringify({ x: x(), to, asked })); }
    { const t = await tab(), was = x(), to = await t.drag(120), t0 = Date.now(), n = t.saves(), asked = await t.close();
      check('N97: a card moved just before closing is where it was put, or closing asks first', to !== was && (x() === to || asked > 0), JSON.stringify({ was, to, 'board file': x(), asked, 'saves sent since': t.saves() - n, 'closed within ms': Date.now() - t0 - 2000 })); }
    { const t = await tab();
      // The change and the hiding are one step of the page's script, so the pause of half a second cannot end in between.
      const sent = await t.p.evaluate(id => {
        const { S, SAVE, dirty } = window.__canvas, to = S.nodes[id].x += 60; dirty(); const before = SAVE.busy;
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' }); document.dispatchEvent(new Event('visibilitychange'));
        const after = SAVE.busy; Reflect.deleteProperty(document, 'visibilityState'); return { to, before, after };
      }, id);
      await settled(t.p); const asked = await t.close();
      check('N97: a change is sent at once when the page is hidden, and hiding it asks nothing', !sent.before && sent.after && x() === sent.to && !asked, JSON.stringify({ sent, x: x(), asked })); }
    { const t = await tab(), was = x(); let held = 0;
      // The first save reaches the server; its answer takes its time.
      await t.p.route('**/api/board', async r => { if (r.request().method() !== 'PUT') return r.continue(); held++; const answer = await r.fetch(); await sleep(6000); await r.fulfill({ response: answer }).catch(() => {}); });
      const first = await t.drag(60); await until(() => held); await until(() => x() === first);
      const second = await t.drag(60); await sleep(1000);
      const state = await t.p.evaluate(() => { const { busy, pending, again } = window.__canvas.SAVE as unknown as Record<string, unknown>; return { busy, pending, again }; });
      const asked = await t.close();
      check('N97: so is one moved while the save before it is unanswered, a second after the move', first !== was && second !== first && (x() === second || asked > 0), JSON.stringify({ was, first, second, 'board file': x(), asked, state })); }
    { const t = await tab(), was = x(); let held = 0;
      await t.p.route('**/api/board', async r => { if (r.request().method() !== 'PUT') return r.continue(); held++; const answer = await r.fetch(); await sleep(6000); await r.fulfill({ response: answer }).catch(() => {}); });
      const put = (x: number) => t.p.evaluate(({ id, x }) => { window.__canvas.S.nodes[id].x = x; window.__canvas.dirty(); }, { id, x });
      await put(was + 60); await until(() => held); await until(() => x() === was + 60);
      await put(was); await sleep(1000); const asked = await t.close();
      check('N97: a change taken back while its save is unanswered is taken back on the board too, or closing asks first', x() === was || asked > 0, JSON.stringify({ was, 'board file': x(), asked })); }
    { const t = await tab(); let asked = 0; t.p.on('dialog', () => asked++);
      // The program loads the page again (a new editor image) while the board cannot be saved.
      await t.p.route('**/api/board', r => r.request().method() === 'PUT' ? r.abort() : r.continue());
      const to = await t.drag(60); await until(() => t.p.evaluate(() => window.__canvas.SAVE.err > 0));
      await t.p.evaluate(() => { document.body.dataset.n97 = 'old'; (window.Ed.sync as unknown as { emit(event: string): void }).emit('epoch'); });
      await sleep(2500); const stayed = await t.p.evaluate(() => document.body.dataset.n97 === 'old');
      await t.p.unroute('**/api/board');
      const again = await until(() => t.p.evaluate(() => document.body.dataset.n97 !== 'old' && window.__canvas?.BOOTED), 30000);
      check('N97: a reload by the program waits until the board is saved, and asks nothing', stayed && again && !asked && x() === to, JSON.stringify({ stayed, again, asked, to, 'board file': x() }));
      await t.close(); }
    { const t = await tab(); let asked = 0; t.p.on('dialog', () => asked++);
      // The same while the board is saved and a label is being typed.
      const shape = await t.p.evaluate(() => { const C = window.__canvas, s = C.addShape({ type: 'rect', x: 29400, y: 21000, w: 200, h: 100 }); return s.id; }); await settled(t.p);
      await t.p.evaluate(id => { window.L.call('wb-shape-edit-text', [id]); }, shape); await t.p.locator('textarea.text-edit').waitFor(); await t.p.keyboard.type('Typed before the reload');
      await t.p.evaluate(() => { document.body.dataset.n97 = 'old'; (window.Ed.sync as unknown as { emit(event: string): void }).emit('epoch'); });
      await sleep(2500); const stayed = await t.p.evaluate(() => document.body.dataset.n97 === 'old');
      if (stayed) await t.p.keyboard.press('Escape');
      const again = await until(() => t.p.evaluate(() => document.body.dataset.n97 !== 'old' && window.__canvas?.BOOTED), 30000);
      const label = boardFile()!.shapes!.find(s => s.id === shape)?.text;
      check('N97: it waits too while a label is being typed', stayed && again && !asked && label === 'Typed before the reload', JSON.stringify({ stayed, again, asked, label }));
      await settled(t.p); await t.p.evaluate(id => { const C = window.__canvas; C.S.shapes = C.S.shapes.filter((s: Shape) => s.id !== id); C.dirty(); }, shape); await settled(t.p); await t.close(); }
    { const t = await tab();
      // A page's file is renamed while the board cannot be saved.
      const page = await t.p.evaluate(() => window.__canvas.addNode({ kind: 'buffer', name: 'n97-page', x: 29000, y: 21400, w: 300, h: 220, text: 'renamed later' }).id);
      const bufOf = () => t.p.evaluate(id => (window.__canvas.S.nodes[id] as PageNode).buf || null, page), from = await until(bufOf) as string; await settled(t.p);
      await t.p.evaluate(id => window.__canvas.jumpNode(window.__canvas.S.nodes[id], 1), page); await until(() => t.p.evaluate(id => !!window.__canvas.live[id]?.frame, page));
      await t.p.route('**/api/board', r => r.request().method() === 'PUT' ? r.abort() : r.continue());
      // Asked in the step in which the card has the new name: another tab that follows the rename saves it half a second later.
      const to = from.replace('n97-page', 'n97-page-renamed'), at = await t.p.evaluate(async ({ page, from, to }) => {
        const { S, SAVE } = window.__canvas, n = S.nodes[page] as PageNode, r = window.Ed.sync.call({ cmd: 'rename-file', args: [from, to], ctx: {} });
        for (const end = Date.now() + 40000; n.buf !== to && Date.now() < end;) await new Promise(go => setTimeout(go, 0));
        const e = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(e);
        return { now: n.buf, saved: (JSON.parse(SAVE.lastJson!).nodes[page] as PageNode).buf, asks: e.defaultPrevented, error: (await r).error };
      }, { page, from, to });
      check('N97: closing asks when a page\'s file was renamed and the board does not have the new name yet', !at.error && at.now === to && at.saved === from && at.asks, JSON.stringify(at));
      await t.p.unroute('**/api/board'); await settled(t.p); await t.p.evaluate(id => window.__canvas.removeNode(id), page); await settled(t.p); await t.close(); }
    { const t = await tab(); await t.p.route('**/api/board', r => r.request().method() === 'PUT' ? r.abort() : r.continue());
      await t.drag(60); await until(() => t.p.evaluate(() => window.__canvas.SAVE.err > 0)); const asked = await t.close();
      check('N97: closing asks once a save has failed', asked === 1, asked); }
  } finally {
    await until(async () => keeper.evaluate(({ id, x }) => window.__canvas.S.nodes[id].x === x, { id, x: x() }));
    await keeper.evaluate(id => window.__canvas.removeNode(id), id); await tidied(keeper); await keeper.close();
  }
});
