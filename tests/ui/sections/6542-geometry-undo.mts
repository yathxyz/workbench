import { isDeepStrictEqual } from 'node:util';
import { newDaemonPage, ORIGIN } from '../daemon.mts';
import { check, section } from '../shared.mts';
import type { Page } from 'playwright-core';

const page = { kind: 'buffer', text: 'fixture', x: 100, y: 120, w: 240, h: 110 } as const;
async function openBoard(p: Page) {
  const nodes = {
    first: { ...page, id: 'first', name: 'First fixture' },
    second: { ...page, id: 'second', name: 'Second fixture', x: 430 },
    sketch: { ...page, id: 'sketch', kind: 'sketch', name: 'Ink fixture', y: 350 },
  };
  const edges: Edge[] = [
    { id: 'spawn', type: 'spawn', from: 'first', to: 'sketch' },
    { id: 'pipe', type: 'pipe', from: 'first', to: 'second' },
    { id: 'ref', type: 'ref', from: 'second', to: 'sketch' },
  ];
  const box = { type: 'rect', seed: 1, color: 'ink', x: 620, y: 350, w: 80, h: 70 } as const;
  const shapes: Shape[] = [
    { ...box, id: 'behind', x: 740 }, { ...box, id: 'anchor' }, { ...box, id: 'ahead', x: 860 },
    { id: 'arrow', type: 'arrow', seed: 2, color: 'blue', x1: 1, y1: 2, x2: 3, y2: 4,
      a: { id: 'anchor', dx: 12, dy: 14 }, b: { id: 'second', dx: 30, dy: 25 } },
  ];
  const strokes: Stroke[] = [
    { id: 'first-line', owner: 'sketch', color: 'red', sim: false, size: 2, pts: [[23, 45, 0.3], [60, 53, 0.5], [90, 60, 0.8]] },
    { id: 'loose', owner: null, color: 'ink', sim: true, size: 3, pts: [[420, 400, 0.5], [440, 401, 0.5], [460, 404, 0.5]] },
    { id: 'last-line', owner: 'sketch', color: 'blue', sim: true, size: 4, pts: [[25, 70, 0.5], [65, 75, 0.5], [93, 80, 0.5]] },
  ];
  const desks: Desk[] = [{ slot: 1, name: 'Pinned', members: { first: [420, 250, 300, 160] }, saved: { members: { first: [250, 200, 320, 150] } } }];
  const json = { v: 5, nodes, side: false, cam: { x: 0, y: 0, z: 1 }, views: {}, edges, strokes, shapes, desks };
  const headers = { etag: '"geometry-undo"', 'x-workbench-board-scope': 'geometry-undo' };
  await p.route('**/api/board', r => r.fulfill(r.request().method() === 'GET' ? { json, headers } : { status: 204, headers }));
  await p.goto(ORIGIN + '/');
  await p.waitForFunction(() => window.__canvas?.BOOTED && window.L?.get('wb-ranger-map'));
}
const command = (p: Page, name: string, ...args: string[]) => p.evaluate(async ({ name, args }) => { await window.L.call(name, args); }, { name, args });
const undo = (p: Page) => command(p, 'wb-selection-undo-remove');
const snapshot = (p: Page): Promise<Board> => p.evaluate(() => JSON.parse(window.__canvas.serialize()));
const order = (p: Page) => p.locator('#shapes .shape').evaluateAll(elements => elements.map(el => (el as SVGElement).dataset.id).join(','));

await section('Geometry removal preserves order, arrow anchors, edge type and exact ink', async () => {
  const p = await newDaemonPage({ isolated: true });
  p.setDefaultTimeout(5000);
  try {
    await openBoard(p);
    const before = await snapshot(p), z = await order(p);
    await command(p, 'wb-shape-remove', 'anchor');
    const removed = await snapshot(p), arrow = removed.shapes.find(s => s.id === 'arrow');
    check('Removing a shape leaves its arrow at the last anchor position', !removed.shapes.some(s => s.id === 'anchor') &&
      !arrow?.a && arrow?.x1 === 632 && arrow.y1 === 364 && !await p.locator('dialog:modal').count());
    await undo(p);
    check('Undo reattaches the arrow and restores the SVG stacking order', isDeepStrictEqual((await snapshot(p)).shapes, before.shapes) && await order(p) === z);

    await p.evaluate(() => {
      const C = window.__canvas;
      C.SEL.shapes.add('anchor'); C.SEL.shapes.add('ahead'); C.SEL.strokes.add('loose'); C.pickChip();
    });
    await p.locator('#viewport').focus();
    await p.keyboard.press('Delete');
    const selected = await snapshot(p);
    check('Delete removes selected shapes and loose ink together', !selected.shapes.some(s => s.id === 'anchor' || s.id === 'ahead') && !selected.strokes.some(s => s.id === 'loose'));
    await p.keyboard.press('Control+z');
    const restored = await snapshot(p);
    check('A single Ctrl+Z restores selected geometry and its ordering', isDeepStrictEqual(restored.shapes, before.shapes) && isDeepStrictEqual(restored.strokes, before.strokes));

    await command(p, 'wb-edge-delete', 'pipe');
    check('A connection is removed without prompting', !(await snapshot(p)).edges.some(e => e.id === 'pipe') && !await p.locator('dialog:modal').count());
    await undo(p);
    check('Undo restores the pipe at its original place among the links', isDeepStrictEqual((await snapshot(p)).edges, before.edges) && await p.locator('.redge.e-pipe[data-edge="pipe"]').count() === 1);

    await command(p, 'wb-sketch-clear', 'sketch');
    const cleared = await snapshot(p);
    check('Clearing a sketch removes only its ink without prompting', !!cleared.nodes.sketch && cleared.strokes.map(s => s.id).join(',') === 'loose' && !await p.locator('dialog:modal').count());
    await undo(p);
    check('Sketch undo restores points, pressure, color, ownership and stacking', isDeepStrictEqual((await snapshot(p)).strokes, before.strokes) && await p.locator('.node[data-id="sketch"] path.stroke').count() === 2);

    await command(p, 'wb-tool-erase');
    const box = (await p.locator('.shape[data-id="anchor"] .hit').boundingBox())!;
    await p.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await p.mouse.down();
    const line = (await p.locator('.shape[data-id="arrow"] .hit-line').boundingBox())!;
    await p.mouse.move(line.x + line.width / 2, line.y + line.height / 2);
    await p.mouse.up();
    check('One eraser gesture can remove an anchor and then its now detached arrow', !(await snapshot(p)).shapes.some(s => s.id === 'anchor' || s.id === 'arrow'));
    await undo(p);
    check('One undo of that gesture restores both items and their relationship', isDeepStrictEqual((await snapshot(p)).shapes, before.shapes));
  } finally { await p.close(); }
});

