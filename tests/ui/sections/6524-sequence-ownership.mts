import { ORIGIN, newDaemonPage } from '../daemon.mts';
import { artifactContent, check, section } from '../shared.mts';

await section('Key sequences and replay stay with their originating surface and view', async () => {
  const p = await newDaemonPage({ isolated: true });
  p.setDefaultTimeout(5000);
  const ids: string[] = [];
  try {
    const headers = { etag: '"sequence-keys"', 'x-workbench-board-scope': 'sequence-keys' };
    await p.route('**/api/board', r => r.request().method() === 'GET'
      ? r.fulfill({ json: { v: 5, nodes: {}, edges: [], strokes: [], shapes: [], views: {}, cam: { x: 0, y: 0, z: 1 } }, headers })
      : r.fulfill({ status: 204, headers }));
    await p.goto(ORIGIN); await p.bringToFront();
    await p.waitForFunction(() => window.__canvas?.BOOTED && window.__perf?.frame?.ready);
    const fixture = await p.evaluate(() => {
      const { __canvas: C, L } = window;
      const draft = document.createElement('textarea'); draft.id = 'sequence-draft';
      Object.assign(draft.style, { position: 'fixed', top: '100px', left: '12px', zIndex: '200', width: '180px' });
      document.body.append(draft);
      L.evalText(`(define wb-review-sequence-hits 0)
        (define-command (wb-review-sequence-hit) "Count a completed key sequence." (interactive)
          (set! wb-review-sequence-hits (+ wb-review-sequence-hits 1)))
        (define-key wb-leader-v-map "x" 'wb-review-sequence-hit)
        (define-key wb-text-map "M-u x" 'wb-review-sequence-hit)
        (define-key wb-text-map "M-u M-i" 'wb-review-sequence-hit)
        (define-key wb-canvas-map "M-u x" 'wb-review-sequence-hit)
        (define-key wb-editor-layout-map "C-SPC" 'wb-review-sequence-hit)`);
      const term = C.addNode({ kind: 'term', backend: 'pty', shell: 'bash', name: 'Replay terminal', env: {}, x: 340, y: 170, w: 530, h: 300 });
      const artifact = C.addNode({ kind: 'artifact', name: 'Replay artifact', capabilities: {}, html: '<input aria-label="Artifact draft">', x: 900, y: 170, w: 350, h: 250 });
      return { term: term.id, artifact: artifact.id };
    });
    ids.push(fixture.term, fixture.artifact);
    const draft = p.locator('#sequence-draft'), menu = p.locator('#which-key');
    const term = p.locator(`.node[data-id="${fixture.term}"] .xterm-helper-textarea`);
    const leader = () => p.keyboard.press('Control+Space');
    const submap = async () => { await leader(); await menu.waitFor(); await p.keyboard.press('v'); };
    const hits = () => p.evaluate(() => Number(window.L.get('wb-review-sequence-hits')));
    const blur = () => p.evaluate(() => (document.activeElement as HTMLElement)?.blur());
    const show = (view: string) => p.evaluate(view => window.__canvas.openView(view), view);

    await submap(); await p.keyboard.press('x');
    check('A submap can complete on the surface that opened it', await hits() === 1);

    await submap(); await draft.click(); await p.keyboard.press('x');
    check('Clicking a draft cancels a leader submap and the suffix becomes text',
      await hits() === 1 && await draft.inputValue() === 'x' && await menu.isHidden());
    await blur();

    const beforeSwitch = await hits();
    await submap(); await p.locator('#view-name').click();
    await p.locator('#pal-list .pi[data-command="wb-view-graph"]').click();
    await p.locator('body[data-view="graph"]').waitFor(); await p.keyboard.press('x');
    check('Switching views with the mouse cancels the old leader submap', await hits() === beforeSwitch && await menu.isHidden());
    await show('canvas');

    const beforeField = await hits();
    await draft.focus(); await p.keyboard.press('Alt+u'); await p.keyboard.press('Alt+i');
    const inField = await hits();
    check('A modified prefix can complete on its initiating field', inField === beforeField + 1);
    await p.keyboard.press('Alt+u'); await blur(); await p.keyboard.press('x');
    check('An ordinary field prefix cannot complete in Canvas after blur to body', await hits() === inField);

    await term.focus();
    await submap();
    await p.evaluate(id => window.__canvas.openView('canvas', { kind: 'node', id }), fixture.term);
    check('Retargeting Canvas cancels the leader even when the terminal keeps focus',
      await menu.isHidden() && await term.evaluate(input => document.activeElement === input));
    const bytes = await p.evaluateHandle(id => {
      const bytes: string[] = [];
      window.__canvas.live[id].term.onData((s: string) => bytes.push(s));
      return bytes;
    }, fixture.term);
    await leader(); await leader();
    check('Double leader replays into the still-focused xterm', (await bytes.jsonValue()).join('') === '\0');
    await leader(); await draft.focus(); await leader();
    check('Double leader cannot replay into a still-connected terminal that lost focus', (await bytes.jsonValue()).join('') === '\0');
    await blur(); await p.keyboard.press('Escape');

    await p.evaluate(() => window.__canvas.openView('editor-layout', { kind: 'scratch', id: 'owned-leader' }));
    await p.waitForFunction(() => !!document.activeElement?.closest('.edwin-frame'));
    const ownEditor = await hits();
    await leader(); await leader();
    await p.waitForFunction(previous => window.L.get('wb-review-sequence-hits') === previous + 1, ownEditor);
    const beforeEditor = await hits();
    await leader(); await blur(); await leader();
    check('Double leader cannot invoke the editor binding after the editor loses focus', await hits() === beforeEditor);
    await p.keyboard.press('Escape'); await show('canvas');

    const frame = p.locator(`.node[data-id="${fixture.artifact}"] iframe`);
    const input = artifactContent(frame).getByRole('textbox', { name: 'Artifact draft' });
    await input.focus(); await leader(); await menu.waitFor();
    await input.focus(); await leader();
    await input.evaluate(async () => (await wb.use('permissions')).state('open'));
    check('Refocusing the source artifact does not rearm the visible handoff',
      await menu.isVisible() && await frame.evaluate(f => document.activeElement === f));
    await draft.fill(''); await p.keyboard.press('x');
    check('Focusing a different interior closes the artifact menu and restores native input', await menu.isHidden() && await draft.inputValue() === 'x');
    await input.focus(); await leader();
    await input.evaluate(async () => (await wb.use('permissions')).state('open'));
    check('Closing the menu allows the artifact to hand off again',
      await menu.isVisible() && await frame.evaluate(f => document.activeElement !== f));
  } finally {
    try { await p.evaluate(ids => ids.forEach(id => window.__canvas.removeNode(id)), ids); }
    finally { await p.close(); }
  }
});
