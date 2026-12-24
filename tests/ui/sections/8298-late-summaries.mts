import type { WebSocketRoute } from 'playwright-core';
import { newDaemonPage, ORIGIN } from '../daemon.mts';
import { routeSocket } from '../native-socket.mts';
import { check, section, TMP, until } from '../shared.mts';

// N91: /acp and /rpc are two sockets, so what a card's own socket says of a session can come after /rpc has told of a later state.
await section('N91 a late summary of a session', async () => {
  const p = await newDaemonPage({ isolated: true });
  const info = (sid: string, epoch: number, head: number, x: Partial<SessionSummary> = {}, at = epoch): AcpInfo => ({ sid, kind: 'acp', host: 'local', createdAt: epoch, updatedAt: at, alive: true,
    cwd: TMP, state: 'running', viewers: 1, fault: null, acp: { agent: 'stub', agentSessionId: 'a', revivable: true, activity: 'turn', pending: [], last: null, headSeq: head, seenSeq: 0, title: null, modeId: null }, ...x });
  const broken = { alive: false, state: 'error' as const, fault: { code: 'journal_failed', message: 'reading the journal failed' } };
  const acp = new Map<string, WebSocketRoute>(), rpcs: WebSocketRoute[] = [];
  const rpc = (m: object) => rpcs.at(-1)!.send(JSON.stringify(m));
  const hello = (i: AcpInfo) => {
    acp.get(i.sid)!.send(JSON.stringify({ t: 'hello', status: 'attached', info: i, from: 1, head: 0, reset: false }));
    acp.get(i.sid)!.send(JSON.stringify({ t: 'replayed', head: 0, truncated: false }));
  };
  const open = async (sid: string) => {
    await p.evaluate(({ id, cwd }) => { window.__canvas.addNode({ id, kind: 'acp', agent: 'stub', name: id, cwd, x: 100, y: 100, w: 560, h: 420, _spawn: false }); }, { id: sid, cwd: TMP });
    if (!await until(() => acp.has(sid))) throw new Error('no /acp open for ' + sid);
  };
  // The next message on either socket is handled only after those before it on the same one.
  const heard = async (sid: string, epoch: number) => { await p.waitForFunction(({ sid, epoch }) => { const b = window.__canvas.live[sid]?.backend; return b?.gone || b?.epoch === epoch && b.replayed; }, { sid, epoch }); };
  const seen = (sid: string) => p.evaluate(sid => { const C = window.__canvas, s = C.SESS[sid]; return { epoch: s?.createdAt ?? null, state: s?.state ?? null, agents: C.statusCounts().agents, card: C.live[sid].backend.stateText() }; }, sid);
  const listed = (sid: string, epoch: number | null) => p.waitForFunction(({ sid, epoch }) => (window.__canvas.SESS[sid]?.createdAt ?? null) === epoch, { sid, epoch });
  try {
    await p.route('**/api/board', r => {
      const headers = { etag: '"late"', 'x-workbench-board-scope': 'late-8298' };
      return r.request().method() === 'GET' ? r.fulfill({ json: { v: 5, nodes: {}, edges: [], strokes: [], shapes: [], views: {}, cam: { x: 0, y: 0, z: 1 } }, headers }) : r.fulfill({ status: 204, headers });
    });
    await routeSocket(p, /\/rpc$/, ws => { rpcs.push(ws); });
    await routeSocket(p, /\/acp$/, ws => ws.onMessage(raw => { const m = JSON.parse(String(raw)) as AcpClientMsg; if (m.t === 'open') acp.set(m.id, ws); }));
    await p.goto(ORIGIN + '/'); await p.waitForFunction(() => window.__canvas?.BOOTED);
    if (!await until(() => rpcs.length)) throw new Error('no /rpc');

    // The hub could not read the journal at its start and lists the session anew; what the hub before it said of the session comes last.
    const lost = 'late-journal';
    await open(lost);
    rpc({ t: 'sessions', sessions: [info(lost, 2000, 0, broken)] });
    await listed(lost, 2000);
    hello(info(lost, 1000, 500, {}, 1900));
    await heard(lost, 1000);
    const after = await seen(lost);
    check('N91: a session whose journal could not be read stays failed when an older summary of it comes late', after.epoch === 2000 && after.state === 'error' && after.agents === 1, JSON.stringify(after));
    check('N91: its card does not read as running', !/running/.test(after.card), JSON.stringify(after));

    // The hub's clock was set back, so the later publication has the earlier time. It still counts.
    const back = 'late-clock';
    await open(back); hello(info(back, 3000, 10, {}, 9000)); await heard(back, 3000);
    rpc({ t: 'session', session: info(back, 3000, 12, { alive: false, state: 'exited' }, 4000) });
    const set = await until(() => p.evaluate(sid => window.__canvas.SESS[sid]?.state === 'exited', back));
    check('N91: a later publication of the same session counts, though the clock was set back', !!set, JSON.stringify(await seen(back)));

  } finally { await p.close(); }
});
