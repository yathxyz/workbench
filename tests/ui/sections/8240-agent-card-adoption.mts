import type { WebSocketRoute } from 'playwright-core';
import { newDaemonPage, ORIGIN, settled } from '../daemon.mts';
import { routeSocket } from '../native-socket.mts';
import { check, section, until } from '../shared.mts';

await section('Canvas adoption and prompt recovery pin the selected endpoint', async () => {
  const p = await newDaemonPage({ isolated: true }); p.setDefaultTimeout(5000);
  const sid = 'agent-card-8240', draft = 'local composer 8240', queued = 'local queue 8240';
  const info = (host: string, epoch: number): AcpInfo => ({ sid, host, createdAt: epoch, updatedAt: epoch,
    kind: 'acp', alive: true, cwd: '/tmp', viewers: 0, fault: null, state: 'idle', acp: { agent: 'stub', agentSessionId: null,
      activity: 'none', revivable: false, pending: [], last: null, headSeq: 0, seenSeq: 0, title: null, modeId: null } });
  const selected = info('selected-source', 8240), replacement = info('selected-source', 8241), other = info('other-source', 8240);
  const opens: { msg: Extract<AcpClientMsg, { t: 'open' }>; ws: WebSocketRoute }[] = [];
  const card = p.locator(`.node[data-id="${sid}"]`), ta = card.locator('.ag-in textarea');
  const button = (name: string) => card.getByRole('button', { name, exact: true });
  let rpc: WebSocketRoute | undefined;
  const list = async (s: AcpInfo) => {
    rpc!.send(JSON.stringify({ t: 'sessions', sessions: [s] }));
    await p.waitForFunction(({ sid, host, createdAt }) => { const s = window.__canvas.SESS[sid]; return s?.host === host && s.createdAt === createdAt; },
      { sid, host: s.host, createdAt: s.createdAt });
  };
  const command = (cmd: string) => p.evaluate(async ({ cmd, sid }) => { await window.L.call(cmd, [sid]); }, { cmd, sid });
  const adopt = async () => {
    const n = opens.length; await command('wb-adopt-orphan');
    const open = await until(() => opens[n], 5000); if (!open) throw new Error('No socket open for selected card'); return open;
  };
  const hello = (ws: WebSocketRoute, info: AcpInfo) => {
    ws.send(JSON.stringify({ t: 'hello', status: 'attached', info, acpIncarnationActions: true, from: 1, head: 0, reset: false }));
    ws.send(JSON.stringify({ t: 'replayed', head: 0, truncated: false }));
  };
  const attached = () => card.locator('button[type=submit]:enabled').waitFor();
  const received = () => p.waitForFunction(sid => { const b = window.__canvas.live[sid]?.backend; return b?.gone || b?.replayed; }, sid);
  const remove = () => command('wb-card-remove');
  const boards: string[] = [];
  try {
    await p.route('**/api/board', r => {
      const headers = { etag: '"agent-8240"', 'x-workbench-board-scope': 'agent-8240' };
      if (r.request().method() === 'GET') return r.fulfill({ json: { v: 5, nodes: {}, edges: [], strokes: [], shapes: [], views: {}, cam: { x: 0, y: 0, z: 1 } }, headers });
      boards.push(r.request().postData()!); return r.fulfill({ status: 204, headers });
    });
    await routeSocket(p, /\/rpc$/, ws => { rpc = ws; });
    await routeSocket(p, /\/acp$/, ws => ws.onMessage(raw => {
      const msg = JSON.parse(String(raw)) as AcpClientMsg; if (msg.t === 'open' && msg.id === sid) opens.push({ msg, ws });
    }));
    await p.goto(ORIGIN); await p.bringToFront(); await p.waitForFunction(() => window.__canvas?.BOOTED && window.__canvas.FR.ready);
    if (!await until(() => rpc, 5000)) throw new Error('No fixture RPC socket');
    for (const changed of [replacement, other]) {
      await list(selected); const { msg, ws } = await adopt(); hello(ws, changed); await received();
      check(`Card rejects the ${changed === other ? 'other host' : 'replacement epoch'} hello after selection`,
        msg.epoch === selected.createdAt && !('agent' in msg) && await button('Send').isDisabled() &&
        await p.evaluate(sid => !!window.__canvas.live[sid].backend.gone, sid), msg);
      await remove();
    }
    await list(selected); const first = await adopt(); hello(first.ws, selected); await attached();
    await ta.fill(queued); await button('Keep draft').click(); await ta.fill(draft); await button('Preview prompt').click();
    const preview = card.getByRole('region', { name: 'Prompt preview' }); await preview.waitFor();
    await list(other); await p.evaluate(() => new Promise<void>(r => requestAnimationFrame(() => requestAnimationFrame(() => r()))));
    check('A card withdraws the open preview, composer and retained prompts when the endpoint changes',
      !await preview.isVisible() && !await ta.inputValue() && !await button('Drafts and queue').isVisible());
    await remove(); const wrong = await adopt(); hello(wrong.ws, other); await attached();
    check('A same-SID, same-epoch card on another host cannot recover either draft', !await ta.inputValue() && !await button('Drafts and queue').isVisible());
    await remove(); await list(selected); const recovered = await adopt();
    check('A new card waits for a verified hello before revealing a draft', !await ta.inputValue() && !await button('Drafts and queue').isVisible());
    hello(recovered.ws, selected); await attached();
    if (await button('Drafts and queue').isVisible()) await button('Drafts and queue').click();
    check('Ordinary re-adoption of the exact host, SID and epoch recovers its composer and retained prompts',
      await ta.inputValue() === draft && await card.locator('.ag-prompt-entry').filter({ hasText: queued }).isVisible());
    if (!await settled(p)) throw new Error('Fixture board did not settle');
    check('The saved board records the selected attachment but never either draft', boards.some(body => {
      const a = JSON.parse(body).nodes[sid]?.sessionAttachment; return a?.host === selected.host && a.epoch === selected.createdAt;
    }) && boards.every(body => !body.includes(draft) && !body.includes(queued)));
  } finally { await p.close(); }
});
