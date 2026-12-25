import { check, section, sleep, until } from '../shared.mts';
import { ORIGIN, api, barOf, boardFile, moveCard, newDaemonPage, puts, status, settled, tidied } from '../daemon.mts';

// N98: the server wrote this tab's board, but the answer did not come through.
await section('A save whose answer is lost', async () => {
  const p = await newDaemonPage({ isolated: true });
  let hold = false; const held: (() => void)[] = [];   // what /rpc says while HOLD is on, a saved board among it
  await p.routeWebSocket('**/rpc', ws => { ws.connectToServer().onMessage(m => { if (hold) held.push(() => ws.send(m)); else ws.send(m); }); });
  try {
    await p.goto(ORIGIN + '/'); await until(() => p.evaluate(() => window.__canvas?.BOOTED && window.__perf?.frame?.online), 30000);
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
    // The answer is lost once more, and the person takes the change back. The notice of the save is held up, so the tab
    // learns of it from the next save's refusal.
    await settled(p); lost = 0; hold = true; const t1 = Date.now(); await p.unroute('**/api/board');
    await p.route('**/api/board', async r => {
      if (r.request().method() !== 'PUT' || lost) return r.continue();
      lost = (await r.fetch()).status(); await r.abort('connectionreset');
    });
    const first = boardFile()!.nodes[moved.id].x, put = (x: number) => p.evaluate(({ id, x }) => { window.__canvas.S.nodes[id].x = x; window.__canvas.dirty(); }, { id: moved.id, x });
    await put(first + 48); await until(() => lost); await put(first);
    const taken = await until(() => boardFile()!.nodes[moved.id].x === first, 8000); await sleep(500);
    const answers = await Promise.all(puts(t1).map(status)), notices = held.length;
    check('N98: a change taken back after its save\'s answer was lost is taken back on the board too, without the notice of that save', lost === 204 && taken && answers.includes(412) && notices > 0 && (await p.evaluate(id => window.__canvas.S.nodes[id].x, moved.id)) === first,
      JSON.stringify({ lost, first, 'board file': boardFile()!.nodes[moved.id].x, here: await p.evaluate(id => window.__canvas.S.nodes[id].x, moved.id), answers, notices, bar: await barOf(p) }));
    hold = false; for (const send of held.splice(0)) send(); await settled(p);

    // Something before the server refuses the save, and the person takes the change back: the board is as it was.
    await p.unroute('**/api/board'); await p.route('**/api/board', r => r.request().method() === 'PUT' ? r.fulfill({ status: 403, json: { error: 'refused' } }) : r.continue());
    await put(first + 48); const refused = await until(() => p.evaluate(() => window.__canvas.SAVE.err > 0)), shown = (await barOf(p)).key;
    await put(first); const clean = await until(() => p.evaluate(() => !window.__canvas.unsaved() && !window.__canvas.SAVE.pending), 3000);
    check('N98: a change whose save was refused and that is taken back leaves nothing to save', refused && shown === 'save' && clean && (await barOf(p)).hidden && boardFile()!.nodes[moved.id].x === first, JSON.stringify({ refused, shown, clean, bar: await barOf(p) }));
  } finally { await p.unroute('**/api/board'); await tidied(p); await p.close(); }
});
