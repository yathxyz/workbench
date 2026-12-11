import fs from 'node:fs';
import path from 'node:path';
import { check, section, until } from '../shared.mts';
import { ctx, dpage, H, ORIGIN, settled } from '../daemon.mts';

await section('Editor binding', async () => {
  const p = await dpage(); p.setDefaultTimeout(5000);
  const a = 'editor-binding-a.md', b = 'editor-binding-b.md';
  const ap = path.join(H.notesDir, a), bp = path.join(H.notesDir, b);
  const ids: string[] = [];
  try {
    await p.bringToFront();
    await p.waitForFunction(() => window.__perf?.frame?.online);
    fs.writeFileSync(ap, 'Contents from A'); fs.writeFileSync(bp, 'Contents from B');
    const result = await p.evaluate(async ({ a, b, ap }) => {
      const C = window.__canvas, Ed = window.Ed;
      const select = async (frame: EdwinFrame) => {
        // Retargeting can release B's last frame. Visit its current replica, not a killed buffer.
        const B = await Ed.sync.open(b);
        Ed.withFrame(frame, () => window.L.call('set-window-buffer', [frame.sel, B]));
      };
      await C.openView('editor', { kind: 'file', path: ap });
      const canonical = C.ED.frame!.buffer.id;
      await select(C.ED.frame!);
      const changed = C.ED.frame!.buffer.id;
      await C.openView('editor', { kind: 'file', path: ap });
      const requested = C.ED.frame!.buffer.id;
      await select(C.ED.frame!);
      await C.openView('graph'); await C.openView('editor');
      const deadline = performance.now() + 2000;
      while (!C.ED.frame && performance.now() < deadline) await new Promise<void>(r => requestAnimationFrame(() => r()));
      const restored = C.ED.frame?.buffer.id;
      if (C.ED.frame) await select(C.ED.frame);
      await C.openView('editor', { kind: 'buffer', id: a });
      await select(C.ED.frame!);
      await C.openView('editor', { kind: 'buffer', id: a });
      return { canonical, changed, requested, restored, requestedId: C.ED.frame!.buffer.id };
    }, { a, b, ap });
    check('Explicit Editor requests reselect the canonical file and buffer, not the current Edwin window buffer',
      result.canonical === a && result.changed === b && result.requested === a && result.requestedId === a, result);
    check('Returning to the Editor restores the requested file, not a transient Edwin buffer', result.restored === a, result);

    const id = await p.evaluate(a => window.__canvas.addNode({ kind: 'buffer', name: 'Adopted Editor page',
      buf: a, snap: 'snapshot A', x: -35000, y: -35000, w: 440, h: 320 }).id, a);
    ids.push(id);
    const adoption = await p.evaluate(async ({ id, a, b }) => {
      const C = window.__canvas, Ed = window.Ed;
      await C.openView('editor', { kind: 'page', id });
      const A = C.ED.frame!.buffer, B = await Ed.sync.open(b);
      Ed.withFrame(C.ED.frame!, () => window.L.call('set-window-buffer', [C.ED.frame!.sel, B]));
      const changed = C.ED.frame!.buffer === B;
      await C.openView('editor', { kind: 'page', id, pos: 4 });
      const pageSelected = changed && C.ED.frame!.buffer.id === a && C.ED.frame!.point() === 4;
      if (!pageSelected) window.L.call('set-window-buffer', [C.ED.frame!.sel, A]);
      await new Promise<void>(r => requestAnimationFrame(() => r()));
      const root = C.ED.frame!.root;
      Ed.applyOps(A, [[A.text.length, '', ' + pending edit']], 'local');
      const board: Board = JSON.parse(C.serialize()), n = board.nodes[id] as PageNode;
      n.buf = b; n.snap = 'snapshot B';
      C.boardAdopt(board);
      return { pageSelected, pending: !!A.inflight || !!A.queue?.length, oldClosed: !root.isConnected,
        replicaAlive: Ed.sync.buffers.get(A.id) === A, adopted: C.S.nodes[id].buf };
    }, { id, a, b });
    const rebound = await until(() => p.evaluate(({ id, b }) => {
      const C = window.__canvas, frame = C.ED.frame;
      return C.S.nodes[id] === C.ED.node && frame?.buffer.id === b && frame.buffer.text === 'Contents from B';
    }, { id, b }), 2500, 40);
    check('Requesting the current Editor page selects its actual buffer and point', adoption.pageSelected, adoption);
    check('An adopted page binding replaces the live Editor frame without dropping pending edits on the old replica',
      adoption.adopted === b && adoption.pending && adoption.replicaAlive && adoption.oldClosed && rebound, { ...adoption, rebound });
    const edit = await p.evaluate(async a => (await window.Ed.sync.open(a)).text, a);
    check('The previous replica still has its edit after rebinding', edit === 'Contents from A + pending edit', edit);
    await p.waitForFunction(a => {
      const replica = window.Ed.sync.buffers.get(a);
      return !replica || (!replica.inflight && !replica.queue?.length);
    }, a);

    const removed = await p.evaluate(async ({ id, a }) => {
      const C = window.__canvas, Ed = window.Ed, open = Ed.sync.open;
      await C.openView('graph');
      const retarget: Board = JSON.parse(C.serialize()); (retarget.nodes[id] as PageNode).buf = a;
      C.boardAdopt(retarget);
      const existing = Ed.sync.buffers.get(a); if (existing) Ed.sync.close(existing);
      const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>(), replied = Promise.withResolvers<void>();
      Ed.sync.open = (id, opts) => id !== a ? open(id, opts) : (started.resolve(), finish.promise.then(async () => {
        try { return await open(id, opts); } finally { replied.resolve(); }
      }));
      try {
        const opening = C.openView('editor', { kind: 'page', id }).catch(() => {});
        await Promise.race([started.promise, new Promise((_, reject) => setTimeout(() => reject(new Error('Page open did not reach Edwin')), 2500))]);
        const board: Board = JSON.parse(C.serialize()); delete board.nodes[id]; C.boardAdopt(board);
        finish.resolve(); await Promise.all([opening, replied.promise]);
        await new Promise<void>(r => requestAnimationFrame(() => requestAnimationFrame(() => r())));
        return { hasPage: !!C.ED.node, hasFrame: !!C.ED.frame, content: document.querySelector('#ed-host')!.textContent,
          crumb: document.querySelector('#ed-crumb')!.textContent, view: document.body.dataset.view };
      } finally { finish.resolve(); Ed.sync.open = open; }
    }, { id, a });
    check('Adoption removing a page clears the Editor and cancels its pending launch',
      removed.view === 'editor' && !removed.hasPage && !removed.hasFrame && !removed.content && !removed.crumb, removed);
  } finally {
    try { await p.evaluate(ids => { for (const id of ids) if (window.__canvas.S.nodes[id]) window.__canvas.removeNode(id); }, ids); await settled(p); }
    finally { await p.close(); fs.rmSync(ap, { force: true }); fs.rmSync(bp, { force: true }); }
  }
});

