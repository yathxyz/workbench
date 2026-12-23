import { check, section, sleep } from '../shared.mts';
import { dpage, settled } from '../daemon.mts';
import { type TailPage } from '../acp.mts';

// N60 (F-A29): a perspective is a place beside the Board, with its own camera; leaving it gives the Board back exactly.
await section('N60', async () => {
  const leader = async (p: TailPage, ...keys: string[]) => { await p.keyboard.press('Control+Space'); await sleep(120); for (const k of keys) { await p.keyboard.press(k); await sleep(150); } await sleep(300); };
  let D: TailPage | undefined;
  try {
    D = await dpage(); await settled(D);
    await D.evaluate(() => { const C = window.__canvas; C.perspSet('manual', true); C.focusHide(); C.pickClear(); (document.activeElement as HTMLElement | null)?.blur?.(); });
    const place = () => D!.evaluate(() => { const C = window.__canvas; return { persp: C.perspCur(), cam: { ...C.S.cam },
      geo: JSON.stringify(Object.values<BoardNode & { derived?: FrameDerived }>(C.S.nodes).filter(n => n.kind !== 'ghost' && !n.derived).map(n => [n.id, n.in || null, n.x, n.y, n.w, n.h]).sort()) }; });
    const before = await place();
    await leader(D, 'v', 't');
    const cam = await D.evaluate(() => { const C = window.__canvas; Object.assign(C.S.cam, { x: 123, y: 45, z: 0.6 }); C.applyCam(); return { ...C.S.cam }; });
    await leader(D, 'v', 'm'); const board = await place();
    await leader(D, 'w'); await D.keyboard.press('Enter'); await sleep(300); const tag = await place();
    await leader(D, 'v', 'm'); await settled(D);
    check('N60: leader v t shows the tag perspective; leader v m gives the Board back as it was, camera included; leader w returns to the perspective and its own camera',
      board.persp === 'manual' && board.geo === before.geo && JSON.stringify(board.cam) === JSON.stringify(before.cam) && tag.persp === 'tag' && JSON.stringify(tag.cam) === JSON.stringify(cam),
      JSON.stringify({ before: before.cam, board: board.cam, same: board.geo === before.geo, cam, tag: { persp: tag.persp, cam: tag.cam } }));
  } finally { await D?.close(); }
});
