import { artifactContent, check, section, until } from '../shared.mts';
import { dpage, settled, termText } from '../daemon.mts';

await section('A real PTY and an opaque artifact own their typing, except for leader handoff', async () => {
  const p = await dpage(true, { isolated: true });
  p.setDefaultTimeout(5000);
  const ids: string[] = [];
  const view = p.locator('body');
  const leader = p.locator('#which-key');
  try {
    await p.bringToFront();
    const { terminalId, artifactId, leaderKey } = await p.evaluate(() => {
      const c = window.__canvas, L = window.L;
      for (const map of ['wb-global-map', 'wb-canvas-map', 'wb-leader-map', 'wb-term-map']) {
        L.call('define-key', [L.get(map), 'u', L.intern('wb-view-graph')]);
      }
      Object.assign(c.S.cam, { x: 0, y: 0, z: 1 }); c.applyCam();
      const term = c.addNode({ kind: 'term', backend: 'pty', shell: 'bash', name: 'Isolated PTY', env: {},
        cmd: 'printf "PTY is ready\\n"; IFS= read -r line; printf "PTY result <%s>\\n" "$line"', x: 40, y: 120, w: 600, h: 330 });
      const artifact = c.addNode({ kind: 'artifact', name: 'Key isolation artifact', capabilities: {},
        html: '<input aria-label="Isolated artifact input">', x: 690, y: 120, w: 400, h: 270 });
      (document.activeElement as HTMLElement | null)?.blur();
      const leaderKey = c.S.leader === 'F1' ? 'F1' : c.S.leader === 'C-M-SPC' ? 'Control+Alt+Space' : 'Control+Space';
      return { terminalId: term.id, artifactId: artifact.id, leaderKey };
    });
    ids.push(terminalId, artifactId);

    // Positive control: this exact Scheme binding works in the host, without a leader.
    await p.keyboard.press('u');
    await p.locator('body[data-view="graph"]').waitFor();
    await p.evaluate(() => window.__canvas.openView('canvas'));
    await p.locator('body[data-view="canvas"]').waitFor();

    const terminal = p.locator(`.node[data-id="${terminalId}"] .xterm-helper-textarea`);
    if (!await until(async () => (await termText(p, terminalId)).includes('PTY is ready'), 5000)) throw new Error('PTY never reached its real read');
    await terminal.focus(); await p.keyboard.press('u'); await p.keyboard.press('Enter');
    const received = await until(async () => (await termText(p, terminalId)).includes('PTY result <u>'), 5000);
    check('The literal matching key reaches the PTY, and the host command never runs',
      received && await view.getAttribute('data-view') === 'canvas' && await leader.isHidden());

    const frame = p.locator(`.node[data-id="${artifactId}"] iframe`);
    const textbox = artifactContent(frame).getByRole('textbox', { name: 'Isolated artifact input' });
    await textbox.focus(); await p.keyboard.press('u');
    check('The matching key inserts text in the opaque frame without running the host command',
      await textbox.inputValue() === 'u' && await view.getAttribute('data-view') === 'canvas' && await leader.isHidden());

    await p.keyboard.press(leaderKey); await leader.waitFor();
    check('The configured leader opens the host menu without running a command',
      await view.getAttribute('data-view') === 'canvas' && await frame.evaluate(el => document.activeElement !== el));
    await textbox.focus(); await p.keyboard.press(leaderKey);
    await textbox.evaluate(async () => (await wb.use('permissions')).state('open'));
    check('Refocusing the iframe does not rearm the handoff while the host menu is still open',
      await leader.isVisible() && await frame.evaluate(el => document.activeElement === el));
    await p.locator('#view-name').focus();
    await p.keyboard.press('u');
    await p.locator('body[data-view="graph"]').waitFor();
    check('Only the next host key runs the leader’s command', await leader.isHidden());
  } finally {
    try { await p.evaluate(ids => ids.forEach(id => window.__canvas.removeNode(id)), ids); await settled(p); }
    finally { await p.close(); }
  }
});
