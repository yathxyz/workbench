import type { Page } from 'playwright-core';
import { newDaemonPage, ORIGIN } from '../daemon.mts';
import { check, section } from '../shared.mts';

const page = (id: string, x: number, y: number, parent?: string): PageNode => ({
  id, kind: 'buffer', name: id, text: `# ${id}\nContent stays on the board.`, x, y, w: 340, h: 220, in: parent,
});
const board = (nodes: Board['nodes']): Board => ({
  v: 5, nodes, edges: [], strokes: [], shapes: [], views: {}, cam: { x: 0, y: 0, z: 1 }, side: false, noOverlap: false,
});
async function open(p: Page, data: Board) {
  const headers = { etag: '"card-undo"', 'x-workbench-board-scope': 'card-undo' };
  await p.route('**/api/info', async r => { const response = await r.fetch(); await r.fulfill({ json: { ...await response.json(), edit: false } }); });
  await p.route('**/api/board', r => r.fulfill(r.request().method() === 'GET' ? { json: data, headers } : { status: 204, headers }));
  await p.goto(ORIGIN + '/');
  await p.waitForFunction(() => window.__canvas?.BOOTED && window.L?.get('wb-canvas-map'));
}
const snapshot = (p: Page): Promise<Board> => p.evaluate(() => JSON.parse(window.__canvas.serialize()));
const undo = async (p: Page) => { await p.locator('#viewport').focus(); await p.keyboard.press('Control+z'); };
const closeCard = async (p: Page, id: string) => {
  const card = p.locator(`.node[data-id="${id}"]`);
  await card.locator('.hdel').click();
  await card.waitFor({ state: 'detached' });
};