await section('Desk undo restores current and saved arrangements, pin, and camera without overwriting a reused slot', async () => {
  const p = await newDaemonPage({ isolated: true });
  p.setDefaultTimeout(5000);
  try {
    await openBoard(p);
    const scratch = await p.evaluate(() => {
      const C = window.__canvas;
      C.deskSend(2, { items: [C.S.nodes.second] }); C.deskGo(2, true);
      C.moveTree(C.S.nodes.second, 55, 61);
      Object.assign(C.S.cam, { x: 17, y: 26, z: 0.7 }); C.applyCam();
      C.serialize();
      return { members: C.deskAt(2).members, cam: C.S.cam };
    });
    await command(p, 'wb-desk-delete');
    check('Removing a scratch desk returns to the Board and keeps its card', await p.evaluate(() => {
      const C = window.__canvas; return C.DESK.cur === 0 && !C.deskAt(2) && C.S.nodes.second.x === 430;
    }) && !await p.locator('dialog:modal').count());
    await undo(p);
    const scratchBack = await p.evaluate(() => {
      const C = window.__canvas; const d = C.deskAt(2);
      if (!d) return null;
      C.deskGo(2, true);
      return { members: d.members, cam: C.S.cam, pinned: C.deskPinned(d), inFile: (JSON.parse(C.serialize()).desks as Desk[]).some(x => x.slot === 2) };
    });
    check('A restored scratch desk has its edited rectangles and camera but stays device-local', !!scratchBack && !scratchBack.pinned && !scratchBack.inFile &&
      isDeepStrictEqual(scratchBack.members, scratch.members) && isDeepStrictEqual(scratchBack.cam, scratch.cam));

    const pinned = await p.evaluate(() => {
      const C = window.__canvas;
      C.deskGo(1, true); C.moveTree(C.S.nodes.first, 19, 27);
      Object.assign(C.S.cam, { x: 31, y: 42, z: 0.8 }); C.applyCam();
      return { desk: (JSON.parse(C.serialize()).desks as Desk[]).find(d => d.slot === 1), cam: C.S.cam };
    });
    await command(p, 'wb-desk-delete');
    const gone = await snapshot(p);
    check('Removing a pinned desk saves the Board without its arrangement or disturbing its cards', !gone.desks?.some(d => d.slot === 1) && gone.nodes.first?.x === 100);
    await p.evaluate(() => { const C = window.__canvas; C.deskSend(1, { items: [C.S.nodes.second] }); });
    await undo(p);
    const pinnedBack = await p.evaluate(() => {
      const C = window.__canvas; const reused = C.deskAt(1), restored = (JSON.parse(C.serialize()).desks as Desk[]).find(d => d.name === 'Pinned');
      if (!restored) return null;
      C.deskGo(restored.slot, true);
      return { desk: restored, cam: C.S.cam, preserved: !!reused?.members.second && !C.deskPinned(reused), slots: C.deskList().map((d: Desk) => d.slot) };
    });
    check('Undo places the original pinned desk in a free slot, retaining both arrangements and its camera', !!pinnedBack && pinnedBack.preserved && pinnedBack.desk.slot !== 1 &&
      new Set(pinnedBack.slots).size === pinnedBack.slots.length && isDeepStrictEqual(pinnedBack.desk.members, pinned.desk?.members) &&
      isDeepStrictEqual(pinnedBack.desk.saved, pinned.desk?.saved) && isDeepStrictEqual(pinnedBack.cam, pinned.cam));
  } finally { await p.close(); }
});

await section('Undo does not add a connection over a newer connection or onto a different card', async () => {
  const p = await newDaemonPage({ isolated: true });
  try {
    await openBoard(p);
    const before = await snapshot(p);
    for (const change of ['new pair', 'occupied id', 'replaced endpoint'] as const) {
      await p.evaluate(board => window.__canvas.boardAdopt(board), before);
      await command(p, 'wb-edge-delete', 'pipe');
      await p.evaluate(change => {
        const c = window.__canvas;
        if (change === 'new pair') c.AGENT_TOOLS.find((t: AgentTool) => t.name === 'link_nodes').run({ from: 'First fixture', to: 'Second fixture', type: 'pipe' });
        else if (change === 'occupied id') c.S.edges.push({ id: 'pipe', from: 'second', to: 'first', type: 'pipe' });
        else {
          const replacement = { ...c.S.nodes.second, name: 'Another page' };
          c.removeNode('second'); c.addNode(replacement);
        }
      }, change);
      const current = (await snapshot(p)).edges;
      await undo(p);
      check(`Connection undo respects ${change}`, isDeepStrictEqual((await snapshot(p)).edges, current));
    }
  } finally { await p.close(); }
});