await section('Read-only Editor binding', async () => {
  const p = await ctx.newPage(); p.setDefaultTimeout(5000);
  let id: string | undefined;
  try {
    await p.route('**/api/info', async r => {
      const response = await r.fetch();
      await r.fulfill({ json: { ...await response.json(), edit: false } });
    });
    await p.goto(ORIGIN + '/');
    await p.waitForFunction(() => window.__canvas?.BOOTED);
    id = await p.evaluate(async () => {
      const C = window.__canvas, page = C.addNode({
        kind: 'buffer', name: 'Read-only adoption', buf: 'preview-a.md', snap: 'Cached A', x: 50, y: 50, w: 440, h: 320,
      });
      await C.openView('editor', { kind: 'page', id: page.id });
      return page.id;
    });
    const preview = p.locator('#ed-host pre');
    const before = await preview.textContent();
    await p.evaluate(id => {
      const C = window.__canvas, board: Board = JSON.parse(C.serialize()), n = board.nodes[id!] as PageNode;
      n.buf = 'preview-b.md'; n.snap = 'Cached B';
      C.boardAdopt(board);
    }, id);
    check('Adoption updates a read-only Editor preview and its file label together',
      before === 'Cached A' && await preview.textContent() === 'Cached B' &&
      (await p.locator('#ed-host .fr-off').textContent())!.includes('preview-b.md') &&
      await p.locator('#ed-host .edwin-frame').count() === 0);
  } finally {
    try { if (id) await p.evaluate(id => window.__canvas.removeNode(id!), id); await settled(p); } finally { await p.close(); }
  }
});
