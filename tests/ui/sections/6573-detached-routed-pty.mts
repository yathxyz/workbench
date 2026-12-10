import type { WebSocketRoute } from 'playwright-core';
import { newDaemonPage, ORIGIN, settled, termText, typeIn } from '../daemon.mts';
import { check, section, until } from '../shared.mts';

type Open = Extract<PtyClientMsg, { t: 'open' }>;
interface Attachment { socket: WebSocketRoute; open: Open; commands: PtyClientMsg[]; closed: boolean }
const ms = 3000;

await section('Detached routed PTYs can be recovered from Attention', async () => {
  const p = await newDaemonPage({ isolated: true });
  p.setDefaultTimeout(ms);
  const good = 'detached-exact', stale = 'detached-reused', unknown = 'detached-missing-host', pending = 'detached-unverified';
  const route = 'https://shells.example.invalid', lost = 'https://gone.example.invalid', alias = 'https://new.example.invalid';
  const ids = [good, stale, unknown, pending];
  const token = 'fixture-folder-token', epoch = 41;
  const currentToken = 'fixture-rotated-token';
  let board = { v: 5, nodes: {}, edges: [], strokes: [], shapes: [], views: {}, cam: { x: 0, y: 0, z: 1 } } as Board;
  let scope = 'routed-recovery';
  const pty: Attachment[] = [];
  const rpc = new Map<string, WebSocketRoute>();
  const attach = (sid: string) => pty.filter(a => a.open.id === sid);
  const booted = () => p.waitForFunction(() => window.__canvas?.BOOTED && window.__canvas.FR.ready, undefined, { timeout: 30000 });
  const command = (name: string, value?: string) => p.evaluate(async ({ name, value }) => { await window.L.call(name, value === undefined ? [] : [value]); }, { name, value });
  const remove = (sid: string) => command('wb-card-remove', sid);
  const attention = () => command('wb-show-attention');
  const row = (sid: string) => p.locator('#rg-cur .rg-row').filter({ hasText: sid });
  const openRow = async (sid: string) => { await row(sid).click(); await p.keyboard.press('Enter'); };
  const send = (ws: WebSocketRoute, m: PtyServerMsg | HubMsg) => ws.send(JSON.stringify(m));
  const session = (sid: string, host: string, comm: string): SessionSummary => ({
    sid, kind: 'pty', host, createdAt: epoch, updatedAt: epoch, alive: true, viewers: 0, cwd: '/tmp', fault: null,
    state: 'idle', pty: { argv: [], fg: { comm, pgid: 1, leader: true } },
  });
  try {
    await p.route('**/api/board', r => {
      const headers = { etag: '"routed-recovery"', 'x-workbench-board-scope': scope };
      if (r.request().method() === 'GET') return r.fulfill({ json: board, headers });
      board = r.request().postDataJSON();
      return r.fulfill({ status: 204, headers });
    });
    // Never connect any fixture socket to a real daemon.
    await p.routeWebSocket(u => u.pathname === '/rpc', ws => { rpc.set(new URL(ws.url()).host, ws); });
    await p.routeWebSocket(u => u.pathname === '/pty', ws => {
      let a: Attachment | undefined;
      ws.onMessage(raw => {
        const m: PtyClientMsg = JSON.parse(String(raw));
        if (m.t === 'open' && !a && ids.includes(m.id)) pty.push(a = { socket: ws, open: m, commands: [], closed: false });
        else a?.commands.push(m);
      });
      ws.onClose(() => { if (a) a.closed = true; });
    });
    await p.goto(ORIGIN); await booted();
    await p.evaluate(({ route, lost, alias, good, stale, unknown, pending, token }) => {
      const c = window.__canvas;
      const box = { x: 120, y: 120, w: 600, h: 430 };
      const folder = (id: string, name: string, url: string) => c.addNode({ ...box, id, kind: 'frame', mode: 'free', name: id, host: { name, url, token }, in: null });
      const bound = folder('recovery-folder', 'fixture', route), doomed = folder('missing-folder', 'twin', lost);
      folder('same-alias-folder', 'twin', alias);
      for (const [id, parent] of [[good, bound], [stale, bound], [unknown, doomed], [pending, bound]] as const) {
        c.addNode({ ...box, id, name: id, kind: 'term', backend: 'pty', in: parent.id });
      }
    }, { route, lost, alias, good, stale, unknown, pending, token });
    if (!await until(() => [good, stale, unknown, pending].every(sid => attach(sid).length === 1), ms)) throw new Error('Missing fixture PTY opens');
    for (const sid of [good, stale, unknown]) send(attach(sid)[0].socket, { t: 'hello', epoch, new: true, resumed: false });
    await p.waitForFunction(({ ids, epoch }) => ids.every(sid => window.__canvas.live[sid].backend.epoch === epoch), { ids: [good, stale, unknown], epoch });
    for (const sid of [...ids, 'missing-folder']) await remove(sid);
    await p.evaluate(token => {
      const c = window.__canvas;
      (c.S.nodes['recovery-folder'] as FrameNode).host!.token = token;
      c.dirty();
    }, currentToken);
    await attention();
    check('Attention lists verified routed shells after their removal inverse is superseded, but not unverified shells',
      !!await until(async () => await row(good).count() === 1 && await row(stale).count() === 1 && await row(unknown).count() === 1, ms) && !await row(pending).count());
    check('Removing routed cards only detaches their sockets',
      !!await until(() => pty.every(a => a.closed), ms) && pty.every(a => !a.commands.some(m => m.t === 'kill' || m.t === 'in')),
      pty.map(a => ({ id: a.open.id, closed: a.closed, commands: a.commands })));
    if (!await settled(p)) throw new Error('Removed cards were not saved');

    scope = 'different-board';
    await p.reload(); await booted(); await attention();
    check('Another board on the same origin does not see the detached shell', !await row(good).count());
    scope = 'routed-recovery';
    rpc.clear();
    await p.reload(); await booted(); await attention();
    const listed = !!await until(async () => await row(good).count() === 1 && await row(stale).count() === 1 && await row(unknown).count() === 1, ms);
    check('Reload preserves the route-qualified Attention entries on their own board', listed);
    check('Detached discovery does not persist route credentials on the device',
      await p.evaluate(tokens => !Object.values(localStorage).some(value => tokens.some(token => String(value).includes(token))), [token, currentToken]));

    const serving = await until(() => rpc.get(new URL(ORIGIN).host), ms);
    if (!serving) throw new Error('Missing fixture serving socket');
    const host = await p.evaluate(() => window.__canvas.INFO!.host);
    send(serving, { t: 'session', session: session(good, host, 'colliding-local-shell') });
    await p.waitForFunction(id => window.__canvas.SESS[id]?.pty?.fg?.comm === 'colliding-local-shell', good);
    if (listed) {
      await command('wb-adopt-orphan', good);
      check('An ambiguous bare SID does not silently adopt the colliding serving shell',
        attach(good).length === 1 && await p.evaluate(id => !window.__canvas.S.nodes[id], good));

      await openRow(unknown);
      check('An unconfigured routed shell cannot reattach through either the serving daemon or a reused host alias',
        !!await until(async () => /no longer configured/i.test(await p.locator('#toast').textContent() || ''), ms)
        && attach(unknown).length === 1 && await p.evaluate(id => !window.__canvas.S.nodes[id], unknown));

      await openRow(stale);
      const replacement = await until(() => attach(stale)[1], ms);
      if (!replacement) throw new Error('Missing guarded replacement test socket');
      send(replacement.socket, { t: 'out', d: 'wrong incarnation output' });
      send(replacement.socket, { t: 'hello', epoch: epoch + 1, new: false, resumed: false, replay: 'wrong incarnation replay' });
      await typeIn(p, stale, '\r');
      const staleText = await until(async () => { const text = await termText(p, stale); return text.includes('This session ended or was replaced.') && text; }, ms);
      check('A replacement epoch cannot produce terminal output or accept input, spawn or kill',
        replacement.open.spawn === false && replacement.open.expectedEpoch === epoch && !!staleText && !staleText.includes('wrong incarnation')
        && !!await until(() => replacement.closed, ms) && attach(stale).length === 2
        && !replacement.commands.some(m => m.t === 'in' || m.t === 'kill' || m.t === 'open' || m.t === 'resize'));

      await attention(); await openRow(good);
      const recovered = await until(() => attach(good)[1], ms);
      if (!recovered) throw new Error('Missing exact guarded reattachment');
      const recoveredUrl = new URL(recovered.socket.url());
      send(recovered.socket, { t: 'hello', epoch, new: false, resumed: false, replay: 'original remote shell' });
      const screen = await until(async () => (await termText(p, good)).includes('original remote shell'), ms);
      check('Attention attaches the original remote PTY with the exact epoch, using current route credentials and no spawn or kill',
        recoveredUrl.host === new URL(route).host && recoveredUrl.searchParams.get('token') === currentToken && recovered.open.expectedEpoch === epoch
        && recovered.open.spawn === false && !!screen && !recovered.commands.some(m => m.t === 'kill' || m.t === 'in' || m.t === 'open'));
      const remote = await until(() => rpc.get(new URL(route).host), ms);
      if (!remote) throw new Error('Missing fixture routed socket');
      const delivered = p.evaluate(route => new Promise<void>(resolve => {
        window.__canvas.HOSTCONN[route].rpc.ws.addEventListener('message', () => resolve(), { once: true });
      }), route);
      await p.evaluate(() => {});
      send(remote, { t: 'sessions', sessions: [session('routed-only', 'remote', 'remote-only')] });
      await delivered;
      const isolated = await p.evaluate(id => !window.__canvas.SESS['routed-only'] && window.__canvas.SESS[id]?.pty?.fg?.comm === 'colliding-local-shell', good);
      send(serving, { t: 'gone', sid: good, epoch });
      await p.waitForFunction(id => !window.__canvas.SESS[id], good);
      await typeIn(p, good, 'still attached');
      check('Serving and routed sessions stay separate even when their SID and epoch collide',
        isolated && !recovered.closed
        && !!await until(() => recovered.commands.some(m => m.t === 'in' && m.d === 'still attached'), ms));
    }
  } finally { await p.close(); }
});