await section('One removal undo restores a folder, a page, their arrangement and their board contents', async () => {
  const p = await newDaemonPage({ isolated: true });
  p.setDefaultTimeout(5000);
  try {
    const text = '# Heading\nContent stays on the board.\n\n# Heading\nContent stays on the board.';
    const note = { ...page('note', 210, 220, 'folder'), text, anchors: [{ id: 'keep-anchor', label: 'heading', pos: 2 }], tags: ['reading'] };
    const root: FrameNode = { id: 'root', name: 'Root', kind: 'frame', mode: 'tile', shape: 'folder', x: 100, y: 120, w: 1000, h: 540 };
    const folder: FrameNode = { id: 'folder', name: 'Folder', kind: 'frame', mode: 'free', shape: 'folder', x: 150, y: 175, w: 550, h: 440, in: 'root', order: 0 };
    const incoming = board({ root, folder, note, child: page('child', 210, 470, 'folder'), other: { ...page('other', 750, 230, 'root'), order: 1 }, loose: page('loose', 100, 730) });
    incoming.edges = [
      { id: 'incident-ref', from: 'note', to: 'child', type: 'ref' },
      { id: 'untouched', from: 'child', to: 'other', type: 'pipe' },
      { id: 'folder-edge', from: 'folder', to: 'other', type: 'pipe' },
    ];
    const pts: Stroke['pts'] = [[5, 6, 0.6], [28, 16, 0.6], [52, 33, 0.6]];
    incoming.strokes = [
      { id: 'ink-note', owner: 'note', aid: 'keep-anchor', color: 'ink', size: 2, sim: true, pts },
      { id: 'ink-bg', owner: null, color: 'ink', size: 2, sim: true, pts },
      { id: 'ink-folder', owner: 'folder', color: 'ink', size: 2, sim: true, pts },
    ];
    incoming.shapes = [{ id: 'pointer', type: 'arrow', color: 'ink', seed: 1, x1: 9, y1: 10, x2: 11, y2: 12,
      a: { id: 'note', dx: 13, dy: 17 }, b: { id: 'other', dx: 10, dy: 26 } }];
    incoming.desks = [{ slot: 1, name: 'Shared', members: { note: [15, 25, 350, 230], child: null }, saved: { members: { folder: null, note: [35, 45, 360, 240] } } }];
    incoming.sticky = ['note', 'loose'];
    await open(p, incoming);
    const before = await snapshot(p);
    await p.evaluate(() => { window.__canvas.pickToggle('folder', true); window.__canvas.pickToggle('note', true); });
    await p.locator('#viewport').focus(); await p.keyboard.press('Delete');
    const removed = await snapshot(p);
    check('Delete removes both selected items, lifts their remaining child, and asks no confirmation',
      !removed.nodes.note && !removed.nodes.folder && removed.nodes.child.in === 'root' && await p.locator('dialog:modal').count() === 0, removed.nodes);
    check('An arrow stays at the removed card’s endpoint until it can bind to the card again',
      !removed.shapes[0].a && removed.shapes[0].x1 === before.nodes.note.x + 13 && removed.shapes[0].y1 === before.nodes.note.y + 17, removed.shapes);
    await p.evaluate(() => {
      const c = window.__canvas;
      c.moveTree(c.S.nodes.loose, 91, 23);
      c.S.shapes[0].text = 'later annotation';
    });
    await undo(p);
    const after = await snapshot(p);
    const geometry = (n: BoardNode | undefined) => n && [n.x, n.y, n.w, n.h, n.in, n.order, n.tile];
    check('One undo restores the exact card rectangles, folder membership, order and tile slots',
      ['root', 'folder', 'note', 'child', 'other'].every(id => JSON.stringify(geometry(after.nodes[id])) === JSON.stringify(geometry(before.nodes[id]))));
    const restored = after.nodes.note as PageNode | undefined;
    check('The restored page shows its content and retains its persisted text, anchors and tags',
      JSON.stringify(restored?.anchors) === JSON.stringify((before.nodes.note as PageNode).anchors) && restored?.tags?.[0] === 'reading' &&
      restored?.text === note.text && (await p.locator('.node[data-id="note"] .ro-text').textContent()) === note.text);
    check('Undo reattaches strokes and links in order, and only repairs the binding on a later-edited arrow',
      JSON.stringify(after.strokes) === JSON.stringify(before.strokes) && JSON.stringify(after.edges) === JSON.stringify(before.edges) &&
      JSON.stringify(after.shapes[0].a) === JSON.stringify(before.shapes[0].a) && after.shapes[0].x1 === before.shapes[0].x1 &&
      after.shapes[0].text === 'later annotation');
    check('Undo restores shared and saved desk membership and sticky order without moving an unrelated card',
      JSON.stringify(after.desks?.[0].members.note) === JSON.stringify(before.desks?.[0].members.note) &&
      JSON.stringify(after.desks?.[0].saved?.members.note) === JSON.stringify(before.desks?.[0].saved?.members.note) &&
      after.desks?.[0].saved?.members.folder === null && JSON.stringify(after.sticky) === JSON.stringify(before.sticky) &&
      after.nodes.loose.x === before.nodes.loose.x + 91 && after.nodes.loose.y === before.nodes.loose.y + 23);
    const mark = await p.evaluate(async () => {
      const c = window.__canvas, n = c.S.nodes.note as PageNode;
      if (!c.pageEdit(n, 3, 4, 'X')) return null;
      await window.L.call('wb-card-remove', ['note']);
      await window.L.call('wb-selection-undo-remove', []);
      return (c.S.nodes.note as PageNode | undefined)?.anchors?.[0]?.pos;
    });
    check('Removing an edited page does not relocate its live mark to a repeated quotation on undo', mark === 2, mark);
  } finally { await p.close(); }
});

await section('The close button records one device-local undo, not a way to rewrite an adopted board', async () => {
  const p = await newDaemonPage({ isolated: true });
  p.setDefaultTimeout(5000);
  try {
    await open(p, board({ left: page('left', 90, 150), right: page('right', 570, 150) }));
    await closeCard(p, 'left'); await closeCard(p, 'right');
    await undo(p); await undo(p);
    const once = await snapshot(p);
    check('Only the last card removed with a close button comes back', !once.nodes.left && once.nodes.right?.name === 'right');
    await closeCard(p, 'right');
    await p.evaluate(n => window.__canvas.addNode(n), { ...page('right', 620, 240), name: 'Occupant' });
    await undo(p);
    check('An occupied id keeps the replacement card untouched', (await snapshot(p)).nodes.right?.name === 'Occupant');
    await closeCard(p, 'right');
    await p.evaluate(b => window.__canvas.boardAdopt(b), board({ current: page('current', 160, 260) }));
    await undo(p);
    const adopted = await snapshot(p);
    check('Undo from before board adoption does not resurrect a card into the new board data',
      adopted.nodes.current?.name === 'current' && !adopted.nodes.right && !adopted.nodes.left);
  } finally { await p.close(); }
});

