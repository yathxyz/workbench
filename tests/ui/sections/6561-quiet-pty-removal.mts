import type { WebSocketRoute } from 'playwright-core';
import { newDaemonPage, ORIGIN, settled, termText } from '../daemon.mts';
import { check, section, until } from '../shared.mts';

// A harmless device status query and xterm focus tracking. The socket route has no server end.
const query = '\x1b[5n', reply = '\x1b[0n', focusMode = '\x1b[?1004h', focusIn = '\x1b[I';
const ms = 4000;
type Attachment = { ws: WebSocketRoute; packets: PtyClientMsg[]; closed: boolean };
const output = ({ ws }: Attachment, d: string) => ws.send(JSON.stringify({ t: 'out', d } satisfies PtyServerMsg));
const sentReply = (packets: PtyClientMsg[], data: string) => packets.some(m => m.t === 'in' && m.d === data);

await section('Removing a shell card is quiet', async () => {
  const p = await newDaemonPage({ isolated: true });
  p.setDefaultTimeout(ms);
  let board = { v: 5, nodes: {}, edges: [], strokes: [], shapes: [], views: {}, cam: { x: 0, y: 0, z: 1 } } as Board;
  const headers = { etag: '"quiet-pty-removal"', 'x-workbench-board-scope': 'quiet-pty-removal' };
  await p.route('**/api/board', route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: board, headers });
    board = route.request().postDataJSON();
    return route.fulfill({ status: 204, headers });
  });
  const sockets = new Map<string, Attachment>();
  await p.routeWebSocket(u => u.pathname === '/pty', ws => {
    const a: Attachment = { ws, packets: [], closed: false };
    ws.onMessage(raw => {
      const m: PtyClientMsg = JSON.parse(String(raw));
      if (m.t === 'open') sockets.set(m.id, a);
      a.packets.push(m);
    });
    ws.onClose(() => { a.closed = true; });
  });
  const card = (id: string) => p.locator(`.node[data-id="${id}"]`);
  const textarea = (id: string) => card(id).locator('.xterm-helper-textarea');
  const add = async (id: string, x: number) => {
    await p.evaluate(({ id, x }) => window.__canvas.addNode({ id, name: id, kind: 'term', backend: 'pty', x, y: 230, w: 500, h: 280, env: {} }).id, { id, x });
    const a = await until(() => sockets.get(id), ms);
    if (!a) throw new Error(`Missing PTY open for ${id}`);
    a.ws.send(JSON.stringify({ t: 'hello', epoch: 1, new: false, resumed: false } satisfies PtyServerMsg));
    output(a, focusMode + 'ready');
    if (!await until(async () => (await termText(p, id)).includes('ready'), ms)) throw new Error(`Missing PTY output for ${id}`);
    return a;
  };
  const focus = async (id: string, a: Attachment, full = false) => {
    await p.evaluate(({ id, full }) => {
      const C = window.__canvas;
      if (full) C.focusOpen(C.S.nodes[id]); else C.activate(id);
    }, { id, full });
    const start = a.packets.length;
    await textarea(id).focus();
    if (!await until(() => sentReply(a.packets.slice(start), focusIn), ms)) throw new Error(`Focus tracking not active for ${id}`);
    if (!await settled(p)) throw new Error('Board did not settle');
  };
  const verifyDetach = async (name: string, id: string, a: Attachment, start: number) => {
    const closed = await until(() => a.closed, ms);
    const trace = a.packets.slice(start), mounted = await card(id).count();
    check(name, closed && !mounted && !trace.length, { closed, mounted, trace });
  };
  const verifyReply = async (name: string, a: Attachment, start: number) => {
    output(a, query);
    const replied = await until(() => sentReply(a.packets.slice(start), reply), ms);
    const inputs = a.packets.slice(start).flatMap(m => m.t === 'in' ? [m.d] : []);
    check(name, replied && inputs.length === 1, inputs);
  };
  const removeFocused = (id: string, adopt: boolean) => p.evaluate(async ({ id, adopt }) => {
    const C = window.__canvas, term = C.live[id].term!;
    // Cover a synchronous blur during the focus tab's final fit. xterm reports it through onData.
    term.onResize(() => term.textarea?.blur());
    if (!adopt) { await window.L.call('wb-card-remove', [id]); return; }
    const incoming: Board = JSON.parse(C.serialize());
    delete incoming.nodes[id];
    C.boardAdopt(incoming);
  }, { id, adopt });

  try {
    await p.goto(ORIGIN + '/');
    await p.waitForFunction(() => window.__canvas?.BOOTED && window.__canvas.FR.ready, undefined, { timeout: 30000 });
    await p.bringToFront();
    await p.evaluate(() => window.__canvas.openView('canvas'));
    const keep = 'quiet-retained', inactive = 'quiet-inactive', command = 'quiet-command', remote = 'quiet-remote';
    const retained = await add(keep, 160), removed = await add(inactive, 850);
    await focus(keep, retained);
    const button = card(inactive).locator('.hdel');
    await button.click({ trial: true });
    const box = await button.boundingBox();
    if (!box) throw new Error('Remove button was not visible');
    const pointerStart = removed.packets.length, retainedStart = retained.packets.length;
    await p.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await p.mouse.down();
    check('Remove pointerdown neither activates the inactive card nor steals terminal focus',
      await textarea(keep).evaluate((t, id) => document.activeElement === t && window.__canvas.activeId === id, keep));
    await p.mouse.up();
    await verifyDetach('Pointer removal detaches without PTY writes', inactive, removed, pointerStart);
    await verifyReply('Pointer removal does not send focus-out from the retained shell', retained, retainedStart);

    const byCommand = await add(command, 850);
    await focus(command, byCommand, true);
    check('The still-attached shell is hidden behind the focused card', await textarea(keep).isHidden());
    await verifyReply('A hidden attached shell can still send live protocol replies', retained, retained.packets.length);
    const commandStart = byCommand.packets.length;
    await removeFocused(command, false);
    await verifyDetach('Command removal of a focused shell detaches without PTY writes', command, byCommand, commandStart);

    const byAdoption = await add(remote, 850);
    await focus(remote, byAdoption, true);
    const remoteStart = byAdoption.packets.length;
    await removeFocused(remote, true);
    await verifyDetach('Adopting removal of a focused shell detaches without PTY writes', remote, byAdoption, remoteStart);
  } finally { await p.close(); }
});
