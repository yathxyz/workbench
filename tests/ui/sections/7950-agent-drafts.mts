import fs from 'node:fs';
import type { WebSocketRoute } from 'playwright-core';
import { check, section, TMP, until, watchErrors } from '../shared.mts';
import { ctx, H, ORIGIN, dpage, ptyOf, sessions, termText } from '../daemon.mts';
import { acpIdle, acpSent } from '../acp.mts';
import { ReviewBrain, basic } from '../review-brain.mts';

const ms = 5000;
const api = (path: string, method: string, body?: unknown) => fetch(H.api + '/v1' + path, {
  method, headers: { Authorization: 'Bearer ' + fs.readFileSync(H.apiTokenFiles.near, 'utf8').trim(), 'Content-Type': 'application/json' },
  body: body === undefined ? undefined : JSON.stringify(body),
});
async function start(sid: string) {
  const r = await api('/sessions', 'POST', { sid, agent: 'stub', cwd: TMP });
  if (!r.ok) throw new Error(`Start ${sid}: ${r.status} ${await r.text()}`);
}
const forget = (sid: string) => api(`/sessions/${sid}?forget=true`, 'DELETE');
const findSession = async (id: string) => (await sessions()).find(s => s.sid === id);

await section('Agents unsent prompts through hide and replacement', async () => {
  const p = await dpage(), one = 'draft_one_6413', two = 'draft_two_6413';
  p.setDefaultTimeout(ms);
  const draft = p.locator('#mesh-detail .ag-in textarea');
  const open = async (sid: string) => {
    // The start API can acknowledge before this page receives the hub's session advertisement.
    await p.waitForFunction(sid => window.__canvas.SESS[sid]?.alive, sid);
    await p.evaluate(sid => window.__canvas.openView('agents', { kind: 'session', sid }), sid);
    if (!await acpIdle(p, '$agents', ms)) throw new Error(`No idle composer for ${sid}`);
  };
  try {
    await start(one); await start(two);
    await open(one);
    const epoch = (await findSession(one))!.createdAt;
    await draft.fill('draft for the first session');
    await p.evaluate(() => window.__canvas.openView('canvas'));
    const detached = !await draft.count() && (await findSession(one))?.alive;
    await open(two);
    const otherEmpty = (await draft.inputValue()) === '';
    await draft.fill('draft for the second session');
    await p.evaluate(() => window.__canvas.openView('canvas'));
    await open(one);
    const first = await draft.inputValue();
    await open(two);
    const second = await draft.inputValue();
    check('Unsent prompts survive leaving Agents independently, without being sent or ending either session',
      detached && otherEmpty && first === 'draft for the first session' && second === 'draft for the second session'
      && !acpSent(p, one, 'prompt').length && !acpSent(p, two, 'prompt').length && !acpSent(p, one, 'kill').length,
      { detached, otherEmpty, first, second });

    await open(one);
    await draft.fill('do not pass this to a replacement');
    await p.evaluate(() => window.__canvas.openView('canvas'));
    await forget(one); await start(one);
    await p.waitForFunction(({ one, epoch }) => window.__canvas.SESS[one]?.createdAt > epoch, { one, epoch });
    await open(one);
    check('A new incarnation of the same SID does not inherit the previous prompt', (await draft.inputValue()) === '');
  } finally { await p.close(); await forget(one); await forget(two); }
});

