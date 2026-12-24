import { check, section, sleep, until } from '../shared.mts';
import { dpage, newTerm, settled, typeIn, tidied } from '../daemon.mts';
import { type TailPage } from '../acp.mts';

// N58 (§10.8, F-A28): the overview, the recent-places ring, the scratch overlay, and leader ! to a card that needs a look.
await section('N58', async () => {
  const leader = async (p: TailPage, ...keys: string[]) => { await p.keyboard.press('Control+Space'); await sleep(120); for (const k of keys) { await p.keyboard.press(k); await sleep(150); } await sleep(300); };
  const rect = (p: TailPage, id: string) => p.evaluate((id: string) => { const n = window.__canvas.S.nodes[id]; return [n.x, n.y, n.w, n.h]; }, id);
  let D: TailPage | undefined, ids: string[] = [];
  try {
    D = await dpage(); await settled(D);
    ids = await D.evaluate(() => { const C = window.__canvas; C.perspSet('manual', true); C.focusHide();
      const f = C.addNode({ kind: 'frame', mode: 'free', name: 'n58-folder', in: null, x: 30000, y: 30000, w: 700, h: 500 });
      const a = C.addNode({ kind: 'sketch', name: 'n58-inside', in: f.id, x: 30040, y: 30060, w: 300, h: 200 });
      const o = C.addNode({ kind: 'sketch', name: 'n58-loose', in: null, x: 31000, y: 30000, w: 320, h: 240 });
      const e = C.addNode({ kind: 'frame', mode: 'free', name: 'n58-empty', in: null, x: 30000, y: 31000, w: 700, h: 500 });   // no card covers it in the overview
      C.pickClear(); (document.activeElement as HTMLElement | null)?.blur?.(); return [f.id, a.id, o.id, e.id]; });
    const [, a, o, e] = ids;
    const active = () => D!.evaluate(() => ({ id: window.__canvas.activeId, open: !!document.querySelector('#overview'), view: document.body.dataset.view, tab: window.__canvas.FOCUS.cur }));
    await leader(D, 'g');
    const boxes = await D.evaluate(ids => ids.map(id => document.querySelector(`#overview .ov-box[data-id="${id}"]`)?.classList.contains('f')), ids);
    await D.keyboard.type('n58-loosx'); await D.keyboard.press('Backspace');
    const hits = await D.evaluate(() => [...document.querySelectorAll<HTMLElement>('#overview .ov-box.hit')].map(b => b.dataset.id));
    await D.keyboard.press('Enter'); const found = await active();
    await leader(D, 'g'); await D.locator(`#overview .ov-box[data-id="${e}"]`).click({ position: { x: 2, y: 2 } }); const folder = await active();
    await leader(D, 'g'); await D.keyboard.press('Escape'); const stayed = await active();
    check('N58: leader g draws the Board with its folders and cards; letters mark the matches and Backspace takes one back; Enter goes to the match, a click to a folder, Esc stays',
      boxes.join() === 'true,false,false,true' && hits.join() === o && found.id === o && !found.open && folder.id === e && !folder.open && stayed.id === e && !stayed.open,
      JSON.stringify({ boxes, hits, found, folder, stayed }));

    await D.evaluate(id => window.__canvas.focusOpen(window.__canvas.S.nodes[id]), a);
    await D.keyboard.press('Alt+2'); await sleep(400); await leader(D, 'w');
    const ring = await D.evaluate(() => [...document.querySelectorAll('#ring .rg-item')].map(x => x.textContent));
    await D.keyboard.press('Enter'); await sleep(500); const tab = await active();
    await D.evaluate(() => window.__canvas.ringOpen());
    await D.locator('#ring .rg-item').filter({ hasText: 'the Board' }).click(); await sleep(300); const board = await active();
    check('N58: after a focus tab and Alt-2, leader w lists the places most recent first; Enter returns to the tab, and the Board row to the Board',
      /view ·/.test(ring[0]!) && /tab · .*n58-inside/.test(ring[1]!) && tab.tab === a && tab.view === 'canvas' && board.tab === null && board.view === 'canvas', JSON.stringify({ ring, tab, board }));

    await D.evaluate(id => { const C = window.__canvas; C.focusClose(C.FOCUS.tabs.at(-1)); C.pickClear(); C.activate(id); (document.activeElement as HTMLElement | null)?.blur?.(); }, o);
    const o0 = await rect(D, o);
    await leader(D, 'm', 'x');
    const hid = await D.evaluate(id => window.__canvas.stashed(window.__canvas.S.nodes[id]), o);
    await leader(D, 'x');
    const shown = await D.evaluate(id => { const C = window.__canvas, n = C.S.nodes[id], r = document.querySelector(`.node[data-id="${id}"]`)!.getBoundingClientRect(), v = document.querySelector('#viewport')!.getBoundingClientRect(), saved = JSON.parse(C.serialize()).nodes[id];
      return { st: C.stashed(n), inView: r.left >= v.left && r.top >= v.top && r.right <= v.right && r.bottom <= v.bottom, saved: [saved.x, saved.y, saved.w, saved.h] }; }, o);
    await leader(D, 'x');
    const after = await D.evaluate(id => window.__canvas.stashed(window.__canvas.S.nodes[id]), o), o1 = await rect(D, o);
    check('N58: leader m x puts a card in the scratch overlay (hidden on the Board); leader x shows it inside the view while a save keeps its place; leader x hides it at that place',
      hid && !shown.st && shown.inView && JSON.stringify(shown.saved) === JSON.stringify(o0) && after && JSON.stringify(o1) === JSON.stringify(o0), JSON.stringify({ hid, shown, after, o0, o1 }));
    const inTab = await D.evaluate(id => { const C = window.__canvas, n = C.S.nodes[id], place = (m: BoardNode) => [m.x, m.y, m.w, m.h];
      C.ovlToggle(); C.focusOpen(n); const saved = place(JSON.parse(C.serialize()).nodes[id]);
      C.ovlToggle(); const stays = C.FOCUS.cur === id, hidden = place(JSON.parse(C.serialize()).nodes[id]);
      C.focusClose(id); return { saved, stays, hidden, closed: place(n) }; }, o);
    check('N58: a scratch card opened as a focus tab keeps its Board place in a save, when the overlay hides under it, and when the tab closes',
      inTab.stays && [inTab.saved, inTab.hidden, inTab.closed].every(r => JSON.stringify(r) === JSON.stringify(o0)), JSON.stringify({ o0, ...inTab }));
    await D.evaluate(id => { const C = window.__canvas; C.pickClear(); C.activate(id); C.ovlSend(); }, o);   // out again

    const tid = (await newTerm(D, 'n58'))!; ids.push(tid);
    await typeIn(D, tid, 'exit\r'); await until(() => D!.evaluate(id => window.__canvas.live[id].backend.dead, tid), 8000);
    await D.evaluate(id => { const C = window.__canvas; C.activate(id); (document.activeElement as HTMLElement | null)?.blur?.(); }, a);
    await leader(D, '!');
    const nx = await D.evaluate(tid => { const C = window.__canvas, n = C.S.nodes[C.activeId]; return { ended: C.attnBad().has(tid), bad: C.attnBad().has(n?.id), shown: !!n && !C.stashed(n) }; }, tid);
    check('N58: a shell that ended needs a look; leader ! goes to a card that does, shown on the Board', nx.ended && nx.bad && nx.shown, JSON.stringify(nx));
  } finally {
    if (D) { await D.evaluate(ids => { const C = window.__canvas; for (const id of [...ids].reverse()) if (C.S.nodes[id]) C.removeNode(id); }, ids).catch(() => {}); await tidied(D); }
    await D?.close();
  }
});
