import { newDaemonPage, ORIGIN } from '../daemon.mts';
import { check, section } from '../shared.mts';

await section('Card undo keeps manual folders and Tags projections separate', async () => {
  const p = await newDaemonPage({ isolated: true });
  p.setDefaultTimeout(5000);
  const folder: FrameNode = { id: 'folder', name: 'Manual folder', kind: 'frame', mode: 'free', shape: 'folder', x: 80, y: 80, w: 500, h: 340 };
  const note: PageNode = { id: 'note', kind: 'buffer', name: 'Note', x: 135, y: 140, w: 260, h: 160, in: folder.id, tags: ['reading'], text: 'Reading notes' };
  const peer: PageNode = { ...note, id: 'peer', name: 'Peer', x: 680, in: undefined };
  const board: Board = { v: 5, nodes: { folder, note, peer }, edges: [], strokes: [], shapes: [], views: {}, cam: { x: 0, y: 0, z: 1 }, side: false, noOverlap: false };
  const card = p.locator('.node[data-id="note"]');
  const perspective = (name: 'tag' | 'manual') => p.evaluate(name => window.__canvas.perspSet(name, true), name);
  const reset = () => p.evaluate(board => {
    const C = window.__canvas;
    C.perspSet('manual', true);
    C.boardAdopt(board);
  }, board);
  const remove = async () => {
    await card.locator('.hdel').click();
    await card.waitFor({ state: 'detached' });
  };
  const undo = async () => {
    await p.evaluate(() => window.L.call('wb-selection-undo-remove', []));
    await card.waitFor({ state: 'attached' });
  };
  const parents = () => p.evaluate(() => {
    const C = window.__canvas;
    return { shown: C.S.nodes.note?.in || null, stored: (JSON.parse(C.serialize()) as Board).nodes.note?.in || null };
  });
  try {
    const headers = { etag: '"perspective-card-undo"', 'x-workbench-board-scope': 'perspective-card-undo' };
    await p.route('**/api/info', async r => { const response = await r.fetch(); await r.fulfill({ json: { ...await response.json(), edit: false } }); });
    await p.route('**/api/board', r => r.fulfill(r.request().method() === 'GET' ? { json: board, headers } : { status: 204, headers }));
    await p.goto(ORIGIN + '/');
    await p.waitForFunction(() => window.__canvas?.BOOTED && window.L?.get('wb-canvas-map'));

    await perspective('tag');
    const before = await parents();
    await remove();
    await undo();
    const inTags = await parents();
    await perspective('manual');
    const back = await parents();
    check('Undo in Tags restores the same tag folder while retaining the manual parent', before.shown && before.shown !== folder.id &&
      inTags.shown === before.shown && inTags.stored === folder.id && back.shown === folder.id, { before, inTags, back });

    await reset();
    await perspective('tag');
    await remove();
    await perspective('manual');
    await undo();
    const onManual = await parents();
    check('Undo after leaving Tags restores the original manual folder', onManual.shown === folder.id, onManual);

    await reset();
    await remove();
    await perspective('tag');
    await undo();
    const across = await parents();
    await perspective('manual');
    check('Undo after entering Tags keeps the stashed manual parent out of the projection', across.shown === null &&
      across.stored === folder.id && (await parents()).shown === folder.id, across);

    await reset();
    await perspective('tag');
    await remove();
    await perspective('manual');
    await p.evaluate(folder => {
      const C = window.__canvas;
      // Set up an ID collision without consuming the card's undo step.
      C.removeNode(folder.id);
      C.addNode({ ...folder, name: 'Replacement folder', in: null });
    }, folder);
    await perspective('tag');
    await undo();
    const replaced = await parents();
    await perspective('manual');
    check('Undo does not parent the card to a different manual folder with the same ID', replaced.stored === null &&
      (await parents()).shown === null, replaced);

    await reset();
    await remove();
    await p.evaluate(folder => {
      window.__canvas.addNode({ ...folder, id: 'note', name: 'Folder occupying the card ID', in: null });
    }, folder);
    await perspective('tag');
    await p.evaluate(() => window.L.call('wb-selection-undo-remove', []));
    const occupied = await p.evaluate(() => !!window.__canvas.S.nodes.note);
    await perspective('manual');
    const survivor = await p.evaluate(() => window.__canvas.S.nodes.note?.name);
    check('Undo cannot displace a folder hidden behind Tags that now occupies the card ID',
      !occupied && survivor === 'Folder occupying the card ID', { occupied, survivor });
  } finally { await p.close(); }
});