// Ended observations remain in the daemon's history. Run after the fresh-mesh checks.
await section('Selected observed terminal through retarget and hide', async () => {
  const p = await dpage(), sid = 'draft_joined_6413', observation = 'draft-observed-6413';
  p.setDefaultTimeout(ms);
  const terminal = p.locator('#mesh-detail .xterm-helper-textarea');
  const button = (name: string) => p.getByRole('button', { name, exact: true });
  const report = (kind: 'prompt' | 'end') => api('/events', 'POST', {
    harness: 'pi', wbSession: sid, attach: { kind: 'claude', id: 'cafefeed' },
    payload: { session_id: observation, kind, cwd: TMP, ...(kind === 'prompt' ? { text: 'observed fixture' } : {}) },
  });
  try {
    await p.bringToFront();
    await start(sid);
    const r = await report('prompt');
    if (r.status !== 204) throw new Error(`Observe ${sid}: ${r.status} ${await r.text()}`);
    const id = await until(() => p.evaluate(key => Object.values<ObservedSession>(window.__canvas.OBS).find(o => o.sessionId === key)?.id, observation), ms);
    if (!id) throw new Error('Observed row missing');
    const open = () => p.evaluate(id => window.__canvas.openView('agents', { kind: 'observed', id }), id);
    const spawns = () => ptyOf(p).filter(w => w.open?.spawn && w.open.attach === id).map(w => w.open!.id);
    const current = () => p.evaluate(() => window.__canvas.live.$agentsAttach?.backend.n.id as string | undefined);
    const ready = async () => {
      await terminal.waitFor();
      const helper = await current();
      if (!helper || !await until(() => ptyOf(p, helper).some(w => w.hello), ms)) throw new Error('No observed helper hello');
      return helper;
    };
    await open(); await button('Terminal').click();
    const original = await ready();
    await open();
    const retargeted = await current();
    check('Retargeting the same observed row preserves the chosen Terminal and helper', retargeted === original && await terminal.isVisible() && (await findSession(original))?.alive,
      { original, retargeted, spawns: spawns() });

    // Exercise hide independently even if the same-row assertion failed.
    if (!await terminal.isVisible()) await button('Terminal').click();
    const helper = await ready();
    await terminal.focus();
    await p.evaluate(() => window.__canvas.openView('canvas'));
    const inputDetached = !await terminal.count() && await p.evaluate(() => !document.activeElement?.closest('#mesh-detail'));
    const before = (await findSession(sid))!.acp!.seenSeq;
    const prompt = await api(`/sessions/${sid}/prompt`, 'POST', { text: 'a reply while Agents is hidden' });
    if (!prompt.ok) throw new Error(`Fixture prompt failed: ${prompt.status} ${await prompt.text()}`);
    const reply = await until(async () => { const s = await findSession(sid); return s?.state === 'done' && s.acp && s.acp.headSeq > before ? s.acp : null; }, ms);
    const hiddenHelper = (await findSession(helper))?.alive, hiddenSeen = acpSent(p, sid, 'seen').length;
    const launches = spawns().length;
    await p.evaluate(() => window.__canvas.openView('agents'));
    const resumed = await current();
    let interactive = false;
    if (await terminal.isVisible()) {
      await terminal.focus(); await p.keyboard.type('terminal still responds'); await p.keyboard.press('Enter');
      interactive = !!await until(async () => (await termText(p, '$agentsAttach')).split('terminal still responds').length >= 3, ms);
    }
    const reopenedSeen = acpSent(p, sid, 'seen').length;
    check('Hide detaches terminal input without ending, respawning, or marking the hidden transcript read',
      inputDetached && hiddenHelper && !!reply && reply.seenSeq < reply.headSeq && !hiddenSeen && !reopenedSeen
      && resumed === helper && interactive && spawns().length === launches,
      { inputDetached, helper, hiddenHelper, resumed, interactive, reply, hiddenSeen, reopenedSeen, launches, spawns: spawns() });
    if (await button('Transcript').isVisible()) await button('Transcript').click();
    const closed = await until(async () => !await findSession(helper), ms);
    check('Explicitly switching back to Transcript forgets its helper without ending the session', closed && (await findSession(sid))?.alive);
    check('The reply is marked read once its transcript is displayed', !!reply && !!await until(() => acpSent(p, sid, 'seen').some(m => m.seq === reply.headSeq), ms));
  } finally { await p.close(); await report('end'); await forget(sid); }
});

