import fs from 'node:fs';
import path from 'node:path';
import { H, ORIGIN, dpage, newDaemonPage } from '../daemon.mts';
import { withRecordService } from '../record-service.mts';
import { check, section } from '../shared.mts';

await section('Editor Today without a journal service', async () => {
  const day = '2092-06-11';
  for (const sameName of [false, true]) {
    const p = await newDaemonPage({ isolated: true });
    try {
      await p.clock.setFixedTime(new Date(2092, 5, 11, 12));
      await p.route('**/api/info', async r => { const response = await r.fetch(); await r.fulfill({ json: { ...await response.json(), edit: false } }); });
      const page = (id: string, name: string) => ({ id, kind: 'buffer', name, text: 'Board page only.', x: 80, y: 80, w: 300, h: 220 });
      const headers = { etag: '"journal-fixture"', 'x-workbench-board-scope': 'journal-fixture' };
      await p.route('**/api/board', r => r.fulfill(r.request().method() === 'GET' ? { headers, json: {
        v: 5, nodes: { first: page('first', 'Starting page'), ...(sameName && { today: page('today', day) }) }, edges: [], strokes: [], shapes: [], views: {}, cam: { x: 0, y: 0, z: 1 },
      } } : { status: 204, headers }));
      await p.goto(ORIGIN + '/'); await p.waitForFunction(() => window.__canvas?.BOOTED && window.L?.get('wb-open-today'));
      const state = await p.evaluate(async () => {
        const c = window.__canvas; await c.openView('editor', { kind: 'page', id: 'first' });
        const ids = () => Object.keys(c.S.nodes).sort().join(); const before = ids();
        let error = ''; try { await window.L.call('wb-open-today'); } catch (e) { error = String(e); }
        return { before, after: ids(), editor: c.ED.node?.id, error };
      });
      check(sameName ? 'Editor Today does not substitute a same-named board page for the journal' : 'Editor Today does not create a card without the journal service',
        state.before === state.after && state.editor === 'first' && /journal.*(?:unavailable|connect)/i.test(state.error), state);
    } finally { await p.close(); }
  }
});

await section('A slow journal lookup yields to a newer navigation still in preparation', () => withRecordService(async brain => {
  const p = await dpage(true, { isolated: true });
  const day = '2092-06-12', journal = path.join(H.notesDir, 'journal'), created = ['org', 'md'].map(ext => path.join(journal, `${day}.${ext}`)).filter(f => !fs.existsSync(f));
  try {
    await p.waitForFunction(() => window.__perf?.frame?.online);
    await p.clock.setFixedTime(new Date(2092, 5, 12, 12));
    const result = await p.evaluate(async id => {
      const c = window.__canvas, sync = window.Ed.sync, call = sync.call, fetch = window.fetch;
      await c.openView('editor', { kind: 'scratch', id: 'journal-navigation' });
      const origin = c.ED.frame;
      const first = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
      const second = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
      // Gate the two real replies after they have arrived, before the respective view consumes them.
      sync.call = async req => { const r = await call(req); if (req.cmd === 'notes-journal') { first.resolve(); await finish.promise; } return r; };
      window.fetch = async (...args) => { const r = await fetch(...args); if (new URL(r.url).pathname.endsWith('/records/' + id)) { second.resolve(); await release.promise; } return r; };
      try {
        const today = Promise.resolve(window.L.call('wb-open-today'));
        await Promise.race([first.promise, today.then(() => { throw new Error('Journal lookup did not run'); })]);
        const records = c.openView('records', { kind: 'brain', id });
        await Promise.race([second.promise, records.then(() => { throw new Error('Record lookup did not run'); })]);
        finish.resolve(); await today;
        const intermediate = c.ED.frame === origin;
        release.resolve(); await records;
        return { intermediate, view: document.body.dataset.view };
      } finally { release.resolve(); finish.resolve(); sync.call = call; window.fetch = fetch; }
    }, brain.record.id);
    check('The older journal never mounts, and the later visit to Records completes', result.intermediate && result.view === 'records', result);
  } finally { await p.close(); for (const f of created) fs.rmSync(f, { force: true }); }
}));
