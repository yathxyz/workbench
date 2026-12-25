import { check, section, sleep, until } from '../shared.mts';
import { api, boardFile, dpage, moveCard, settled, tidied } from '../daemon.mts';

// N101: settings kept in the board file, changed on one device while another has the board open.
await section('Board settings between two devices', async () => {
  const a = await dpage(true, { isolated: true }), b = await dpage(true, { isolated: true });
  const own = await a.evaluate(() => { const { theme, leader, noOverlap } = window.__canvas.S; return { theme, leader, noOverlap }; });
  const pick = (s: Partial<Board> & { later?: unknown }) => ({ theme: s.theme, leader: s.leader, noOverlap: s.noOverlap, later: s.later });
  const disk = () => pick(boardFile()!);
  const has = (page: typeof a) => page.evaluate(() => { const S = window.__canvas.S as typeof window.__canvas.S & { later?: unknown }; return { theme: S.theme, leader: S.leader, noOverlap: S.noOverlap, later: S.later, shown: document.documentElement.dataset.theme }; });
  try {
    for (const p of [a, b]) { await until(() => p.evaluate(() => window.__perf?.frame?.online), 30000); await until(() => p.evaluate(() => Object.values<BoardNode>(window.__canvas.S.nodes).every(n => n.kind !== 'buffer' || n.buf)), 30000); }
    await settled(a); await settled(b);
    await a.evaluate(() => { window.L.call('wb-theme-dark'); window.__canvas.setLeader('F1'); });
    await a.evaluate(() => { window.L.call('wb-layout-toggle-boundary'); }); await settled(a);
    const set = disk(), moved = await moveCard(a, 24); await settled(a);
    await until(() => b.evaluate(m => window.__canvas.S.nodes[m.id].x === m.x, moved)); await settled(b);
    const taken = await has(b), later = await moveCard(b, 24); await settled(b);
    const left = disk();
    check('N101: a card moved on one device does not undo the settings made on another', set.theme === 'dark' && boardFile()!.nodes[later.id].x === later.x && JSON.stringify(left) === JSON.stringify(set),
      JSON.stringify({ before: own, 'set on A': set, 'on B after taking the board': taken, 'board file after B moved a card': left }));

    await b.locator('#viewport').focus(); await b.keyboard.press('F1');
    const menu = await until(() => b.locator('#which-key').isVisible(), 3000); await b.keyboard.press('Escape');
    check('N101: the other device uses the settings it took over', taken.shown === 'dark' && menu, JSON.stringify({ taken, menu }));

    // A card let go over another one: it stays there without the boundary, and they are moved apart with it.
    const pair = await a.evaluate(() => [0, 500].map(dx => window.__canvas.addNode({ kind: 'sketch', name: 'n101-' + dx, x: 31000 + dx, y: 21000, w: 300, h: 220 }).id)); await settled(a);
    const drop = async (noOverlap: boolean) => {
      await until(() => b.evaluate(({ pair, noOverlap }) => { const S = window.__canvas.S; return pair.every(id => S.nodes[id]) && (S.noOverlap !== false) === noOverlap; }, { pair, noOverlap })); await settled(b);
      await b.evaluate(pair => {
        const { S, moveTree, dirty, jumpNode } = window.__canvas, [one, two] = pair.map(id => S.nodes[id]);
        moveTree(one, 31000 - one.x, 21000 - one.y); moveTree(two, 31500 - two.x, 21000 - two.y); dirty(); jumpNode(one, 1);
      }, pair); await sleep(700);
      const box = (await b.locator(`.node[data-id="${pair[0]}"] .hdr`).boundingBox())!, x = box.x + 60, y = box.y + box.height / 2;
      await b.mouse.move(x, y); await b.mouse.down(); await b.mouse.move(x + 400, y, { steps: 5 }); await b.mouse.up(); await sleep(700); await settled(b);
      const [one, two] = pair.map(id => boardFile()!.nodes[id]);
      return { one: [one.x, one.y], two: [two.x, two.y], over: Math.abs(one.x - two.x) < 300 && Math.abs(one.y - two.y) < 220 };
    };
    const without = await drop(set.noOverlap !== false);
    await settled(a); await a.evaluate(() => { window.L.call('wb-layout-toggle-boundary'); }); await settled(a);
    const other = await drop(set.noOverlap === false);
    await b.evaluate(pair => { for (const id of pair) window.__canvas.removeNode(id); }, pair); await settled(b);
    check('N101: a card let go over another one stays there or not, as the boundary setting it took over says', without.over === (set.noOverlap === false) && other.over === (set.noOverlap !== false), JSON.stringify({ set: set.noOverlap, without, other }));

    // A field that only a newer version of the page knows.
    await settled(a); const r = await api('/api/board'), body = await r.json(); body.later = { kept: true };
    const put = await api('/api/board', { method: 'PUT', headers: { 'Content-Type': 'application/json', 'If-Match': r.headers.get('ETag')! }, body: JSON.stringify(body) });
    const tag = put.headers.get('ETag'); await until(() => b.evaluate(tag => window.__canvas.BOARD_ETAG === tag, tag));
    const written = disk().later; await moveCard(b, 24); await settled(b);
    check('N101: nor does it drop a field of the board that this page does not know', put.status === 204 && !!written && JSON.stringify(disk().later) === JSON.stringify(written), JSON.stringify({ put: put.status, written, 'after B moved a card': disk().later }));
  } finally {
    await settled(b).catch(() => {});
    await b.evaluate(own => { const S = window.__canvas.S as typeof window.__canvas.S & { later?: unknown }; Object.assign(S, own); delete S.later; window.__canvas.dirty(); }, own);
    await tidied(b); await a.close(); await b.close();
  }
});