await section('Review answer and ink through hide', async () => {
  const p = await dpage();
  p.setDefaultTimeout(ms);
  const open = (id: string) => p.evaluate(id => window.__canvas.openView(id), id);
  const card = p.locator('#rv-ckind'), answer = p.locator('#rv-typein'), ink = p.locator('#rv-ink');
  const hasInk = () => ink.evaluate(node => {
    const c = node as HTMLCanvasElement;
    return c.getContext('2d')!.getImageData(0, 0, c.width, c.height).data.some((v, i) => i % 4 === 3 && v !== 0);
  });
  try {
    await new ReviewBrain([basic(1, 'Kept answer fixture', 'answer'), basic(2, 'Second answer fixture', 'answer')]).install(p);
    await open('review');
    await p.waitForFunction(() => !!document.querySelector('#rv-face')?.textContent);
    const same = await card.textContent();
    await p.locator('#rv-modes button[data-mode="type"]').click();
    await answer.fill('my unfinished answer');
    await open('canvas'); await open('review');
    check('Returning to the same Review card keeps the typed answer', await card.textContent() === same && await answer.inputValue() === 'my unfinished answer');

    await p.locator('#rv-modes button[data-mode="pen"]').click();
    await ink.waitFor();
    const box = (await ink.boundingBox())!;
    await p.mouse.move(box.x + 25, box.y + 20); await p.mouse.down();
    await p.mouse.move(box.x + 65, box.y + 50, { steps: 4 }); await p.mouse.up();
    const drawn = await hasInk();
    await open('canvas'); await open('review');
    await p.evaluate(() => new Promise<void>(r => requestAnimationFrame(() => r())));
    check('Returning to the same Review card keeps the pen strokes', drawn && await card.textContent() === same && await hasInk(), { drawn });
  } finally { await open('canvas'); await p.close(); }
});

