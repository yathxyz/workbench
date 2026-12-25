import fs from 'node:fs';
import path from 'node:path';
import type { Route } from 'playwright-core';
import { check, needsEarlier, section, sleep, until } from '../shared.mts';
import { H, api, barOf, boardFile, ctx, dpage, pageText, settled } from '../daemon.mts';

needsEarlier('a board that an earlier section saved');   // a second tab on a brand-new board can get the conflict bar

// N84: each tab moves a new page's text to its file. The tab whose save comes second must not take its own move for a rival change.
await section('two tabs, one new page', async () => {
  const A = await dpage(), B = await dpage();
  for (const p of [A, B]) await until(() => p.evaluate(() => window.__perf?.frame?.online), 30000);
  await settled(A); await settled(B);
  check('N84: two tabs that open the board one after the other are both saved, without a conflict bar', (await barOf(A)).hidden && (await barOf(B)).hidden, JSON.stringify([await barOf(A), await barOf(B)]));
  const others = ctx.pages().filter(p => p !== A && p !== B);   // the suite's own tab moves the page as well
  const bufOf = (p: typeof A, id: string) => until(() => p.evaluate((id: string) => window.__canvas.S.nodes[id]?.buf || null, id), 15000);

  // Saves the page without a file, as an importer or an older tab does. A's save waits until B's is on its way, and every other tab's until A's has landed.
  const clash = async (id: string, y: number, extra?: string) => {
    let refused = 0;
    const asked = Promise.withResolvers<void>(), landed = Promise.withResolvers<void>();
    const saved = (r: Route): { buf?: string } | null => r.request().method() === 'PUT' && r.request().postDataJSON().nodes?.[id] || null;
    await A.route('**/api/board', async r => {
      if (!saved(r)?.buf) return r.continue();
      await asked.promise;
      const res = await r.fetch();
      await r.fulfill({ response: res });
      if (res.status() === 204) landed.resolve();
    });
    await B.route('**/api/board', async r => {
      if (!saved(r)) return r.continue();
      asked.resolve();
      await landed.promise;
      const res = await r.fetch();
      if (res.status() === 412) refused++;
      await r.fulfill({ response: res });
    });
    for (const p of others) await p.route('**/api/board', async r => { if (saved(r)) await landed.promise; await r.continue(); });
    if (extra) await B.evaluate(({ id, extra }) => {
      const C = window.__canvas, wait = setInterval(() => {
        if (!C.S.nodes[id]) return;
        clearInterval(wait);
        C.addNode({ kind: 'frame', name: extra, shape: 'box', mode: 'free', x: 16000, y: 15000, w: 300, h: 200 });
      }, 5);
    }, { id, extra });
    const now = await api('/api/board'), board: Board = await now.json();
    board.nodes[id] = { id, kind: 'buffer', name: id, x: 14000, y, w: 480, h: 340, text: 'first line' } as BoardNode;
    const put = await api('/api/board', { method: 'PUT', headers: { 'Content-Type': 'application/json', 'If-Match': now.headers.get('etag')! }, body: JSON.stringify(board) });
    if (put.status !== 204) throw new Error('the new page was not saved: ' + put.status);
    const bufs = [await bufOf(A, id), await bufOf(B, id)];
    await until(() => refused > 0, 15000);
    return { bufs, refused };
  };

  const free = async () => { for (const p of [A, B, ...others]) await p.unroute('**/api/board'); };

  const id = 'n84-page', met = await clash(id, 14000);
  const clean = await until(() => B.evaluate(() => { const C = window.__canvas; return !C.SAVE.paused && !C.SAVE.busy && !C.unsaved(); }), 8000);
  check('N84: a tab whose save of the same new page came second shows no conflict bar and has nothing unsaved',
    met.refused > 0 && !!clean && (await barOf(B)).key !== 'conflict' && met.bufs[0] === `notes/${id}.md` && met.bufs[1] === met.bufs[0], JSON.stringify({ met, clean, bar: await barOf(B) }));

  await B.bringToFront();
  await B.evaluate((id: string) => { const C = window.__canvas; C.jumpNode(C.S.nodes[id], 1); }, id); await sleep(700);
  await B.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await B.keyboard.press('Enter');
  await until(() => B.evaluate((id: string) => !!window.__canvas.live[id]?.frame, id), 8000);
  await sleep(300);
  await B.keyboard.press('Shift+G'); await B.keyboard.press('Shift+A'); await B.keyboard.type(' typed in B');
  const typed = await until(async () => await pageText(A, id) === 'first line typed in B' && await pageText(B, id) === 'first line typed in B', 8000);
  const file = path.join(H.notesDir, `notes/${id}.md`);
  const onDisk = await until(() => fs.readFileSync(file, 'utf8').includes('first line typed in B'), 10000);
  check('N84: typing in that tab reaches the page in both tabs and its file', !!typed && !!onDisk,
    JSON.stringify({ a: await pageText(A, id), b: await pageText(B, id), file: fs.readFileSync(file, 'utf8') }));
  await B.keyboard.press('Escape');
  await settled(A); await settled(B);
  await free();

  // The other tab's save lands before that tab has moved the page: here an outside save that leaves the page without a file.
  const saves = async (change: (b: Board) => void) => {
    const now = await api('/api/board'), board: Board = await now.json(); change(board);
    const put = await api('/api/board', { method: 'PUT', headers: { 'Content-Type': 'application/json', 'If-Match': now.headers.get('etag')! }, body: JSON.stringify(board) });
    if (put.status !== 204) throw new Error('the outside save was refused: ' + put.status);
  };
  const early = async (page: string, y: number, change: (b: Board) => void) => {
    const moved = (r: Route): boolean => r.request().method() === 'PUT' && !!r.request().postDataJSON().nodes?.[page]?.buf;
    const ready = Promise.withResolvers<void>(), other = Promise.withResolvers<void>(), done = Promise.withResolvers<void>();
    let refused = 0;
    await B.route('**/api/board', async r => {
      if (!moved(r)) return r.continue();
      ready.resolve(); await other.promise;
      const res = await r.fetch();
      if (res.status() === 412) refused++;
      await r.fulfill({ response: res });
    });
    for (const p of [A, ...others]) await p.route('**/api/board', async r => { if (moved(r)) await done.promise; await r.continue(); });
    await saves(b => { b.nodes[page] = { id: page, kind: 'buffer', name: page, x: 14000, y, w: 480, h: 340, text: 'not moved yet' } as BoardNode; });
    await ready.promise;
    await saves(change);
    other.resolve();
    await until(async () => refused > 0 && (await barOf(B)).key === 'conflict' || (boardFile()!.nodes[page] as PageNode).buf, 8000);
    const facts = { refused, bar: await barOf(B), here: await B.evaluate(id => { const n = window.__canvas.S.nodes[id] as PageNode; return { name: n.name, buf: n.buf }; }, page), served: (boardFile()!.nodes[page] as PageNode).buf };
    if (!facts.bar.hidden && facts.bar.key === 'conflict') await B.click('#bar .acts button:text-is("Overwrite with this tab")');
    await settled(B); done.resolve(); await settled(A);
    await free();
    return facts;
  };
  const first = await early('n84-early', 15200, b => { b.nodes[id].name = 'n84-named-outside'; });
  check('N84: a tab that moved the page before the other tab did takes that tab\'s board without the conflict bar, and the page keeps its one file',
    first.refused > 0 && first.served === 'notes/n84-early.md' && first.bar.key !== 'conflict' && await B.evaluate(id => window.__canvas.S.nodes[id].name === 'n84-named-outside', id), JSON.stringify(first));
  const named = await early('n84-named', 15800, b => { b.nodes['n84-named'].name = 'n84-another-name'; });
  check('N84: when that tab gave the page another name, the conflict bar asks, and the page keeps the file it was moved to',
    named.refused > 0 && !named.bar.hidden && named.bar.key === 'conflict' && named.here.buf === 'notes/n84-named.md', JSON.stringify(named));

  const rival = 'n84-rival', kept = await clash(rival, 14600, 'n84-own-box');
  const shown = await until(async () => (await barOf(B)).key === 'conflict' && !(await barOf(B)).hidden, 8000);
  check('N84: a card that only this tab has still brings the conflict bar, and the card stays',
    kept.refused > 0 && !!shown && await B.evaluate(() => Object.values<BoardNode>(window.__canvas.S.nodes).some(n => n.name === 'n84-own-box')), JSON.stringify({ kept, bar: await barOf(B) }));
  await free();
  await B.evaluate(() => { window.__canvas.SAVE.leaving = true; });
  await B.close();
  await A.evaluate(ids => { for (const id of ids) window.__canvas.removeNode(id); }, [id, 'n84-early', 'n84-named', rival]);
  await settled(A); await A.close();
});
