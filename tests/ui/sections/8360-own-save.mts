import { check, section, sleep, until } from '../shared.mts';
import { barOf, boardFile, dpage, moveCard, puts, status, settled, tidied } from '../daemon.mts';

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
  } finally { await p.unroute('**/api/board'); await tidied(p); await p.close(); }
});
