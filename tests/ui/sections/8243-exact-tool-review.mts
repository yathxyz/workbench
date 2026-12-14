import type { WebSocketRoute } from 'playwright-core';
import { H, newDaemonPage, ORIGIN } from '../daemon.mts';
import { routeSocket } from '../native-socket.mts';
import { check, section } from '../shared.mts';

type Body<E = JournalEvent> = E extends JournalEvent ? Omit<E, 'seq' | 'ts'> : never;

await section('Reviews use the exact captured file, tool occurrence and journal token', async () => {
  const p = await newDaemonPage({ isolated: true });
  p.setDefaultTimeout(5000);
  const sid = 'exact_review_8243', epoch = Date.now(), cwd = '/review-fixture';
  const info: AcpInfo = { sid, cwd, kind: 'acp', createdAt: epoch, updatedAt: epoch, host: H.host, alive: true,
    viewers: 0, fault: null, state: 'idle', acp: { activity: 'none', agent: 'fixture', agentSessionId: sid + '_agent',
      title: sid, headSeq: 0, seenSeq: 0, modeId: null, last: null, pending: [], revivable: false } };
  let acp: WebSocketRoute, seq = 0;
  const event = (body: Body) => acp.send(JSON.stringify({ t: 'ev', ev: { ...body, seq: ++seq, ts: epoch + seq } }));
  const message = (messageId: string, text: string) => event({ e: 'update', update: { sessionUpdate: 'agent_message_chunk', messageId, content: { type: 'text', text } } });
  const tool = (id: string, paths: string[], title: string) => event({ e: 'update', update: { sessionUpdate: 'tool_call',
    toolCallId: id, title, status: 'completed', locations: paths.map(path => ({ path })),
    content: [{ type: 'diff', path: 'example.md', oldText: 'first', newText: 'second' }] } });
  await p.route('**/api/board', r => r.request().method() === 'GET'
    ? r.fulfill({ json: { v: 5, nodes: {}, edges: [], strokes: [], shapes: [], views: {}, cam: { x: 0, y: 0, z: 1 } }, headers: { etag: '"exact-review-8243"' } })
    : r.fulfill({ status: 204 }));
  await routeSocket(p, /\/rpc$/, ws => {
    const real = ws.connectToServer();
    real.onMessage(raw => {
      const m = JSON.parse(String(raw)) as HubMsg;
      if (m.t === 'sessions') ws.send(JSON.stringify({ ...m, sessions: [...m.sessions, info] })); else ws.send(raw);
    });
  });
  await routeSocket(p, /\/acp$/, ws => ws.onMessage(raw => {
    const m: AcpClientMsg = JSON.parse(String(raw));
    if (m.t !== 'open' || m.id !== sid) return;
    acp = ws;
    ws.send(JSON.stringify({ t: 'hello', status: 'attached', info, head: 0, from: 1, reset: true }));
    ws.send(JSON.stringify({ t: 'replayed', head: 0, truncated: false }));
  }));
  const input = p.locator('#mesh-detail .ag-reader .ed-input');
  const confirm = p.locator('dialog.host-confirm:modal');
  const dialogs = p.locator('dialog:modal');
  const cancel = async () => { if (await dialogs.count()) await p.keyboard.press('Escape'); };
  const key = async (text: string, command: 'l' | 'd') => {
    await p.waitForFunction(text => window.__canvas.live.$agents.backend.transcript?.buf.text.includes(text), text);
    await input.focus();
    await p.evaluate(text => {
      const r = window.__canvas.live.$agents.backend.transcript;
      r.frame.setPoint(r.buf.text.indexOf(text));
    }, text);
    await p.keyboard.press('Control+c'); await p.keyboard.press(command);
  };
  // Hold just this reader's paints. Optionally stop after the first slice that contains a marker.
  const holdPaint = (marker = '') => p.evaluate(marker => {
    const b = window.__canvas.live.$agents.backend, render = b.render.bind(b);
    b.render = () => { if (marker && !b.transcript.buf.text.includes(marker)) render(); };
  }, marker);
  const resumePaint = () => p.evaluate(() => {
    const b = window.__canvas.live.$agents.backend; delete b.render; b.schedule();
  });
  const delivered = () => p.waitForFunction(seq => window.__canvas.live.$agents.backend.seq === seq, seq);
  try {
    await p.goto(ORIGIN); await p.bringToFront();
    await p.waitForFunction(sid => window.__canvas?.BOOTED && window.__canvas.FR.online && window.__canvas.SESS[sid]?.alive, sid, { timeout: 30000 });
    await p.evaluate(({ sid, source, epoch }) => window.__canvas.openView('agents', { kind: 'session', sid, source, epoch }), { sid, source: info.host, epoch });
    await p.waitForFunction(() => window.__canvas.live.$agents?.backend?.replayed);
    event({ e: 'spawn', via: 'start', pid: 1 });
    tool('dots', ['sub/../report.md', cwd + '/nested/../report.md'], 'Parent-component examples');
    const inert = cwd + '/sample.md';
    tool('review', [inert], 'Original occurrence');
    const url = 'https://example.invalid/review';
    message('controls', `Sample ${url}/part\u0007end`);
    event({ e: 'update', update: { sessionUpdate: 'agent_message_chunk', messageId: 'metadata',
      content: { type: 'resource_link', name: url + '/label', uri: 'fixture:sample' } } });
    message('literal', `Header\r\n\u2028\nLiteral ${url}/complete`);
    await key('Parent-component examples', 'l');
    check('6: paths containing a parent component are never offered, including within the named cwd', !await dialogs.count());
    await cancel();

    // In-memory file authority: neither visit-id nor replica open can reach a file. Observe frame creation
    // itself, not just whether a dialog eventually displayed that frame.
    await p.evaluate(path => {
      const C = window.__canvas, Ed = window.Ed, call = Ed.sync.call.bind(Ed.sync), open = Ed.sync.open.bind(Ed.sync);
      const fixture = C.review8243 = { mounts: 0, release: null as null | ((id: string) => void) };
      Ed.sync.call = req => req.cmd === 'visit-id' && req.args[0] === path ? Promise.resolve({ value: { buf: 'confirmed-8243' } }) : call(req);
      Ed.sync.open = (id, opts) => id !== 'confirmed-8243' ? open(id, opts) : new Promise(resolve => {
        fixture.release = actual => resolve({ id: actual, shared: true } as EdwinBuffer);
      });
      C.FR.Ed = { ...Ed, makeFrame(host: HTMLElement, opts: Parameters<EdwinApi['makeFrame']>[1]) {
        if (opts.buffer.id.endsWith('-8243')) { fixture.mounts++; throw new Error('in-memory review mount observed'); }
        return Ed.makeFrame(host, opts);
      } };
    }, inert);
    for (const move of [true, false]) {
      await key('Original occurrence', 'l'); await confirm.getByRole('button', { name: 'Open file' }).click();
      await p.waitForFunction(() => !!window.__canvas.review8243.release);
      if (move) {
        for (const [buf, to] of [['confirmed-8243', 'renamed-8243'], ['renamed-8243', 'confirmed-8243']]) {
          await p.evaluate(([buf, to]) => window.__canvas.FR.Ed.sync.emit('moved', { buf, to }), [buf, to]);
        }
      }
      const previous = await p.locator('#toast').evaluateHandle(e => e.firstChild);
      await p.evaluate(actual => {
        const f = window.__canvas.review8243; f.mounts = 0; f.release(actual); f.release = null;
      }, move ? 'confirmed-8243' : 'different-8243');
      try { await p.waitForFunction(old => document.querySelector('#toast')?.firstChild !== old, previous); }
      finally { await previous.dispose(); }
      check(move ? '7: a confirmed pin moved away and back cannot mount a frame' : '7: a replica with a different canonical ID cannot mount a frame',
        await p.evaluate(() => window.__canvas.review8243.mounts) === 0);
    }

    await key(url + '/part', 'l');
    check('9: a printable control picture cannot manufacture a journal URL', !await dialogs.count());
    await cancel();
    await key(url + '/label', 'l');
    check('9: a resource label is not a literal URL in message text', !await dialogs.count());
    await cancel();
    await key(url + '/complete', 'l');
    check('9: point after normalized line breaks maps to the complete literal journal URL', (await confirm.textContent())?.includes(url + '/complete'));
    await cancel();
    await holdPaint();
    message('literal', '/extended'); await delivered();
    await key(url + '/complete', 'l');
    check('9: a queued patch cannot offer the formerly painted URL', !await dialogs.count());
    await cancel(); await resumePaint();
    await key(url + '/complete/extended', 'l');
    await p.evaluate(() => { window.__opened = []; window.open = (...args) => { window.__opened.push(args); return null; }; });
    message('literal', '/new'); await delivered();
    await confirm.getByRole('button', { name: 'Open link' }).click();
    check('9: a source patch invalidates an outstanding URL review before navigation', !await p.evaluate(() => window.__opened.length));
    const prefix = url + '/partial/';
    await holdPaint(prefix);
    // Each projected filler line occupies nine chars; the 64 KiB slice ends inside the URL.
    message('sliced', 'filler\n'.repeat(7240) + prefix + 't'.repeat(1000) + '/whole');
    await key(prefix, 'l');
    check('9: a paint boundary inside an otherwise valid URL is not a token boundary', !await dialogs.count() &&
      !await p.evaluate(() => window.__canvas.live.$agents.backend.transcript.buf.text.includes('/whole')));
    await cancel(); await resumePaint();

    await key('Original occurrence', 'd');
    const show = confirm.getByRole('button', { name: 'Show diff' }); await show.waitFor();
    event({ e: 'exit', code: 0, signal: null, reason: 'exited' }); await delivered();
    await show.click();
    check('8: diff confirmation cannot outlive its process', !await dialogs.count());
    await key('Original occurrence', 'd');
    check('8: an exited process cannot offer a historical diff for review', !await dialogs.count());
    await cancel();
    event({ e: 'spawn', via: 'revive', pid: 2 });
    tool('review', [inert], 'New occurrence'); await delivered();
    await key('Original occurrence', 'd');
    check('8: a live replacement tool with the same ID cannot authorize its predecessor’s diff', !await dialogs.count());
    await cancel();
    await key('New occurrence', 'd');
    check('8: the new live occurrence can review its own inert diff', await show.isVisible());
  } finally { await p.close(); }
});
