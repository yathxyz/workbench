import { dpage } from '../daemon.mts';
import { check, section } from '../shared.mts';

await section('The Edwin process report is a served read-only buffer, not session control', async () => {
  const p = await dpage(true, { isolated: true });
  try {
    await p.waitForFunction(() => window.__perf?.frame?.online);
    const id = 'name:*Process List*';
    const sockets: string[] = [];
    p.on('websocket', ws => sockets.push(new URL(ws.url()).pathname));
    const before = await p.evaluate(() => Object.keys(window.__canvas.S.nodes));
    await p.evaluate(() => window.L.call('wb-edwin-process-list'));
    const report = p.locator('#v-editor:not([hidden]) .edwin-frame');
    await report.waitFor();
    const snapshot = await report.evaluate(root => {
      const b = window.Ed.E.frames.find(f => f.root === root)!.buffer;
      return { id: b.id, mode: b.mode, readOnly: b.meta.readOnly, text: b.text };
    });
    check('Process report uses the real edwind process-list producer and a read-only replica', snapshot.id === id &&
      snapshot.mode === 'special-mode' && snapshot.readOnly === 'server special buffer' &&
      /^Process\s+PID\s+Status\s+Buffer\s+Shell\s+Session\s+Command/m.test(snapshot.text), snapshot);
    await p.evaluate(() => window.__canvas.openView('editor', { kind: 'process-list' }));
    check('Reopening the process report reuses the frame, adds no card and opens no PTY or ACP viewer', await report.count() === 1 &&
      JSON.stringify(before) === JSON.stringify(await p.evaluate(() => Object.keys(window.__canvas.S.nodes))) && !sockets.some(s => /\/(acp|pty)$/.test(s)), sockets);
    await p.evaluate(() => window.__canvas.openView('outline'));
    const conflict = await p.evaluate(async id => {
      const sync = window.Ed.sync, call = sync.call, commands: string[] = [];
      try {
        sync.call = async req => { if (!req.cmd) throw new Error('Unexpected Scheme request'); commands.push(req.cmd);
          return { value: [{ id, file: null, mode: 'text-mode', readOnly: false }] }; };
        await window.__canvas.openView('editor', { kind: 'process-list' });
      } catch (e) { return { why: String(e), view: window.__canvas.S.view, commands }; }
      finally { sync.call = call; }
    }, id);
    check('A user buffer occupying the report name is not refreshed or displayed', conflict?.view === 'outline' &&
      /occupies/.test(conflict.why) && conflict.commands.join() === 'buffer-list', conflict);
  } finally { await p.close(); }
});
