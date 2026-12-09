import type { WebSocketRoute } from 'playwright-core';
import { check, section, until, watchErrors } from '../shared.mts';
import { ORIGIN, ctx, settled, termText } from '../daemon.mts';

// A harmless device status inquiry. The route has no server end: no input reaches a process.
const query = '\x1b[5n', reply = '\x1b[0n';
const liveQuery = '\x1b[1;1H\x1b[6n', liveReply = '\x1b[1;1R';
const focusIn = '\x1b[I', focusOut = '\x1b[O';
const pause = '\x1b]0;Hold PTY test parser\x07';
const send = (ws: WebSocketRoute, packet: PtyServerMsg) => ws.send(JSON.stringify(packet));
const inputs = (packets: PtyClientMsg[]) => packets.flatMap(m => m.t === 'in' ? [m.d] : []);

await section('PTY replay replies', async () => {
  const P = await ctx.newPage(); watchErrors(P);
  const sockets: { ws: WebSocketRoute; packets: PtyClientMsg[] }[] = [];
  await P.routeWebSocket(u => u.pathname === '/pty', ws => {
    const packets: PtyClientMsg[] = [];
    ws.onMessage(frame => packets.push(JSON.parse(frame as string)));
    sockets.push({ ws, packets });
  });
  let id: string | undefined, cover: string | undefined;
  try {
    await P.goto(ORIGIN + '/');
    if (!await until(() => P.evaluate(() => window.__canvas?.BOOTED), 5000)) throw new Error('board did not boot');
    await P.bringToFront();
    await P.evaluate(() => window.__canvas.openView('canvas'));
    const sid = id = await P.evaluate(() => window.__canvas.addNode({
      kind: 'term', backend: 'pty', name: 'replay', x: 300, y: 300, w: 500, h: 260, env: {},
    }).id);
    const mine = () => sockets.filter(s => s.packets.some(m => m.t === 'open' && m.id === sid));
    const first = await until(() => mine()[0], 3000);
    if (!first) throw new Error('no initial open');
    const textarea = P.locator(`.node[data-id="${sid}"] .xterm-helper-textarea`);
    const focus = async () => {
      await P.evaluate(id => { const C = window.__canvas; C.typeInto(C.S.nodes[id]); }, sid);
      if (!await until(() => textarea.evaluate(t => document.activeElement === t), 2000)) throw new Error('terminal did not receive focus');
    };
    await focus();
    const holdParser = () => P.evaluateHandle(id => {
      let release!: (v: boolean) => void, paused = false;
      const gate = new Promise<boolean>(r => { release = r; });
      const handler = window.__canvas.live[id].term!.parser.registerOscHandler(0, (title: string) => {
        if (title !== 'Hold PTY test parser') return false;
        paused = true; return gate;
      });
      const done = () => { handler.dispose(); release(true); };
      setTimeout(done, 6000);
      return { get paused() { return paused; }, done };
    }, sid);
    const pending = await holdParser();
    send(first.ws, { t: 'hello', epoch: 1, new: false, resumed: false, stream: 7, out: 10,
      replay: 'SNAPSHOT\r\n' + pause + query + '\x1b[?1004h' });
    send(first.ws, { t: 'out', d: liveQuery, out: 11 });
    if (!await until(() => pending.evaluate(p => p.paused), 2500)) throw new Error('snapshot did not reach the paused parser');
    await P.keyboard.press('k');
    await P.evaluate(id => window.__canvas.live[id].term!.paste('paste'), sid);
    const during = await until(() => inputs(first.packets).includes('paste'), 1000);
    check('Keyboard and paste reach the PTY while snapshot parsing is paused', during && inputs(first.packets).join('|') === 'k|paste', first.packets);
    await pending.evaluate(p => p.done()); await pending.dispose();
    const live = await until(() => inputs(first.packets).includes(liveReply), 2500);
    check('Snapshot draws and cannot reply; live output queued behind it can', live &&
      !inputs(first.packets).some(d => d === reply || d === focusIn || d === focusOut) &&
      (await termText(P, sid)).includes('SNAPSHOT'), inputs(first.packets));

    await textarea.evaluate(t => t.blur());
    check('Live keyboard focus changes are still reported after replay', await until(() => inputs(first.packets).includes(focusOut), 1500), inputs(first.packets));
    cover = await P.evaluate(() => {
      const C = window.__canvas;
      const n = C.addNode({ kind: 'sketch', name: 'replay cover', x: 900, y: 300, w: 360, h: 220 });
      C.focusOpen(n); return n.id;
    });
    await first.ws.close({ code: 1011 });
    const resumed = await until(() => mine()[1], 3500);
    if (!resumed) throw new Error('no reconnect open');
    const reopen = resumed.packets.find(m => m.t === 'open')!;
    check('Reconnect attaches at the last output offset without spawning', reopen.spawn === false &&
      reopen.resume?.stream === 7 && reopen.resume?.out === 11, reopen);
    send(resumed.ws, { t: 'hello', epoch: 1, new: false, resumed: true, stream: 7, out: 12, replay: '\r\nTAIL' + query });
    const text = await until(async () => {
      const t = await termText(P, sid); return t.includes('TAIL') ? t : undefined;
    }, 2500);
    const hidden = await textarea.isHidden();
    await P.evaluate(id => window.__canvas.live[id].fitNow?.(), sid);
    send(resumed.ws, { t: 'out', d: liveQuery, out: 13 });
    const resumedLive = await until(() => inputs(resumed.packets).includes(liveReply), 2500);
    check('Resumed tail keeps scrollback without sending its own reply', resumedLive && text?.includes('SNAPSHOT') &&
      !inputs(resumed.packets).includes(reply), inputs(resumed.packets));
    check('Replay and fit do not send a resize from a hidden terminal',
      hidden && !resumed.packets.some(m => m.t === 'resize'), resumed.packets);
    await P.evaluate(id => window.__canvas.removeNode(id), cover); cover = undefined;

    const old = await holdParser();
    const start = resumed.packets.length;
    send(resumed.ws, { t: 'out', d: pause + query, out: 14 });
    if (!await until(() => old.evaluate(p => p.paused), 2500)) throw new Error('old output did not reach the paused parser');
    send(resumed.ws, { t: 'exit', code: 0, signal: null, reason: 'exited' });
    if (!await until(() => P.evaluate(id => window.__canvas.live[id].backend?.dead, sid), 2500)) throw new Error('missing exit');
    await focus(); await P.keyboard.press('Enter');
    const spawn = await until(() => resumed.packets.slice(start).find(m => m.t === 'open'), 2500);
    check('Enter respawns an ended shell, even with an outstanding write', spawn?.spawn === true, resumed.packets.slice(start));
    await P.keyboard.press('x'); // No acknowledged process yet for the new open.
    send(resumed.ws, { t: 'hello', epoch: 2, new: true, resumed: false, stream: 8, out: 0 });
    send(resumed.ws, { t: 'out', d: liveQuery, out: 1 });
    if (!await until(() => P.evaluate(id => window.__canvas.live[id].backend?.epoch === 2, sid), 2500)) throw new Error('missing respawn hello');
    await P.keyboard.press('y');
    if (!await until(() => inputs(resumed.packets.slice(start)).includes('y'), 1000)) throw new Error('respawned shell did not get user input');
    await old.evaluate(p => p.done()); await old.dispose();
    const fresh = await until(() => inputs(resumed.packets.slice(start)).includes(liveReply), 2500);
    const after = inputs(resumed.packets.slice(start));
    check('Only the new epoch’s input and reply are sent after respawn', fresh && after.join('|') === 'y|' + liveReply, after);
  } finally {
    try {
      await P.evaluate(ids => { for (const id of ids) if (id) window.__canvas.removeNode(id); }, [cover, id]);
      await settled(P);
    }
    finally { await P.close(); }
  }
});
