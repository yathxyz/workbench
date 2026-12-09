import { randomUUID } from 'node:crypto';
import { newDaemonPage, ORIGIN, sessions } from '../daemon.mts';
import { check, section, until } from '../shared.mts';

// The PTY, not a synthetic data event, enables xterm's focus mode and asks for a live status report.
const cmd = String.raw`stty raw -echo icrnl
printf 'READY\r\n'
while IFS= read -r line; do
  case "$line" in
    *enable) printf '\033[?1004hFOCUS-MODE\r\n' ;;
    *query)
      printf '\033[5n'
      IFS= read -r -N 4 reply
      if [[ "$reply" == $'\033[0n' ]]; then printf 'STATUS-REPLY\r\n'; fi
      ;;
  esac
done`;

await section('Borrowed terminals do not report the host’s focus changes', async () => {
  const p = await newDaemonPage({ isolated: true }); p.setDefaultTimeout(5000);
  const sid = `layout-focus-${randomUUID()}`, second = sid + '-other';
  const layout = p.locator('#v-editor-layout'), panel = layout.getByRole('region', { name: 'Session panel' });
  const tab = (id: string) => panel.getByRole('tab', { name: id, exact: true });
  const active = panel.locator('.layout-session:not([hidden])');
  const input = active.locator('.xterm-helper-textarea');
  const inputs: string[] = [];
  await p.routeWebSocket(/\/pty$/, ws => {
    const real = ws.connectToServer();
    let viewer = false;
    ws.onMessage(frame => {
      const m = JSON.parse(String(frame)) as PtyClientMsg;
      if (m.t === 'open') viewer = m.id === sid && !m.spawn;
      if (viewer && m.t === 'in') inputs.push(m.d);
      real.send(frame);
    });
  });
  const start = (id: string) => p.evaluateHandle(({ id, cmd }) => {
    const ws = new WebSocket(location.origin.replace(/^http/, 'ws') + '/pty');
    const owner = { output: '', send(m: PtyClientMsg) { ws.send(JSON.stringify(m)); } };
    ws.onopen = () => owner.send({ t: 'open', id, cmd, shell: 'bash', spawn: true, cols: 80, rows: 24 });
    ws.onmessage = e => { const m: PtyServerMsg = JSON.parse(e.data); if (m.t === 'out') owner.output += m.d; };
    return owner;
  }, { id, cmd });
  const open = async (id: string) => {
    await p.waitForFunction(id => window.__canvas.SESS[id]?.alive, id);
    await p.evaluate(id => window.__canvas.openView('editor-layout', { kind: 'session', sid: id }), id);
    await active.getByText('READY', { exact: true }).waitFor();
  };
  const focusReports = (frames: string[]) => frames.filter(d => d === '\x1b[I' || d === '\x1b[O');
  const owners: Awaited<ReturnType<typeof start>>[] = [];
  try {
    await p.goto(ORIGIN + '/'); await p.bringToFront();
    await p.waitForFunction(() => window.__canvas?.BOOTED);
    owners.push(await start(sid), await start(second));
    await open(second); await open(sid);
    const [owner] = owners;
    await input.focus();
    await owner.evaluate(o => o.send({ t: 'in', d: 'enable\n' }));
    await active.getByText('FOCUS-MODE', { exact: true }).waitFor();
    await p.keyboard.press('ArrowUp');
    if (!await until(() => inputs.includes('\x1b[A'), 5000)) throw new Error('xterm did not send the ArrowUp escape sequence');
    check('Live DECSET 1004 emits no focus report for a borrowed terminal', focusReports(inputs).length === 0, inputs);

    const beforePaste = inputs.length;
    await input.evaluate(el => {
      const clipboardData = new DataTransfer(); clipboardData.setData('text/plain', '\x1b[O');
      el.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
    });
    check('Explicit input with the same bytes as a focus report still reaches the PTY', await until(() => inputs.slice(beforePaste).includes('\x1b[O'), 5000), inputs);

    const query = async (count: number) => {
      await owner.evaluate(o => o.send({ t: 'in', d: 'query\n' }));
      await p.waitForFunction(({ o, count }) => o.output.split('STATUS-REPLY').length === count + 1, { o: owner, count });
    };
    const beforeCollapse = inputs.length;
    const toggle = layout.getByRole('button', { name: 'Sessions', exact: true });
    await toggle.click(); await panel.waitFor({ state: 'hidden' });
    await query(1);
    check('Clicking Sessions sends only the live device reply, not the pre-click xterm blur report',
      inputs.slice(beforeCollapse).join('') === '\x1b[0n', inputs.slice(beforeCollapse));

    const beforeSwitch = inputs.length;
    await toggle.click(); await input.focus();
    await tab(second).click(); await panel.getByRole('tab', { name: second, selected: true }).waitFor();
    await query(2);
    check('Switching tabs sends the live device reply without xterm focus or blur reports',
      inputs.slice(beforeSwitch).join('') === '\x1b[0n', inputs.slice(beforeSwitch));
  } finally {
    for (const owner of owners) {
      await owner.evaluate(o => { try { o.send({ t: 'kill' }); } catch {} });
      await owner.dispose();
    }
    await until(async () => !(await sessions()).some(s => s.sid === sid || s.sid === second), 2500);
    await p.close();
  }
});
