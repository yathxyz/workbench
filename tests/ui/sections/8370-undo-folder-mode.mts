import type { Page } from 'playwright-core';
import { check, section, until } from '../shared.mts';
import { ORIGIN, newDaemonPage } from '../daemon.mts';

// N99 (F-A34): Ctrl-Z after a folder was tiled or folded.
const card = (id: string, x: number, y: number, w: number, h: number): PageNode => ({ id, kind: 'buffer', name: id, text: id, x, y, w, h, in: 'folder' });
await section('Undo of tiling and folding a folder', async () => {
  const p = await newDaemonPage({ isolated: true });
  const folder: FrameNode = { id: 'folder', name: 'Folder', kind: 'frame', mode: 'free', shape: 'folder', x: 200, y: 160, w: 900, h: 560 };
  const data: Board = { v: 5, nodes: { folder, one: card('one', 230, 210, 260, 180), two: card('two', 560, 250, 300, 240), three: card('three', 250, 470, 220, 200) },
    edges: [], strokes: [], shapes: [{ id: 'mark', type: 'rect', color: 'ink', seed: 1, x: 900, y: 600, w: 80, h: 60 }], views: {}, cam: { x: 0, y: 0, z: 1 }, side: false, noOverlap: false };
  const headers = { etag: '"undo-folder"', 'x-workbench-board-scope': 'undo-folder' };
  const boot = async () => { await p.goto(ORIGIN + '/'); await p.waitForFunction(() => window.__canvas?.BOOTED); };
  const board = async (page: Page) => JSON.parse(await page.evaluate(() => window.__canvas.serialize())) as Board;
  const undo = async () => { await p.locator('#viewport').focus(); await p.keyboard.press('Control+z'); };
  // Only what the undo should put back: the order of a node's fields does not matter.
  const layout = (b: Board) => Object.fromEntries(Object.values(b.nodes).map(n => [n.id, { x: n.x, y: n.y, w: n.w, h: n.h, ...(n.kind === 'frame' && { mode: n.mode, packed: n.packed ?? false }) }]));
  const shown = () => p.evaluate(() => ['one', 'two', 'three'].filter(id => { const e = document.querySelector<HTMLElement>(`.node[data-id="${id}"]`); return !!e && getComputedStyle(e).display !== 'none' && getComputedStyle(e).visibility !== 'hidden'; }));
  const button = (mode: string) => p.locator(`.frame[data-id="folder"] .fmodes [data-m="${mode}"]`);
  try {
    await p.route('**/api/info', async r => { const response = await r.fetch(); await r.fulfill({ json: { ...await response.json(), edit: false } }); });
    await p.route('**/api/board', r => r.fulfill(r.request().method() === 'GET' ? { json: data, headers } : { status: 204, headers }));
    await boot(); const before = layout(await board(p));
    await button('tile').click(); const tiled = layout(await board(p)); await undo(); const undone = await board(p);
    check('N99: undo after tiling gives back the places, the sizes and the folder\'s own mode',
      JSON.stringify(tiled) !== JSON.stringify(before) && JSON.stringify(layout(undone)) === JSON.stringify(before), JSON.stringify({ before, undone: layout(undone) }));
    // Work goes on: an item is resized, and then the folder is set free.
    await p.evaluate(() => { const C = window.__canvas; C.nodeResized(C.S.nodes.one); });
    const later = layout(await board(p));
    if ((undone.nodes.folder as FrameNode).mode === 'tile') await button('free').click();
    check('N99: the arrangement stays the undone one when the folder is laid out again',
      JSON.stringify(layout(await board(p))) === JSON.stringify(before), JSON.stringify({ before, later, 'set free': layout(await board(p)) }));

    await boot(); await p.evaluate(() => window.__canvas.activate('folder')); await p.locator('#viewport').focus();
    await p.keyboard.press('Tab'); const folded = layout(await board(p)), hidden = await shown(); await undo();
    await until(async () => (await shown()).length === 3, 1000);
    const open = layout(await board(p));
    check('N99: undo after folding opens the folder again and shows its cards',
      !hidden.length && JSON.stringify(open) === JSON.stringify(before) && (await shown()).length === 3, JSON.stringify({ folded: folded.folder, undone: open.folder, before: before.folder, hidden, shown: await shown() }));
    await p.evaluate(() => { const C = window.__canvas; C.boardAdopt(JSON.parse(C.serialize())); });
    check('N99: and it is still so when the board is taken over again', JSON.stringify(layout(await board(p))) === JSON.stringify(before), JSON.stringify(layout(await board(p)).folder));
  } finally { await p.close(); }
});
