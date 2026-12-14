import { routeSocket } from '../native-socket.mts';
import type { WebSocketRoute } from 'playwright-core';
import { newDaemonPage, ORIGIN, settled, termText, typeIn } from '../daemon.mts';
import { check, section, until } from '../shared.mts';

type Client = AcpClientMsg | PtyClientMsg;
type Open = Extract<Client, { t: 'open' }>;
interface Attachment { ws: WebSocketRoute; open: Open; commands: Client[]; closed: boolean }
const ms = 4000;

await section('Undo removal keeps the original session and local drafts', async () => {
  const p = await newDaemonPage({ isolated: true });
  p.setDefaultTimeout(ms);
  let board = { v: 5, nodes: {}, edges: [], strokes: [], shapes: [], views: {}, cam: { x: 0, y: 0, z: 1 } } as Board;
  const headers = { etag: '"session-undo"', 'x-workbench-board-scope': 'session-undo' };
  await p.route('**/api/board', route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: board, headers });
    board = route.request().postDataJSON();
    return route.fulfill({ status: 204, headers });
  });
  const trace: Attachment[] = [];
  await routeSocket(p, /\/(pty|acp)$/, ws => {
    let a: Attachment | undefined;
    ws.onMessage(raw => {
      const msg: Client = JSON.parse(String(raw));
      if (msg.t === 'open' && msg.id.startsWith('undo-')) trace.push(a = { ws, open: msg, commands: [], closed: false });
      else a?.commands.push(msg);
    });
    ws.onClose(() => { if (a) a.closed = true; });
  });
  const opened = async (id: string, index = 0) => {
    const a = await until(() => trace.filter(a => a.open.id === id)[index], ms);
    if (!a) throw new Error(`Missing open ${index + 1} for ${id}`);
    return a;
  };
  const say = (a: Attachment, m: PtyServerMsg | AcpServerMsg) => a.ws.send(JSON.stringify(m));
  const ptyHello = (a: Attachment, epoch: number, fresh = false) => say(a, { t: 'hello', epoch, new: fresh, resumed: false, replay: 'original shell screen' });
  const acpHello = (a: Attachment, host: string) => {
    const info: AcpInfo = { sid: a.open.id, kind: 'acp', host, createdAt: 51, updatedAt: 51, alive: true, viewers: 1, cwd: '/tmp', fault: null,
      state: 'idle', acp: { agent: 'stub', agentSessionId: null, revivable: false, activity: 'none', pending: [], last: null, headSeq: 0, seenSeq: 0, title: null, modeId: null } };
    say(a, { t: 'hello', status: 'attached', acpIncarnationActions: true, info, head: 0, from: 1, reset: false });
    say(a, { t: 'replayed', head: 0, truncated: false });
  };
  const booted = () => p.waitForFunction(() => window.__canvas?.BOOTED && window.__canvas.FR.ready, undefined, { timeout: 30000 });
  const card = (id: string) => p.locator(`.node[data-id="${id}"]`);
  const remove = (id: string) => p.evaluate(async id => { await window.L.call('wb-card-remove', [id]); }, id);
  const undo = () => p.evaluate(async () => { await window.L.call('wb-selection-undo-remove'); });
  const action = (id: string) => trace.filter(a => a.open.id === id).flatMap(a => a.commands.filter(m => m.t === 'kill' || m.t === 'prompt' || m.t === 'revive' || m.t === 'in'));
  const create = (kind: 'term' | 'acp', id: string, adopted = false) => p.evaluate(({ kind, id, adopted }) => {
    const common = { id, name: id, x: 180, y: 180, w: 550, h: 450, adopted };
    if (kind === 'term') window.__canvas.addNode({ ...common, kind, backend: 'pty', env: {} });
    else window.__canvas.addNode({ ...common, kind, agent: 'stub', cwd: '/tmp', _spawn: !adopted });
  }, { kind, id, adopted });

  try {
    await p.goto(ORIGIN + '/'); await booted(); await p.bringToFront();
    const shell = 'undo-shell';
    await create('term', shell);
    const initialShell = await opened(shell);
    ptyHello(initialShell, 41, true);
    await p.waitForFunction(id => window.__canvas.live[id].backend.epoch === 41, shell);
    await card(shell).locator('.hdel').click();
    check('Removing an owned shell closes its socket without a kill or native dialog',
      !await card(shell).count() && !await p.locator('dialog.host-confirm:modal').count() && !!await until(() => initialShell.closed, ms) && !action(shell).length);
    await undo();
    const restoredShell = await opened(shell, 1);
    await typeIn(p, shell, 'before hello\r');
    ptyHello(restoredShell, 41);
    const screen = await until(async () => (await termText(p, shell)).includes('original shell screen'), ms);
    await typeIn(p, shell, 'after hello\r');
    check('Undo attaches to the exact shell without sending input from before the hello',
      'expectedEpoch' in restoredShell.open && restoredShell.open.expectedEpoch === 41 && restoredShell.open.spawn === false && !!screen
      && !!await until(() => action(shell).some(m => m.t === 'in' && m.d === 'after hello\r'), ms)
      && action(shell).every(m => m.t === 'in' && m.d === 'after hello\r'), action(shell));

    const exit: PtyServerMsg = { t: 'exit', code: 0, signal: null, reason: 'exited' };
    say(restoredShell, exit);
    await p.waitForFunction(id => window.__canvas.live[id].backend.dead, shell);
    await remove(shell); await undo();
    const endedShell = await opened(shell, 2);
    ptyHello(endedShell, 41); say(endedShell, exit);
    await p.waitForFunction(id => window.__canvas.live[id].backend.dead, shell);
    await typeIn(p, shell, '\r');
    check('Undo of an ended shell does not restart it, even on Enter',
      'expectedEpoch' in endedShell.open && endedShell.open.expectedEpoch === 41 && endedShell.open.spawn === false
      && trace.filter(a => a.open.id === shell).length === 3 && !endedShell.commands.some(m => m.t === 'in' || m.t === 'kill'));

    const agent = 'undo-agent';
    let draft = 'leave this draft unsent';
    await create('acp', agent, true);
    const initialAgent = await opened(agent);
    acpHello(initialAgent, 'agent-source');
    const composer = card(agent).locator('.ag-in textarea');
    await composer.fill(draft);
    if (await p.evaluate(() => window.__canvas.FR.on)) {
      await p.waitForFunction(() => window.__canvas.FR.online);
      await card(agent).locator('.ag-edit').click();
      await card(agent).locator('.ag-editor-host.edwin-frame').waitFor();
      const extra = ' from the editor';
      await p.keyboard.type(extra);
      draft += extra;
    }
    await remove(agent); await undo();
    const restoredAgent = await opened(agent, 1);
    acpHello(restoredAgent, 'agent-source');
    await p.waitForFunction(id => window.__canvas.live[id].backend.promptable(), agent);
    check('Undo preserves a borrowed agent card and its draft without sending, reviving, or claiming the session',
      !!await until(() => initialAgent.closed, ms) && 'epoch' in restoredAgent.open && restoredAgent.open.epoch === 51 && !('agent' in restoredAgent.open)
      && await composer.inputValue() === draft && await p.evaluate(id => window.__canvas.S.nodes[id].adopted === true, agent) && !action(agent).length);
    await remove(agent); await undo();
    const otherHost = await opened(agent, 2);
    acpHello(otherHost, 'other-source');
    await p.waitForFunction(id => window.__canvas.live[id].backend.gone, agent);
    await composer.press('Enter');
    check('The same agent id and epoch on a different host cannot show or receive the restored draft',
      !!await until(() => otherHost.closed, ms) && !await composer.inputValue() && !action(agent).length);

    for (const kind of ['term', 'acp'] as const) {
      const id = 'undo-pending-' + kind;
      await create(kind, id);
      const pending = await opened(id);
      await remove(id); await undo();
      if (kind === 'term') await typeIn(p, id, '\r');
      else await p.evaluate(id => { window.__canvas.live[id].backend.restart(); }, id);
      check(`Undo leaves an unacknowledged ${kind} card disconnected rather than guessing which process it owns`,
        await card(id).count() === 1 && !!await until(() => pending.closed, ms) && trace.filter(a => a.open.id === id).length === 1 && !action(id).length);
    }

    if (!await settled(p)) throw new Error('restored board was not saved');
    await p.reload(); await booted();
    const reloaded = await opened(shell, 3);
    ptyHello(reloaded, 42);
    const rejected = await until(async () => (await termText(p, shell)).includes('This session ended or was replaced.'), ms);
    await typeIn(p, shell, '\r');
    check('A reloaded undone card never sends input to a reused shell id or starts another process',
      'expectedEpoch' in reloaded.open && reloaded.open.expectedEpoch === 41 && reloaded.open.spawn === false
      && !!rejected && !!await until(() => reloaded.closed, ms) && !reloaded.commands.some(m => m.t === 'in' || m.t === 'kill')
      && trace.filter(a => a.open.id === shell).length === 4, reloaded.open);
    check('Reload also leaves both unresolved attachments disconnected',
      await card('undo-pending-term').count() === 1 && await card('undo-pending-acp').count() === 1 &&
      trace.filter(a => a.open.id.startsWith('undo-pending-')).length === 2);
  } finally { await p.close(); }
});
