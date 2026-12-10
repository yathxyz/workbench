import { isDeepStrictEqual } from 'node:util';
import type { Page } from 'playwright-core';
import { newDaemonPage, ORIGIN } from '../daemon.mts';
import { check, section } from '../shared.mts';

const folder: FrameNode = { id: 'folder', kind: 'frame', mode: 'free', shape: 'folder', name: 'Folder', x: 290, y: 180, w: 360, h: 310 };
const sketch: SketchNode = { id: 'sketch', kind: 'sketch', name: 'Sketch', x: 330, y: 245, w: 150, h: 150, in: folder.id };
const note: PageNode = { id: 'note', kind: 'buffer', name: 'Tagged page', text: 'fixture', tags: ['undo'], x: 90, y: 110, w: 160, h: 120 };
const box: BoxShape = { id: 'box', type: 'rect', seed: 1, color: 'ink', in: folder.id, x: 530, y: 320, w: 75, h: 75 };
const arrow: ArrowShape = { id: 'arrow', type: 'arrow', seed: 2, color: 'ink', x1: 1, y1: 2, x2: 3, y2: 4,
  a: { id: box.id, dx: 21, dy: 17 }, b: { id: sketch.id, dx: 15, dy: 42 } };
const line: Stroke = { id: 'line', owner: sketch.id, size: 2, sim: true, color: 'ink', pts: [[23, 45, 0.3], [60, 53, 0.5], [90, 60, 0.8]] };

async function openBoard(p: Page) {
  p.setDefaultTimeout(5000);
  const json = { v: 5, nodes: { folder, sketch, note }, side: false, cam: { x: 0, y: 0, z: 1 }, views: {}, edges: [], strokes: [line], shapes: [box, arrow] };
  const headers = { etag: '"geometry-identity-undo"', 'x-workbench-board-scope': 'geometry-identity-undo' };
  await p.route('**/api/board', r => r.fulfill(r.request().method() === 'GET' ? { json, headers } : { status: 204, headers }));
  await p.goto(ORIGIN + '/');
  await p.waitForFunction(() => window.__canvas?.BOOTED && window.L?.get('wb-ranger-map'));
}
const command = (p: Page, name: string, ...args: string[]) => p.evaluate(async ({ name, args }) => { await window.L.call(name, args); }, { name, args });
const undo = (p: Page) => command(p, 'wb-selection-undo-remove');
const snapshot = (p: Page): Promise<Board> => p.evaluate(() => JSON.parse(window.__canvas.serialize()));
const remove = (p: Page, shapes: string[], strokes: string[], nodes: string[] = []) => p.evaluate(({ shapes, strokes, nodes }) => {
  const c = window.__canvas;
  for (const id of shapes) c.SEL.shapes.add(id);
  for (const id of strokes) c.SEL.strokes.add(id);
  for (const id of nodes) c.pickToggle(id, true);
  c.removeSelection();
}, { shapes, strokes, nodes });

await section('Geometry undo detaches an arrow from a discarded Tag folder at its last resolved point', async () => {
  const p = await newDaemonPage({ isolated: true });
  try {
    await openBoard(p);
    const at = await p.evaluate(arrow => {
      const c = window.__canvas;
      c.perspSet('tag', true);
      const f = c.S.nodes[c.S.nodes.note.in] as FrameNode;
      c.addShape({ ...arrow, id: 'tag-arrow', a: { id: f.id, dx: 23, dy: 29 }, b: { id: 'note', dx: 12, dy: 8 } });
      return { folder: f.id, x: f.x + 23, y: f.y + 29 };
    }, arrow);
    await command(p, 'wb-shape-remove', 'tag-arrow');
    await p.evaluate(() => window.__canvas.perspSet('manual', true));
    await undo(p);
    const after = await snapshot(p), a = after.shapes.find(s => s.id === 'tag-arrow');
    const svg = await p.locator('.shape[data-id="tag-arrow"] .hit-line').evaluate(el => ['x1', 'y1', 'x2', 'y2'].map(k => Number(el.getAttribute(k))));
    check('The lost binding is removed, with its drawn point preserved and its other end still following the note',
      !after.nodes[at.folder] && !!a && !a.a && a.b?.id === 'note' && a.x1 === at.x && a.y1 === at.y &&
      isDeepStrictEqual(svg, [at.x, at.y, after.nodes.note.x + 12, after.nodes.note.y + 8]), JSON.stringify({ at, a, svg }));
  } finally { await p.close(); }
});

