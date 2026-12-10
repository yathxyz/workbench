import { isDeepStrictEqual } from 'node:util';
import type { Page } from 'playwright-core';
import { newDaemonPage, ORIGIN } from '../daemon.mts';
import { check, section } from '../shared.mts';

const folder: FrameNode = { id: 'folder', kind: 'frame', mode: 'free', shape: 'folder', name: 'Folder', x: 110, y: 145, w: 340, h: 280 };
const shapes: Shape[] = [
  { id: 'loose', type: 'rect', seed: 1, color: 'ink', x: 165, y: 230, w: 55, h: 60 },
  { id: 'attached', type: 'ellipse', seed: 2, color: 'blue', in: 'folder', x: 280, y: 300, w: 45, h: 55 },
];
const desks: Desk[] = [
  { slot: 1, name: 'First desk', members: { folder: [360, 220, 340, 280] }, saved: { members: { folder: [360, 220, 340, 280] } } },
  { slot: 2, name: 'Other desk', members: { folder: [215, 285, 340, 280] }, saved: { members: { folder: [215, 285, 340, 280] } } },
];

async function openBoard(p: Page) {
  p.setDefaultTimeout(5000);
  const json = { v: 5, nodes: { folder }, side: false, cam: { x: 0, y: 0, z: 1 }, views: {}, edges: [], strokes: [], shapes, desks };
  const headers = { etag: '"desk-shape-undo"', 'x-workbench-board-scope': 'desk-shape-undo' };
  await p.route('**/api/board', r => r.fulfill(r.request().method() === 'GET' ? { json, headers } : { status: 204, headers }));
  await p.goto(ORIGIN + '/');
  await p.waitForFunction(() => window.__canvas?.BOOTED && window.L?.get('wb-ranger-map'));
}
const desk = (p: Page, slot: number) => p.evaluate(slot => window.__canvas.deskGo(slot, true), slot);
const removeShapes = (p: Page) => p.evaluate(() => {
  const c = window.__canvas;
  for (const sh of c.S.shapes as Shape[]) c.SEL.shapes.add(sh.id);
  c.removeSelection();
});
const undo = (p: Page) => p.evaluate(async () => { await window.L.call('wb-selection-undo-remove', []); });
const read = (p: Page) => p.evaluate(() => {
  const c = window.__canvas;
  const { x, y } = c.S.nodes.folder;
  const board: Board = JSON.parse(c.serialize());
  const drawn = [...document.querySelectorAll<SVGElement>('#shapes .shape')].map(g => {
    const hit = g.querySelector('.hit')!;
    return [g.dataset.id, Number(hit.getAttribute('x')), Number(hit.getAttribute('y'))];
  });
  return { slot: c.DESK.cur, folder: { x, y }, shapes: board.shapes, drawn };
});

await section('Shape undo on the same desk uses the moved folder, preserving Board coordinates', async () => {
  const p = await newDaemonPage({ isolated: true });
  try {
    await openBoard(p);
    const board = await read(p);
    await desk(p, 1);
    await p.evaluate(() => {
      const c = window.__canvas;
      Object.assign(c.S.cam, { x: 0, y: 0, z: 1 }); c.applyCam();
    });
    const before = await read(p);
    await removeShapes(p);
    check('Both the contained and explicitly attached shapes are absent from this desk and the saved Board', before.drawn.length === 2 && !(await read(p)).shapes.length);
    const title = (await p.locator('.frame[data-id="folder"] .fname').boundingBox())!;
    const x = title.x + title.width / 2, y = title.y + title.height / 2;
    await p.mouse.move(x, y); await p.mouse.down();
    await p.mouse.move(x + 95, y + 71, { steps: 4 }); await p.mouse.up();
    await undo(p);
    const after = await read(p), dx = after.folder.x - before.folder.x, dy = after.folder.y - before.folder.y;
    check('Undo uses the current desk displacement even without changing desks', after.slot === 1 && dx === 95 && dy === 71 &&
      isDeepStrictEqual(after.drawn, before.drawn.map(([id, x, y]) => [id, Number(x) + dx, Number(y) + dy])), JSON.stringify({ before, after }));
    check('Undo serializes the original Board geometry while still on the desk', isDeepStrictEqual(after.shapes, board.shapes), JSON.stringify(after.shapes));
    await desk(p, 0);
    check('Returning to the Board does not shift the recovered shapes', isDeepStrictEqual((await read(p)).drawn, board.drawn));
  } finally { await p.close(); }
});

await section('A shape absent during a desk switch follows its folder on the destination desk', async () => {
  const p = await newDaemonPage({ isolated: true });
  try {
    await openBoard(p);
    const board = await read(p);
    await desk(p, 1);
    await removeShapes(p);
    await desk(p, 2);
    await undo(p);
    const after = await read(p), dx = after.folder.x - board.folder.x, dy = after.folder.y - board.folder.y;
    check('Restored shapes use the destination desk coordinates and keep their original Board coordinates',
      after.slot === 2 && dx !== 0 && dy !== 0 && isDeepStrictEqual(after.shapes, board.shapes) &&
      isDeepStrictEqual(after.drawn, board.drawn.map(([id, x, y]) => [id, Number(x) + dx, Number(y) + dy])), JSON.stringify(after));
  } finally { await p.close(); }
});
