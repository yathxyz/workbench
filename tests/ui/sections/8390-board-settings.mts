import { check, section, until } from '../shared.mts';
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
