import { dpage, newTerm, settled } from '../daemon.mts';
import { artifactContent, check, section, until } from '../shared.mts';

await section('Layout chords run in layout text frames, not a terminal or sandbox', async () => {
  const p = await dpage(true, { isolated: true });
  p.setDefaultTimeout(5000);
  const root = p.locator('#v-editor-layout'), groups = root.locator('.layout-group');
  const active = root.locator('.layout-group[data-active=true]'), sidebar = root.locator('.layout-sidebar');
  const sessions = root.getByRole('region', { name: 'Session panel' });
  const tab = (name: string | RegExp) => active.getByRole('tab', { name, selected: true, exact: true });
  const openScratch = (id: string) => p.evaluate(id => window.__canvas.openView('editor-layout', { kind: 'scratch', id }), id);
  const keys = async (...seq: string[]) => { for (const key of seq) await p.keyboard.press(key); };
  const layoutKeys = async (...seq: string[]) => { await active.locator('.layout-text textarea:focus').waitFor(); await keys(...seq); };
  let sid: string | undefined, artifact: string | undefined, input = '', viewerReady = false;
  p.on('websocket', ws => {
    if (!ws.url().endsWith('/pty')) return;
    let viewer = false;
    ws.on('framesent', f => {
      const m = JSON.parse(String(f.payload)) as PtyClientMsg;
      if (m.t === 'open') viewer = m.id === sid && !m.spawn;
      if (viewer && m.t === 'in') input += m.d;
    });
    ws.on('framereceived', f => { if (viewer && JSON.parse(String(f.payload)).t === 'hello') viewerReady = true; });
  });
  try {
    await openScratch('key test alpha'); await openScratch('key test beta');
    await layoutKeys('Control+x', 't', 'Shift+o'); await tab('key test alpha').waitFor();
    await layoutKeys('Control+x', 't', 'o'); await tab('key test beta').waitFor();
    await layoutKeys('Control+x', 't', '0'); await tab('key test alpha').waitFor();
    await layoutKeys('Control+x', 't', '2'); await tab(/^scratch-/).waitFor();
    await p.evaluate(() => { window.L.evalText(`(define-key wb-editor-layout-map "C-c n" 'wb-layout-next-tab)`); });
    await layoutKeys('Control+c', 'n'); await tab('key test alpha').waitFor();
    check('Layout tab chords and a Scheme rebinding select, close and create real tabs',
      await active.getByRole('tab').count() === 2 && !await active.getByRole('tab', { name: 'key test beta' }).count());

    await layoutKeys('Control+c', 'l', 's'); await sidebar.waitFor({ state: 'hidden' });
    await layoutKeys('Control+c', 'l', 's'); await sidebar.waitFor();
    await layoutKeys('Control+c', 'l', '3'); await groups.nth(1).waitFor();
    await layoutKeys('Control+c', 'l', 'o');
    await p.waitForFunction(() => document.querySelectorAll('.layout-group')[1]?.getAttribute('data-active') === 'true');
    await layoutKeys('Control+c', 'l', '2'); await groups.nth(2).waitFor();
    await layoutKeys('Control+c', 'l', '0'); await groups.nth(2).waitFor({ state: 'detached' });
    await layoutKeys('Control+c', 'l', 'p'); await sessions.waitFor();
    check('Layout frame chords navigate and resize the visible layout, not the Edwin window tree',
      await groups.count() === 2 && await p.evaluate(() => window.Ed.leaves(window.Ed.E.frame!.wroot).length === 1));

    sid = await newTerm(p, 'key test PTY');
    await p.waitForFunction(sid => window.__canvas.SESS[sid]?.alive, sid);
    await p.evaluate(sid => window.__canvas.openView('editor-layout', { kind: 'session', sid }), sid);
    if (!await until(() => viewerReady, 3500)) throw new Error('The layout terminal viewer did not attach');
    const terminal = sessions.locator('.layout-session:not([hidden]) .xterm-helper-textarea');
    await terminal.focus();
    await keys('Control+c', 'l', 's');
    check('A layout-view terminal gets the chord bytes without hiding layout files',
      !!await until(() => input.includes('\x03ls'), 2500) && await sidebar.isVisible(), input);

    artifact = await p.evaluate(() => window.__canvas.addNode({ kind: 'artifact', name: 'Key test sandbox', x: 8, y: 8, w: 360, h: 270,
      html: '<input aria-label="Sandbox text">', capabilities: {} }).id);
    await p.evaluate(id => window.__canvas.openView('editor-layout', { kind: 'artifact', id }), artifact);
    const field = artifactContent(active.locator('iframe')).getByRole('textbox', { name: 'Sandbox text' });
    await field.focus(); await keys('Control+c', 'n');
    check('A sandbox input keeps its keys even when the matching host chord has been rebound',
      await field.inputValue() === 'n' && await tab('Key test sandbox').count() === 1);
  } finally {
    try {
      await p.evaluate(ids => { for (const id of ids) if (id) window.__canvas.removeNode(id); }, [artifact, sid]);
      await settled(p);
    } finally { await p.close(); }
  }
});
