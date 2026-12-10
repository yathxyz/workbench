import { isDeepStrictEqual } from 'node:util';
import { newDaemonPage, ORIGIN } from '../daemon.mts';
import { check, section } from '../shared.mts';

await section('Card undo restores a pruned local desk without disturbing a newer desk', async () => {
  const p = await newDaemonPage({ isolated: true });
  p.setDefaultTimeout(5000);
  const note: PageNode = { id: 'note', kind: 'buffer', name: 'Note', x: 110, y: 120, w: 260, h: 160, text: 'Desk notes' };
  const peer: PageNode = { ...note, id: 'peer', name: 'Peer', x: 660 };
  const board: Board = { v: 5, nodes: { note, peer }, edges: [], strokes: [], shapes: [], views: {}, cam: { x: 0, y: 0, z: 1 }, side: false, noOverlap: false };
  const camera = { x: 17, y: 26, z: 0.7 }, newerCamera = { x: 210, y: 39, z: 0.85 };
  const card = p.locator('.node[data-id="note"]');
  const empty = async () => {
    const rect = await p.evaluate(camera => {
      const C = window.__canvas;
      C.deskSend(2, { items: [C.S.nodes.note] });
      C.deskGo(2, true);
      const n = C.S.nodes.note;
      C.moveTree(n, 55, 61);
      Object.assign(C.S.cam, camera);
      C.applyCam();
      return [n.x, n.y, n.w, n.h];
    }, camera);
    await card.locator('.hdel').click();
    await card.waitFor({ state: 'detached' });
    await p.locator('#st-desk [data-slot="0"]').click();
    return rect;
  };
  const makeNewer = (slot: number) => p.evaluate(({ slot, newerCamera }) => {
    const C = window.__canvas;
    C.deskSend(slot, { items: [C.S.nodes.peer] });
    C.deskGo(slot, true);
    Object.assign(C.S.cam, newerCamera);
    C.applyCam();
    C.deskGo(0, true);
    return C.deskAt(slot);
  }, { slot, newerCamera });
  const undo = () => p.evaluate(() => window.L.call('wb-selection-undo-remove', []));
  try {
    const headers = { etag: '"scratch-desk-card-undo"', 'x-workbench-board-scope': 'scratch-desk-card-undo' };
    await p.route('**/api/info', async r => { const response = await r.fetch(); await r.fulfill({ json: { ...await response.json(), edit: false } }); });
    await p.route('**/api/board', r => r.fulfill(r.request().method() === 'GET' ? { json: board, headers } : { status: 204, headers }));
    await p.goto(ORIGIN + '/');
    await p.waitForFunction(() => window.__canvas?.BOOTED && window.L?.get('wb-canvas-map'));

    const rect = await empty();
    const pruned = await p.evaluate(() => !window.__canvas.deskAt(2));
    const newer = await makeNewer(3);
    await undo();
    const restored = await p.evaluate(() => {
      const C = window.__canvas, d = C.deskAt(2), n = C.S.nodes.note;
      const view: BoardViewState = JSON.parse(localStorage.getItem(C.viewKey())!);
      const board: Board = JSON.parse(C.serialize());
      return { desk: d, cam: C.DESK.cams[2], cur: C.DESK.cur, boardRect: n && [n.x, n.y, n.w, n.h],
        persisted: view.scratch?.find(d => d.slot === 2), persistedCam: view.deskCams?.[2], pinned: board.desks?.some(d => d.slot === 2),
        newer: C.deskAt(3), newerCam: C.DESK.cams[3] };
    });
    check('Undo after pruning restores the local desk rectangle and camera, without switching away from the Board', pruned && restored.cur === 0 &&
      isDeepStrictEqual(restored.desk?.members, { note: rect }) && isDeepStrictEqual(restored.cam, camera) && !restored.pinned &&
      isDeepStrictEqual(restored.persisted, restored.desk) && isDeepStrictEqual(restored.persistedCam, camera) &&
      isDeepStrictEqual(restored.boardRect, [note.x, note.y, note.w, note.h]), restored);
    check('Restoring the original desk leaves an unrelated newer desk and its camera unchanged',
      isDeepStrictEqual(restored.newer, newer) && isDeepStrictEqual(restored.newerCam, newerCamera), restored);
    if (restored.desk) {
      await p.locator('#st-desk [data-slot="2"]').click();
      const shown = await p.evaluate(() => {
        const C = window.__canvas, n = C.S.nodes.note;
        return { cur: C.DESK.cur, rect: [n.x, n.y, n.w, n.h], cam: C.S.cam };
      });
      check('Reopening the restored desk applies the captured position and camera', shown.cur === 2 &&
        isDeepStrictEqual(shown.rect, rect) && isDeepStrictEqual(shown.cam, camera) && await card.isVisible(), shown);
      await p.locator('#st-desk [data-slot="0"]').click();
    }

    await empty();
    const reused = await makeNewer(2);
    await undo();
    const after = await p.evaluate(() => {
      const C = window.__canvas;
      return { card: C.S.nodes.note?.name, desk: C.deskAt(2), cam: C.DESK.cams[2], slots: C.deskList().map((d: Desk) => d.slot) };
    });
    check('A reused slot keeps its own membership and camera; undo restores only the Board card', after.card === note.name &&
      isDeepStrictEqual(after.desk, reused) && isDeepStrictEqual(after.cam, newerCamera) && isDeepStrictEqual(after.slots, [2, 3]), after);
  } finally { await p.close(); }
});