await section('Card undo keeps separate Board, desk and scratch-overlay positions', async () => {
  const p = await newDaemonPage({ isolated: true });
  p.setDefaultTimeout(5000);
  try {
    const desk = page('desk-card', 130, 170), overlay = page('overlay-card', 650, 220);
    const incoming = board({ [desk.id]: desk, [overlay.id]: overlay });
    incoming.desks = [{ slot: 1, name: 'Layout', members: { [desk.id]: [530, 330, 390, 240] } }];
    await open(p, incoming);
    await p.evaluate(() => window.__canvas.deskGo(1, true));
    await closeCard(p, desk.id);
    await p.evaluate(() => window.__canvas.deskGo(0, true));
    await undo(p);
    const fromDesk = await snapshot(p);
    check('Undo after leaving the desk restores the Board and shared desk rectangles independently',
      fromDesk.nodes[desk.id]?.x === desk.x && fromDesk.nodes[desk.id]?.y === desk.y &&
      JSON.stringify(fromDesk.desks?.[0].members[desk.id]) === JSON.stringify(incoming.desks[0].members[desk.id]));

    await p.evaluate(id => {
      const c = window.__canvas;
      c.pickToggle(id, true); c.ovlSend(); c.ovlToggle();
    }, overlay.id);
    const pose = (id: string) => {
      const { x, y, w, h } = window.__canvas.S.nodes[id];
      return [x, y, w, h];
    };
    const shown = await p.evaluate(pose, overlay.id);
    await closeCard(p, overlay.id);
    await undo(p);
    const restored = await p.evaluate(pose, overlay.id);
    check('Undo restores the scratch-overlay membership and its displayed position',
      JSON.stringify(restored) === JSON.stringify(shown) && await p.locator('.node.ovl[data-id="overlay-card"]').count() === 1);
    await p.evaluate(() => window.__canvas.ovlToggle());
    const onBoard = await snapshot(p);
    check('Hiding the restored overlay returns the card to its own saved Board rectangle',
      onBoard.nodes[overlay.id]?.x === overlay.x && onBoard.nodes[overlay.id]?.y === overlay.y &&
      onBoard.nodes[overlay.id]?.w === overlay.w && onBoard.nodes[overlay.id]?.h === overlay.h);
  } finally { await p.close(); }
});

await section('Layout undo cannot overwrite an adopted move', async () => {
  const p = await newDaemonPage({ isolated: true });
  try {
    await open(p, board({ left: page('left', 100, 160), right: page('right', 970, 440) }));
    await p.evaluate(() => window.L.call('wb-compact'));
    const arrived = await snapshot(p);
    arrived.nodes.right.x = 746; arrived.nodes.right.y = 391;
    await p.evaluate(data => window.__canvas.boardAdopt(data), arrived);
    await p.locator('#viewport').focus(); await p.keyboard.press('Control+z');
    const node = (await snapshot(p)).nodes.right;
    check('Ctrl-Z leaves the collaborator’s adopted position intact', node.x === 746 && node.y === 391, [node.x, node.y]);

    await p.evaluate(() => {
      window.L.call('wb-compact');
      const C = window.__canvas, replacement = { ...C.S.nodes.right, name: 'Different card', x: 731, y: 389 };
      C.removeNode('right'); C.addNode(replacement);
    });
    await undo(p);
    const replacement = (await snapshot(p)).nodes.right;
    check('Layout undo does not move another card that reused the ID', replacement.x === 731 && replacement.y === 389, [replacement.x, replacement.y]);
  } finally { await p.close(); }
});

await section('Card and owned-ink undo respect IDs used by newer canvas shapes', async () => {
  const p = await newDaemonPage({ isolated: true });
  try {
    const data = board({ note: page('note', 100, 160) });
    data.strokes = [{ id: 'annot', owner: 'note', color: 'ink', size: 2, sim: true, pts: [[5, 6, 0.6], [28, 16, 0.6]] }];
    await open(p, data);
    for (const id of ['annot', 'note']) {
      await closeCard(p, 'note');
      await p.evaluate(id => window.__canvas.S.shapes.push({ id, type: 'rect', seed: 1, color: 'ink', x: 60, y: 100, w: 40, h: 40 }), id);
      await undo(p);
      const b = await snapshot(p);
      check(`Newer shape ${id} is not shadowed by a restored ${id === 'note' ? 'card' : 'stroke'}`,
        b.shapes.some(s => s.id === id) && !b.strokes.some(s => s.id === 'annot') && !!b.nodes.note === (id !== 'note'));
    }
  } finally { await p.close(); }
});
