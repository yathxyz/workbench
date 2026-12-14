import { newDaemonPage, ORIGIN } from '../daemon.mts';
import { check, section } from '../shared.mts';

await section('The Edwin process report is a read-only view, not session control', async () => {
  const p = await newDaemonPage({ isolated: true }); p.setDefaultTimeout(5000);
  const named = 'name:*Process List*', draft = 'A user owns this 8254 draft';
  const report = p.locator('#v-editor:not([hidden]) .edwin-frame');
  const header = /^Process\s+PID\s+Status\s+Buffer\s+Shell\s+Session\s+Command/m;
  const sockets: string[] = [], messages: string[] = [];
  const reportFrames = new Set<number>();
  let initialRead: string | undefined, initialText: string | undefined;
  p.on('websocket', ws => {
    const path = new URL(ws.url()).pathname; sockets.push(path);
    if (path.endsWith('/edit')) ws.on('framereceived', f => {
      const m = JSON.parse(String(f.payload));
      if (initialRead !== undefined && m.t === 'result' && m.rid === initialRead) initialText = m.value?.text;
    });
    ws.on('framesent', f => {
      if (/\/(pty|acp)$/.test(path)) messages.push(path);
      if (path.endsWith('/edit')) {
        const m = JSON.parse(String(f.payload));
        if (m.t === 'pong') return;
        // The first read has no real frame. Edwin retires that request owner when the
        // mounted report next reads; this neither mutates a buffer nor controls a process.
        if (m.t === 'editor-frame-close' && Object.keys(m).length === 2 && reportFrames.delete(m.frame)) return;
        if (m.t === 'call' && m.cmd === 'process-report') {
          initialRead ??= m.rid;
          if (Number.isSafeInteger(m.frame)) reportFrames.add(m.frame);
        }
        messages.push(m.t === 'call' ? m.cmd ?? 'Scheme form' : m.t);
      }
    });
  });
  const open = () => p.evaluate(() => window.__canvas.openView('editor', { kind: 'process-list' }));
  const leave = () => p.evaluate(() => window.__canvas.openView('outline'));
  const discardNamed = () => p.evaluate(async named => {
    const s = window.Ed.sync;
    if ((await s.call({ cmd: 'buffer-list', args: [], ctx: {} })).value.some((b: { id: string }) => b.id === named)) {
      const r = await s.call({ cmd: 'kill-buffer', args: [named], ctx: {} });
      if (r.error) throw new Error(r.error.report);
    }
  }, named);
  const makeDraft = () => p.evaluate(async named => {
    const s = window.Ed.sync, b = await s.open(named, { create: true });
    const r = await s.call({ form: '(insert "A user owns this 8254 draft")', buf: named, ctx: {} });
    if (r.error) throw new Error(r.error.report);
    s.close(b);
  }, named);
  const snapshot = () => report.evaluate(el => {
    const b = window.Ed.E.frames.find(f => f.root === el)!.buffer as EdwinBuffer & { readOnly: boolean };
    return { text: b.text, mode: b.mode, readOnly: b.readOnly };
  });
  try {
    await p.route('**/api/board', r => r.fulfill(r.request().method() === 'GET'
      ? { json: { v: 5, nodes: {}, edges: [], strokes: [], shapes: [], views: {}, cam: { x: 0, y: 0, z: 1 } }, headers: { etag: '"process-report"' } }
      : { status: 204 }));
    await p.goto(ORIGIN + '/');
    await p.waitForFunction(() => window.__canvas?.BOOTED && window.__perf?.frame?.online);
    const before = await p.evaluate(() => Object.keys(window.__canvas.S.nodes));
    const localDraft = await p.evaluateHandle(() => {
      const b = window.L.call('get-buffer-create', ['*Process List*']) as EdwinBuffer;
      b.text = 'Private browser draft 8254'; return b;
    });
    await p.clock.install();
    sockets.length = messages.length = 0;
    await p.evaluate(() => window.L.call('wb-edwin-process-list'));
    const original = await report.evaluateHandle(el => {
      const frame = window.Ed.E.frames.find(f => f.root === el)!;
      return { frame, buffer: frame.buffer };
    });
    const initial = await snapshot();
    check('Process report displays the native daemon text verbatim in a read-only Edwin buffer', header.test(initial.text) &&
      initial.text === initialText && initial.mode === 'special-mode' && initial.readOnly, initial);
    await open();
    check('Reopening keeps the original mounted Edwin frame and buffer', await original.evaluate(({ frame, buffer }) =>
      frame.root.isConnected && window.__canvas.ED.frame === frame && frame.buffer === buffer));
    check('Opening and refreshing the report issues only report reads, adds no card and sends no PTY/ACP messages',
      messages.includes('process-report') && messages.every(m => m === 'process-report') && !sockets.some(s => /\/(acp|pty)$/.test(s)) &&
      JSON.stringify(before) === JSON.stringify(await p.evaluate(() => Object.keys(window.__canvas.S.nodes))), { sockets, messages });

    // An older host answers unknown commands with a protocol error. Exercise
    // the same real transport without launching or controlling any process.
    const oldHost = await p.evaluateHandle(() => {
      const s = window.Ed.sync, call = s.call;
      s.call = req => call(req.cmd === 'process-report' ? { ...req, cmd: 'unsupported-report-8254' } : req);
      return () => { s.call = call; };
    });
    await p.clock.fastForward(2000);
    await report.getByText('This edwind does not provide the read-only Workbench process report.', { exact: false }).first().waitFor();
    await oldHost.evaluate(restore => restore());
    await p.clock.fastForward(2000);
    await p.waitForFunction(() => window.__canvas.ED.frame?.buffer.text.startsWith('Process '));
    check('Visible inventory recovers in the same frame after an unsupported read', await original.evaluate(({ frame, buffer }) =>
      window.__canvas.ED.frame === frame && frame.buffer === buffer && frame.root.isConnected));

    await leave();
    messages.length = 0;
    await p.clock.fastForward(5000);
    check('No hidden report reads or retained presentation after leaving Editor', !messages.includes('process-report') &&
      await original.evaluate(({ frame, buffer }) => !frame.root.isConnected && !window.Ed.E.buffers.includes(buffer)));
    check('Leaving the report leaves the same-named browser draft live and untouched',
      await localDraft.evaluate(b => window.Ed.E.buffers.includes(b) && b.text === 'Private browser draft 8254'));
    await discardNamed(); await makeDraft();
    await p.evaluate(() => window.__canvas.openView('editor'));
    const resumed = await snapshot();
    check('Resuming Editor reopens the process report, not a replacement writable draft', resumed.readOnly &&
      header.test(resumed.text) && !resumed.text.includes(draft), resumed);

    await leave(); await discardNamed();
    // Pause the actual producer request, after any preflight inventory. A
    // second request can now put a real writable buffer in the daemon's slot.
    const gate = await p.evaluateHandle(() => {
      const s = window.Ed.sync, call = s.call, reached = Promise.withResolvers<void>(), go = Promise.withResolvers<void>();
      s.call = async req => {
        if (req.cmd === 'list-processes' || req.cmd === 'process-report') { reached.resolve(); await go.promise; }
        return call(req);
      };
      return { reached: reached.promise, release: () => { s.call = call; go.resolve(); } };
    });
    const opening = open();
    try {
      if (!await Promise.race([gate.evaluate(g => g.reached).then(() => true), opening.then(() => false)]))
        throw new Error('The visit completed without consulting the process inventory');
      await makeDraft();
    } finally { await gate.evaluate(g => g.release()); }
    await opening;
    const raced = await snapshot(), stored = await p.evaluate(async named => {
      const r = await window.Ed.sync.call({ form: '(buffer-string)', buf: named, ctx: {} });
      if (r.error) throw new Error(r.error.report); return JSON.parse(r.value) as string;
    }, named);
    check('A draft created during report resolution is neither overwritten nor presented', stored === draft &&
      raced.readOnly && header.test(raced.text) && !raced.text.includes(draft), { stored, raced });
    const other = await report.evaluateHandle(el => {
      const { Ed } = window, buffer = Ed.E.frames.find(f => f.root === el)!.buffer;
      const frame = Ed.makeFrame(document.createElement('div'), { buffer, kind: 'card', fontSize: 14 });
      return { buffer, frame };
    });
    await leave();
    check('Leaving Editor preserves a report deliberately displayed in another Edwin frame', await other.evaluate(({ buffer, frame }) =>
      frame.buffer === buffer && window.Ed.E.buffers.includes(buffer)));
    await other.evaluate(({ frame }) => frame.destroy());
  } finally { try { await discardNamed(); } finally { await p.close(); } }
});
