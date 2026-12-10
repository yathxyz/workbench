import type { WebSocketRoute } from 'playwright-core';
import { H, newDaemonPage, ORIGIN } from '../daemon.mts';
import { check, section } from '../shared.mts';

// Only the fixture socket supplies journal events. Never open a file or run an agent.
await section('Journal occurrence identities across ACP reconnects', async () => {
  const p = await newDaemonPage({ isolated: true });
  const sid = 'process_journal_8241', epoch = 8241000;
  let info: AcpInfo = { sid, host: H.host, cwd: '/fixture', kind: 'acp', createdAt: epoch, updatedAt: epoch,
    alive: true, fault: null, viewers: 0, state: 'idle', acp: { activity: 'none', agent: 'fixture', agentSessionId: 'session',
      title: sid, headSeq: 0, seenSeq: 0, modeId: null, last: null, pending: [], revivable: true } };
  const update = (seq: number, update: JsonObject): JournalEvent => ({ seq, ts: epoch + seq, e: 'update', update });
  const tool = (seq: number, title: string, id = 'shared') => update(seq, { sessionUpdate: 'tool_call', toolCallId: id,
    kind: 'read', status: 'completed', title, locations: [{ path: 'example.md' }], rawOutput: title + ' output' });
  const message = (seq: number, text: string) => update(seq, { sessionUpdate: 'agent_message_chunk', messageId: 'shared message', content: { type: 'text', text } });
  const spawn = (seq: number): JournalEvent => ({ seq, ts: epoch + seq, e: 'spawn', via: seq === 1 ? 'start' : 'revive', pid: 82 });
  const first = [spawn(1), tool(2, 'First reader'), message(3, 'First answer')];
  const next: JournalEvent[] = [{ seq: 4, ts: epoch + 4, e: 'exit', code: 0, signal: null, reason: 'complete' },
    spawn(5), message(6, 'Second answer'), tool(7, 'Second reader')];
  let journal = first, reset = false, acp: WebSocketRoute, rpc: WebSocketRoute;
  const send = (m: AcpServerMsg) => acp.send(JSON.stringify(m));
  const deliver = (ev: JournalEvent) => send({ t: 'ev', ev });
  const drain = (last: string) => p.waitForFunction(last => {
    const b = window.__canvas.live.$agents?.backend;
    return b?.replayed && !b.changed.size && b.transcript && !b.transcript.painting && b.transcript.buf.text.includes(last);
  }, last);
  const point = (text: string, mark = false) => p.evaluate(({ text, mark }) => {
    const { frame, buf } = window.__canvas.live.$agents.backend.transcript;
    const at = buf.text.indexOf(text); if (at < 0) throw new Error('Missing fixture text: ' + text);
    frame.focus(); frame.setPoint(at); if (mark) buf.mark = at + 2;
  }, { text, mark });
  const closed = () => p.evaluate(() => {
    const { buf } = window.__canvas.live.$agents.backend.transcript;
    return window.Ed.getBufferFolds!(buf).map(({ s }) => buf.text.slice(buf.text.lastIndexOf('\n', s - 1) + 1, s));
  });
  const command = async (key: string) => { await p.keyboard.press('Control+c'); await p.keyboard.press(key); };
  const open = async () => { await p.evaluate(sid => window.__canvas.meshOpen(sid), sid); await drain('First reader'); };
  try {
    await p.routeWebSocket(/\/rpc$/, ws => {
      rpc = ws; ws.connectToServer().onMessage(raw => { const m: HubMsg = JSON.parse(String(raw));
        ws.send(m.t === 'sessions' ? JSON.stringify({ ...m, sessions: [info] }) : raw); });
    });
    await p.routeWebSocket(/\/acp$/, ws => ws.onMessage(raw => {
      const m: AcpClientMsg = JSON.parse(String(raw)); if (m.t !== 'open' || m.id !== sid) return;
      acp = ws;
      const head = journal.at(-1)!.seq, from = journal[0].seq;
      send({ t: 'hello', info, status: 'attached', head, from, reset }); journal.forEach(deliver);
      send({ t: 'replayed', head, truncated: from > m.since + 1 });
    }));
    await p.goto(ORIGIN + '/');
    await p.waitForFunction(sid => window.__canvas?.BOOTED && window.__canvas.FR.online && window.__canvas.SESS[sid], sid);
    await open(); await point('First reader'); await command('Tab');
    next.forEach(deliver); await drain('Second reader');
    const folds = await closed();
    check('Revive does not transfer a tool expansion to a new process using the same ID',
      !folds.some(h => h.endsWith('First reader')) && folds.some(h => h.endsWith('Second reader')), folds);
    const text = await p.evaluate(() => window.__canvas.live.$agents.backend.transcript.buf.text as string);
    check('A load-time message in the revived process cannot extend its predecessor',
      text.includes('Assistant:\n  First answer\n') && text.includes('Assistant:\n  Second answer\n'), text);

    await point('First reader output', true);
    journal = [...first, ...next, tool(8, 'After reset', 'other')]; reset = true;
    await acp!.close({ code: 1011 }); await drain('After reset');
    const anchors = await p.evaluate(() => {
      const { frame, buf } = window.__canvas.live.$agents.backend.transcript;
      return [buf.text.slice(frame.point(), frame.point() + 19), buf.text.slice(buf.mark, buf.mark + 17)];
    });
    check('A replay restores point and mark to the selected process occurrence, not the last matching ID',
      anchors[0] === 'First reader output' && anchors[1] === 'rst reader output', anchors);

    // The retained suffix starts after our cursor. Exit and spawn were both in the dropped interval.
    journal = [message(51, 'After gap'), tool(52, 'Post-gap reader', 'post-gap')]; reset = false;
    await acp!.close({ code: 1011 }); await drain('Post-gap reader');
    await point('Second reader'); await command('l');
    const dialogs = p.locator('dialog:modal');
    check('A replay gap retains the readable tool but cannot offer its old file for visiting',
      !await dialogs.count() && (await p.locator('#toast').textContent())?.includes('changed'));
    if (await dialogs.count()) await p.keyboard.press('Escape');
    await point('Post-gap reader'); await command('l');
    check('A fresh tool in the retained suffix is reviewable', await dialogs.filter({ hasText: 'example.md' }).isVisible());
    if (await dialogs.count()) await p.keyboard.press('Escape');

    // Same sid, epoch, pid, sequence, and tool ID; only the serving host changed.
    await p.evaluate(() => window.__canvas.setView('canvas'));
    info = { ...info, host: 'another-fixture-host' }; journal = first; reset = false;
    rpc!.send(JSON.stringify({ t: 'session', session: info }));
    await p.waitForFunction(({ sid, host }) => window.__canvas.SESS[sid]?.host === host, info);
    await open(); const remote = await closed();
    check('An identically numbered journal on another host does not inherit the original host’s fold',
      remote.some(h => h.endsWith('First reader')), remote);
  } finally { await p.close(); }
});