// Keep this observation after the fresh-mesh checks as well.
// Only the observed-session listing is real. No terminal frame reaches a process.
await section('Hidden observed terminal replies only to live protocol queries', async () => {
  const p = await ctx.newPage(); watchErrors(p);
  const sockets: { ws: WebSocketRoute; packets: PtyClientMsg[] }[] = [];
  await p.routeWebSocket(u => u.pathname === '/pty', ws => {
    const packets: PtyClientMsg[] = [];
    ws.onMessage(frame => packets.push(JSON.parse(frame as string)));
    sockets.push({ ws, packets });
  });
  const observation = 'hidden-pty-6429', sid = 'hidden_pty_6429';
  const report = (kind: 'prompt' | 'end') => api('/events', 'POST', {
    harness: 'pi', wbSession: sid, attach: { kind: 'claude', id: 'cabba6e0' },
    payload: { session_id: observation, cwd: TMP, kind, ...(kind === 'prompt' ? { text: 'observed fixture' } : {}) },
  });
  const send = (ws: WebSocketRoute, packet: PtyServerMsg) => ws.send(JSON.stringify(packet));
  const inputs = (packets: PtyClientMsg[]) => packets.flatMap(m => m.t === 'in' ? [m.d] : []);
  const openOf = (packets: PtyClientMsg[]) => packets.find(m => m.t === 'open');
  const historical = '\x1b[5n', historicalReply = '\x1b[0n';
  const live = (row: number) => `\x1b[${row};1H\x1b[6n`, reply = (row: number) => `\x1b[${row};1R`;
  try {
    await p.goto(ORIGIN + '/'); await p.bringToFront();
    await p.waitForFunction(() => window.__canvas?.BOOTED);
    const started = await api('/sessions', 'POST', { sid, agent: 'stub', cwd: TMP });
    if (!started.ok) throw new Error(`Start fixture: ${started.status} ${await started.text()}`);
    const r = await report('prompt');
    if (r.status !== 204) throw new Error(`Observe fixture: ${r.status} ${await r.text()}`);
    const id = await until(() => p.evaluate(key => Object.values<ObservedSession>(window.__canvas.OBS).find(o => o.sessionId === key)?.id, observation));
    if (!id) throw new Error('Observed row missing');
    await p.evaluate(id => window.__canvas.openView('agents', { kind: 'observed', id }), id);
    await p.getByRole('button', { name: 'Terminal', exact: true }).click({ timeout: 5000 });
    const first = await until(() => sockets.find(s => openOf(s.packets)?.attach === id), 3500);
    if (!first) throw new Error('Explicit helper was not opened: ' + JSON.stringify(sockets.map(s => s.packets)));
    send(first.ws, { t: 'hello', epoch: 1, new: false, resumed: false, stream: 7, out: 10, replay: 'SNAPSHOT' + historical + '\x1b[?1004h' });
    send(first.ws, { t: 'out', d: live(2), out: 11 });
    if (!await until(() => inputs(first.packets).includes(reply(2)), 3500)) throw new Error('Visible protocol reply missing');
    const textarea = p.locator('#mesh-detail .xterm-helper-textarea');
    await textarea.focus();
    if (!await until(() => inputs(first.packets).includes('\x1b[I'), 1500)) throw new Error('Visible focus report missing');
    const boundary = 'fixture: last visible input'; // intercepted PTY; no process receives input
    const helper = await p.evaluateHandle(() => window.__canvas.live.$agentsAttach);
    // Mark the boundary on the same ordered wire, in the same browser turn as
    // hide. A visible fit can still be in transit at the Playwright observer.
    await helper.evaluate((l, boundary) => {
      l.fitNow!();
      l.backend!.input(boundary);
      return window.__canvas.openView('canvas');
    }, boundary);
    const from = await until(() => first.packets.findIndex(m => m.t === 'in' && m.d === boundary) + 1, 3500);
    if (!from) throw new Error('Visible helper boundary missing');
    const lastSize = first.packets.slice(0, from).findLast(m => m.t === 'resize') ?? openOf(first.packets)!;
    await helper.evaluate(l => {
      l.term!.paste('hidden draft'); l.backend!.input('hidden input');
      const { cols, rows } = l.term!;
      l.term!.resize(cols + 1, rows); l.backend!.resize!(cols + 1, rows);
    });
    send(first.ws, { t: 'out', d: '\x1b[?1004h' + live(3), out: 12 });
    const hiddenReply = await until(() => inputs(first.packets.slice(from)).includes(reply(3)), 1200);
    check('Detached helper replies to live queries but not paste, keyboard input, blur or resize',
      hiddenReply && !await textarea.count() && inputs(first.packets.slice(from)).join('|') === reply(3) &&
      !first.packets.slice(from).some(m => m.t === 'resize') && !inputs(first.packets).includes(historicalReply), first.packets);

    await first.ws.close({ code: 1011 });
    const second = await until(() => sockets.find(s => s !== first && openOf(s.packets)?.id === openOf(first.packets)!.id), 3500);
    if (!second) throw new Error('Hidden helper did not reconnect');
    const reopen = openOf(second.packets)!;
    send(second.ws, { t: 'hello', epoch: 1, new: false, resumed: true, stream: 7, out: 13, replay: '\r\nTAIL' + historical });
    send(second.ws, { t: 'out', d: live(4), out: 14 });
    const resumed = await until(() => inputs(second.packets).includes(reply(4)), 1200);
    check('Hidden reconnect resumes at the last offset and replies only to the new live query', resumed &&
      !reopen.spawn && reopen.resume?.stream === 7 && reopen.resume.out === 12 &&
      reopen.cols === lastSize.cols && reopen.rows === lastSize.rows && inputs(second.packets).join('|') === reply(4), second.packets);

    await p.evaluate(() => window.__canvas.openView('agents'));
    await textarea.focus(); await p.keyboard.press('k');
    const typed = await until(() => inputs(second.packets).includes('k'), 1500);
    const same = await helper.evaluate(l => window.__canvas.live.$agentsAttach === l);
    let screen = '';
    const scrollback = await until(async () => {
      screen = await termText(p, '$agentsAttach');
      return screen.includes('SNAPSHOT') && screen.includes('TAIL');
    }, 1200);
    const opens = sockets.map(s => openOf(s.packets)).filter(m => m?.id === reopen.id || m?.attach === id);
    check('Reopening keeps the same viewer and scrollback, restores input and does not respawn',
      typed && same && scrollback && opens.length === 2, { typed, same, screen, opens });
    await helper.dispose();
  } finally { await p.close(); await report('end'); await api(`/sessions/${sid}?forget=true`, 'DELETE'); }
});
