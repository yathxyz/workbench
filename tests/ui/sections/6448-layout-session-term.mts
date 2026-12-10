import { randomUUID } from 'node:crypto';
import { newDaemonPage, ORIGIN, sessions } from '../daemon.mts';
import { check, section, until } from '../shared.mts';

// A real PTY child, with an out-of-panel owner that can request output while the
// viewer is parked. Raw mode delivers xterm's status reply as bytes, not keys.
const cmd = String.raw`stty raw -echo icrnl
printf '\033[?1049hREADY\r\n'
while IFS= read -r line; do
  case "$line" in
    query)
      printf '\033[1;1H\033[6n'
      IFS= read -r -N 2 prefix
      IFS= read -r -d R answer
      printf '\r\nLIVE-REPLY:%s\r\n' "$answer"
      ;;
    size) printf 'SIZE:%s\r\n' "$(stty size)" ;;
    *) printf 'INPUT:%s\r\n' "$line" ;;
  esac
done`;

await section('The layout panel parks a borrowed PTY without controlling it when hidden', async () => {
  const p = await newDaemonPage({ isolated: true }); p.setDefaultTimeout(5000);
  const sid = `layout-term-${randomUUID()}`;
  const layout = p.locator('#v-editor-layout'), pane = layout.locator('.layout-panel .layout-session');
  const rows = pane.locator('.xterm-rows'), input = pane.locator('.xterm-helper-textarea');
  const button = (name: string) => layout.getByRole('button', { name, exact: true });
  const current = async () => (await sessions()).find(s => s.sid === sid);
  const show = (s: SessionSummary) => p.evaluate(({ sid, host, createdAt }) =>
    window.__canvas.openView('editor-layout', { kind: 'session', sid, source: host, epoch: createdAt }), s);
  const paste = (text: string) => input.evaluate((el, text) => {
    const data = new DataTransfer(); data.setData('text/plain', text);
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  }, text);
  const startOwner = () => p.evaluateHandle(({ sid, cmd }) => {
    const ws = new WebSocket(location.origin.replace(/^http/, 'ws') + '/pty');
    const owner = { output: '', send(m: PtyClientMsg) { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m)); } };
    ws.onopen = () => owner.send({ t: 'open', id: sid, cmd, shell: 'bash', spawn: true, cols: 80, rows: 24 });
    ws.onmessage = e => { const m: PtyServerMsg = JSON.parse(e.data); if (m.t === 'out') owner.output += m.d; };
    return owner;
  }, { sid, cmd });
  let owner: Awaited<ReturnType<typeof startOwner>> | undefined;
  const viewers: { sent: PtyClientMsg[]; recv: PtyServerMsg[] }[] = [];
  let hold = false, release: (() => void) | undefined, reports = true;
  const delayed: (() => void)[] = [];
  await p.routeWebSocket(/\/rpc$/, ws => {
    const real = ws.connectToServer();
    real.onMessage(frame => {
      const m: HubMsg = JSON.parse(String(frame));
      if (!reports && (m.t === 'gone' && m.sid === sid || m.t === 'session' && m.session.sid === sid)) delayed.push(() => ws.send(frame));
      else ws.send(frame);
    });
  });
  await p.routeWebSocket(/\/pty$/, ws => {
    const real = ws.connectToServer();
    let viewer: (typeof viewers)[number] | undefined;
    ws.onMessage(frame => {
      const m: PtyClientMsg = JSON.parse(String(frame));
      if (m.t === 'open' && m.id === sid && !m.spawn && !viewer) { viewer = { sent: [], recv: [] }; viewers.push(viewer); }
      viewer?.sent.push(m);
      if (viewer && hold && m.t === 'open') release = () => real.send(frame);
      else real.send(frame);
    });
    real.onMessage(frame => {
      const m: PtyServerMsg = JSON.parse(String(frame));
      viewer?.recv.push(m);
      // A raw device query in replay must not reply. Preserve the real hub's
      // acknowledgement and snapshot, appending the query only at the browser.
      if (viewer && viewers.length === 1 && m.t === 'hello') ws.send(JSON.stringify({ ...m, replay: (m.replay || '') + '\x1b[5n' }));
      else ws.send(frame);
    });
  });
  try {
    await p.goto(ORIGIN + '/'); await p.bringToFront();
    await p.waitForFunction(() => window.__canvas?.BOOTED);
    owner = await startOwner();
    await p.waitForFunction(o => o.output.includes('READY'), owner);
    await p.waitForFunction(sid => window.__canvas.SESS[sid]?.alive, sid);
    const first = (await current())!;
    await show(first);
    await layout.locator('.layout-panel').getByRole('tab', { name: sid, selected: true }).waitFor();
    await p.waitForFunction(() => document.querySelector('.layout-session .xterm-rows')?.textContent?.includes('READY'));
    const trace = viewers[0];
    await input.focus();
    check('The focused visible terminal can size the PTY', await until(() => trace.sent.some(m => m.t === 'resize'), 2500), trace.sent);
    await paste('visible-input\n');
    await p.waitForFunction(o => o.output.includes('INPUT:visible-input'), owner);

    const textarea = (await input.elementHandle())!;
    await button('Sessions').click();
    await pane.waitFor({ state: 'hidden' });
    const parked = await pane.evaluate(el => el instanceof HTMLElement && el.hidden && el.inert);
    const start = trace.sent.length;
    await paste('hidden-input\n');
    await p.setViewportSize({ width: 1300, height: 900 });
    await owner.evaluate(o => o.send({ t: 'in', d: 'query\n' }));
    // The program receives the actual live reply while the panel is still hidden.
    await p.waitForFunction(o => o.output.includes('LIVE-REPLY:1;1'), owner);
    const inReplay = trace.sent.some(m => m.t === 'in' && m.d.includes('\x1b[0n'));
    const hidden = trace.sent.slice(start);
    check('A parked PTY answers only the live query, with no paste or resize', parked && !inReplay &&
      hidden.length === 1 && hidden[0].t === 'in' && hidden[0].d === '\x1b[1;1R', hidden);

    await button('Sessions').click();
    await input.waitFor({ state: 'attached' });
    await p.waitForFunction(() => document.querySelector('.layout-session .xterm-rows')?.textContent?.includes('LIVE-REPLY:1;1'));
    const same = await textarea.evaluate(el => document.querySelector('.layout-session .xterm-helper-textarea') === el);
    await textarea.dispose();
    check('Reopen shows parked output on the same terminal and attachment', same && await rows.isVisible() && viewers.length === 1 &&
      trace.sent.filter(m => m.t === 'open').length === 1 && trace.sent[0].t === 'open' && trace.sent[0].expectedEpoch === first.createdAt, trace.sent);
    await button('Close session tab').click();
    const detached = await until(async () => { const s = await current(); return s?.alive && s.viewers === 1 && s.pty?.pid === first.pty?.pid; }, 2500);
    check('Closing the panel tab detaches without creating a card or ending its PTY', detached &&
      !await p.evaluate(sid => Object.hasOwn(window.__canvas.S.nodes, sid), sid) && !trace.sent.some(m => m.t === 'kill'), trace.sent);

    // Hold a real panel open before wb-web sees it. Keep the old listing at the
    // browser until the stale open has been dispatched against the replacement.
    hold = true; reports = false;
    await show(first);
    if (!await until(() => release, 2500)) throw new Error('second panel attach not held');
    await owner.evaluate(o => o.send({ t: 'kill' }));
    if (!await until(async () => !(await current()), 5000)) throw new Error('old PTY was not forgotten');
    await owner.dispose(); owner = await startOwner();
    await p.waitForFunction(o => o.output.includes('READY'), owner);
    const replacement = (await current())!;
    hold = false; release!();
    const stale = viewers[1];
    const refused = await until(() => stale.recv.find(m => m.t === 'error' || m.t === 'hello'), 2500);
    await owner.evaluate(o => o.send({ t: 'in', d: 'size\n' }));
    await p.waitForFunction(o => o.output.includes('SIZE:'), owner);
    const after = await current();
    check('A delayed panel open cannot attach to or resize a replacement with the same sid', replacement.createdAt !== first.createdAt &&
      refused?.t === 'error' && refused.code === 'stale' && after?.viewers === 1 && after.pty?.pid === replacement.pty?.pid &&
      (await owner.evaluate(o => o.output)).includes('SIZE:24 80'), { refused, after });
    reports = true; for (const deliver of delayed) deliver();
    check('Neither panel open ever asks to create or kill a PTY', viewers.every(v => v.sent.every(m => m.t !== 'kill' && (m.t !== 'open' || m.spawn === false))), viewers.map(v => v.sent));
  } finally {
    if (owner) {
      await owner.evaluate(o => o.send({ t: 'kill' }));
      await until(async () => !(await current()), 2500);
      await owner.dispose();
    }
    await p.close();
  }
});