await section('Geometry undo does not attach to replacement sketch and folder objects', async () => {
  const p = await newDaemonPage({ isolated: true });
  try {
    await openBoard(p);
    const before = await snapshot(p);
    await remove(p, ['box', 'arrow'], ['line']);
    await p.evaluate(() => {
      const c = window.__canvas;
      const replace = (id: string) => {
        const n = { ...c.S.nodes[id], name: 'Replacement ' + id, x: c.S.nodes[id].x + 80 };
        c.removeNode(id); c.addNode(n);
      };
      replace('folder'); replace('sketch');
    });
    await undo(p);
    const after = await snapshot(p), a = after.shapes.find(s => s.id === 'arrow'), mark = after.shapes.find(s => s.id === 'box');
    check('The ink does not return on a new sketch that merely has the old ID', !after.strokes.length && after.nodes.sketch.name === 'Replacement sketch');
    check('The restored box does not join the new folder that merely has the old ID', !!mark && !mark.in && after.nodes.folder.name === 'Replacement folder');
    check('The arrow rebinds to its restored box but not the replacement sketch', !!a && a.a?.id === 'box' && !a.b &&
      a.x2 === before.nodes.sketch.x + 15 && a.y2 === before.nodes.sketch.y + 42, JSON.stringify(a));
  } finally { await p.close(); }
});

await section('Geometry undo leaves occupied IDs and a surviving detached arrow alone', async () => {
  const p = await newDaemonPage({ isolated: true });
  try {
    await openBoard(p);
    await remove(p, ['box'], ['line']);
    await p.evaluate(({ box, line }) => {
      const c = window.__canvas;
      c.addShape({ ...box, x: 550, color: 'blue' });
      c.S.strokes.push({ ...line, color: 'red' }); c.renderInk('sketch');
    }, { box, line });
    const before = await snapshot(p);
    await undo(p);
    const after = await snapshot(p);
    check('Undo keeps only the newer shape and stroke at their occupied IDs', isDeepStrictEqual(after.shapes.filter(s => s.id === 'box'), before.shapes.filter(s => s.id === 'box')) && isDeepStrictEqual(after.strokes, before.strokes));
    check('The surviving arrow does not rebind to the replacement shape', isDeepStrictEqual(after.shapes.find(s => s.id === 'arrow'), before.shapes.find(s => s.id === 'arrow')));
  } finally { await p.close(); }
});

await section('Geometry undo reconnects original owners restored in a mixed selection or eraser gesture', async () => {
  const p = await newDaemonPage({ isolated: true });
  try {
    await openBoard(p);
    const before = await snapshot(p);
    await remove(p, ['box', 'arrow'], ['line'], ['folder', 'sketch']);
    const empty = await snapshot(p);
    check('Mixed removal takes both cards and their selected geometry together', !empty.nodes.folder && !empty.nodes.sketch && !empty.shapes.length && !empty.strokes.length);
    await undo(p);
    const after = await snapshot(p);
    check('Undo restores selected ink, its sketch, the shape container, and both bindings', !!after.nodes.folder && !!after.nodes.sketch &&
      isDeepStrictEqual(after.shapes, before.shapes) && isDeepStrictEqual(after.strokes, before.strokes));

    await command(p, 'wb-tool-erase');
    const anchor = (await p.locator('.shape[data-id="box"] .hit').boundingBox())!;
    await p.mouse.move(anchor.x + anchor.width / 2, anchor.y + anchor.height / 2);
    await p.mouse.down();
    const shaft = (await p.locator('.shape[data-id="arrow"] .hit-line').boundingBox())!;
    await p.mouse.move(shaft.x + shaft.width / 2, shaft.y + shaft.height / 2);
    await p.mouse.up();
    check('An eraser gesture erases the anchor before the detached arrow', !(await snapshot(p)).shapes.length);
    await undo(p);
    check('Eraser undo restores the original order and both arrow bindings', isDeepStrictEqual((await snapshot(p)).shapes, before.shapes));
  } finally { await p.close(); }
});
