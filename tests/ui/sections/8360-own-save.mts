import { check, section, sleep, until } from '../shared.mts';
import { api, barOf, boardFile, dpage, moveCard, puts, status, settled, tidied } from '../daemon.mts';

// N98: the server wrote this tab's board, but the answer did not come through.
await section('A save whose answer is lost', async () => {
  const p = await dpage(true, { isolated: true });
  try {
    await until(() => p.evaluate(() => window.__perf?.frame?.online), 30000);
    await until(() => p.evaluate(() => Object.values<BoardNode>(window.__canvas.S.nodes).every(n => n.kind !== 'buffer' || n.buf)), 30000); await settled(p);
    let lost = 0;
    await p.route('**/api/board', async r => {
      if (r.request().method() !== 'PUT' || lost) return r.continue();
      lost = (await r.fetch()).status(); await r.abort('connectionreset');
    });
    const t0 = Date.now(), moved = await moveCard(p, 48);
    await until(() => lost);
    const onDisk = await until(() => boardFile()!.nodes[moved.id].x === moved.x);
    const later = await moveCard(p, 24);   // the person goes on working
    await until(async () => await p.evaluate(() => window.__canvas.SAVE.paused) || boardFile()!.nodes[moved.id].x === later.x); await sleep(500);
    const bar = await barOf(p);
    check('N98: the tab knows its own save again and goes on saving, without the bar for another device\'s change',
      lost === 204 && onDisk && bar.key !== 'conflict' && boardFile()!.nodes[moved.id].x === later.x,
      JSON.stringify({ 'server answered': lost, onDisk, bar, 'board file': boardFile()!.nodes[moved.id].x, here: later.x, puts: await Promise.all(puts(t0).map(status)) }));
    if (bar.key === 'conflict') { await p.click('#bar .acts button:text-is("Overwrite with this tab")'); await settled(p); }

    // The answer is lost again, and before this tab hears of its save another device changes the same board.
    await settled(p); lost = 0; let theirs = 0;
    await p.unroute('**/api/board');
    await p.route('**/api/board', async r => {
      if (r.request().method() !== 'PUT' || lost) return r.continue();
      lost = (await r.fetch()).status();
      const now = await api('/api/board'), board: Board = await now.json(); theirs = board.nodes[moved.id].y += 24;
      const put = await api('/api/board', { method: 'PUT', headers: { 'Content-Type': 'application/json', 'If-Match': now.headers.get('ETag')! }, body: JSON.stringify(board) });
      if (put.status !== 204) theirs = NaN;
      await r.abort('connectionreset');
    });
    const mine = await moveCard(p, 24);
    const warned = await until(async () => { const b = await barOf(p); return !b.hidden && b.key === 'conflict' && b; });
    await sleep(1000); const kept = boardFile()!.nodes[moved.id];
    check('N98: a real change by another device after a lost answer still shows the bar, and nothing is written over it', warned && kept.y === theirs && await p.evaluate(m => window.__canvas.S.nodes[m.id].x === m.x, mine),
      JSON.stringify({ lost, bar: await barOf(p), theirs, 'board file': { x: kept.x, y: kept.y }, mine }));
    if (warned) { await p.click('#bar .acts button:text-is("Overwrite with this tab")'); await settled(p); }
    // The answer is lost once more, and the person takes the change back.
    await settled(p); lost = 0; await p.unroute('**/api/board');
    await p.route('**/api/board', async r => {
      if (r.request().method() !== 'PUT' || lost) return r.continue();
      lost = (await r.fetch()).status(); await r.abort('connectionreset');
    });
    const first = boardFile()!.nodes[moved.id].x, put = (x: number) => p.evaluate(({ id, x }) => { window.__canvas.S.nodes[id].x = x; window.__canvas.dirty(); }, { id: moved.id, x });
    await put(first + 48); await until(() => lost); await put(first);
    const taken = await until(() => boardFile()!.nodes[moved.id].x === first, 8000); await sleep(500);
    check('N98: a change taken back after its save\'s answer was lost is taken back on the board too', lost === 204 && taken && (await p.evaluate(id => window.__canvas.S.nodes[id].x, moved.id)) === first,
      JSON.stringify({ lost, first, 'board file': boardFile()!.nodes[moved.id].x, here: await p.evaluate(id => window.__canvas.S.nodes[id].x, moved.id), bar: await barOf(p) }));
  } finally { await p.unroute('**/api/board'); await tidied(p); await p.close(); }
});
