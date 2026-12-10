import { boardState, newDaemonPage, ORIGIN } from '../daemon.mts';
import { check, section, until } from '../shared.mts';

await section('Live key ownership', async () => {
  const p = await newDaemonPage({ isolated: true });
  p.setDefaultTimeout(5000);
  try {
    // Changes to the current view and tree are saved. Keep the fixture out of the shared board.
    let board = JSON.stringify({ v: 5, nodes: {}, edges: [], strokes: [], shapes: [], views: {}, cam: { x: 0, y: 0, z: 1 } });
    const headers = { etag: '"key-ownership"', 'X-Workbench-Board-Scope': 'key-ownership' };
    await p.route('**/api/board', route => {
      if (route.request().method() === 'GET') return route.fulfill({ contentType: 'application/json', body: board, headers });
      board = route.request().postData()!;
      return route.fulfill({ status: 204, headers });
    });
    await p.goto(ORIGIN + '/');
    await p.waitForFunction(() => window.__canvas?.BOOTED && window.__canvas.FR.ready, undefined, { timeout: 30000 });
    await p.bringToFront();
    const search = p.locator('#g-q');
    await p.keyboard.press('Alt+3'); await search.waitFor();
    await p.evaluate(() => {
      const { L } = window, global = L.get('wb-global-map'), graph = L.get('wb-graph-map');
      L.call('define-key', [global, 'C-a', L.intern('wb-view-canvas')]);
      L.call('define-key', [graph, 'j', L.intern('wb-view-canvas')]);
      L.call('define-key', [graph, 'M-b', L.intern('wb-view-canvas')]);
    });
    const before = await boardState(p);
    await search.fill('Replace all of this');
    await p.keyboard.press('Control+a'); await p.keyboard.press('j');
    const text = await search.inputValue();
    await p.keyboard.press('Alt+b');
    const typing = await boardState(p);
    check('Graph search owns selection and typing even when the global and Graph maps bind those keys; Alt-B still toggles the tree',
      text === 'j' && typing.view === 'graph' && typing.tree !== before.tree, { before, text, typing });

    const compositionKept = await search.evaluate(input => {
      const { L } = window, map = L.get('wb-graph-search-map');
      L.call('define-key', [map, 'j', L.intern('wb-view-canvas')]);
      const composing = new KeyboardEvent('keydown', { key: 'j', code: 'KeyJ', isComposing: true, bubbles: true, cancelable: true });
      input.dispatchEvent(composing);
      L.call('define-key', [map, 'j', false]);
      return !composing.defaultPrevented;
    });
    check('IME composition does not fire even an explicit Graph search binding', compositionKept && (await boardState(p)).view === 'graph');

    // macOS Option can produce a non-Latin character; the chord still follows KeyB.
    const option = await search.evaluate(input => {
      const e = new KeyboardEvent('keydown', { key: '∫', code: 'KeyB', altKey: true, bubbles: true, cancelable: true });
      input.dispatchEvent(e);
      return e.defaultPrevented;
    });
    const afterText = await boardState(p);
    check('An Option-produced character still invokes the approved Alt-B shortcut from text', option && afterText.view === 'graph' && afterText.tree === before.tree);

    const reserved = await p.evaluate(() => {
      (document.activeElement as HTMLElement | null)?.blur();
      const { L } = window, graph = L.get('wb-graph-map');
      const accelerators: [string, KeyboardEventInit][] = [
        ['C-w', { key: 'w', code: 'KeyW', ctrlKey: true }],
        ['C-n', { key: 'n', code: 'KeyN', ctrlKey: true }],
        ['<super-w>', { key: 'w', code: 'KeyW', metaKey: true }],
        ['C-S-TAB', { key: 'Tab', code: 'Tab', ctrlKey: true, shiftKey: true }],
      ];
      return accelerators.filter(([key, event]) => {
        L.call('define-key', [graph, key, L.intern('wb-view-canvas')]);
        // Do not really close the Chromium tab: observe whether the host consumes the accelerator if delivered.
        const e = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...event });
        document.body.dispatchEvent(e);
        return e.defaultPrevented;
      }).map(([key]) => key);
    });
    check('Browser accelerators stay native even when a user adds competing Graph bindings',
      !reserved.length && (await boardState(p)).view === 'graph', reserved);

    await p.keyboard.press('Alt+b');
    const ambient = await until(async () => { const s = await boardState(p); return s.view === 'canvas' && s; });
    check('Outside the search field the same Alt-B goes to the live Graph map, not the global tree command',
      ambient && ambient.tree === afterText.tree, ambient);

    await p.keyboard.press('Alt+3'); await search.waitFor();
    await p.evaluate(() => {
      const { L } = window;
      L.call('define-key', [L.get('wb-graph-search-map'), 'M-b', L.intern('wb-view-outline')]);
    });
    await search.press('Alt+b');
    const targeted = await until(async () => { const s = await boardState(p); return s.view === 'outline' && s; });
    check('A binding deliberately scoped to Graph search can shadow the global command without affecting typing elsewhere',
      targeted && targeted.tree === afterText.tree, targeted);

    await p.keyboard.press('Alt+1');
    await p.locator('body[data-view="canvas"]').waitFor();
    const clipboard = await p.evaluateHandle(() => {
      (document.activeElement as HTMLElement | null)?.blur();
      const received: string[] = [];
      document.addEventListener('keydown', e => {
        if (!e.defaultPrevented && (e.ctrlKey || e.metaKey) && /^[cxv]$/.test(e.key)) received.push((e.ctrlKey ? 'Control+' : 'Meta+') + e.key);
      });
      return received;
    });
    const clipboardKeys = ['Control+c', 'Control+x', 'Control+v', 'Meta+c', 'Meta+x', 'Meta+v'];
    for (const key of clipboardKeys) await p.keyboard.press(key);
    const delivered = await clipboard.jsonValue();
    check('Canvas copy, cut and paste chords reach the browser without being swallowed', delivered.join() === clipboardKeys.join(), delivered);

    const xterm = p.locator('#side-term .xterm-helper-textarea');
    if ((await boardState(p)).dock) await p.keyboard.press('Control+Backquote');
    await p.keyboard.press('Control+Backquote');
    await p.locator('#side-term').waitFor();
    await xterm.focus();
    const inTerminal = await xterm.evaluate(e => e === document.activeElement);
    await p.keyboard.press('Control+Backquote');
    check('The dock chord closes the pane from inside its own terminal',
      inTerminal && await until(async () => !(await boardState(p)).dock));

    const which = p.locator('#which-key'), help = p.locator('#help');
    let previous = 'Control+Space';
    for (const [command, key] of [['wb-leader-ctrl-alt-space', 'Control+Alt+Space'], ['wb-leader-f1', 'F1']]) {
      // Test gestures on the board, not the native button to which closing Help returns focus.
      await p.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      await p.evaluate(command => window.L.call(command), command);
      await p.keyboard.press(previous);
      const oldReleased = await which.isHidden();
      await p.keyboard.press(key); await which.waitFor().catch(async () => {
        const owner = await p.evaluate(() => ({ leader: window.__canvas.S.leader, active: document.activeElement?.outerHTML.slice(0, 100),
          overlay: [...document.querySelectorAll('dialog:modal,.overlay:not([hidden])')].map(e => e.id) }));
        throw new Error(`${key} did not open the leader menu: ${JSON.stringify(owner)}`);
      });
      await p.keyboard.press('Shift+Slash'); await help.waitFor().catch(() => { throw new Error(`Help did not open from ${key}`); });
      await p.keyboard.press('Escape'); await help.waitFor({ state: 'hidden' }).catch(() => { throw new Error(`Help did not close after ${key}`); });
      check(`Moving the leader to ${key} releases ${previous} and the new gesture can open Help`, oldReleased && await which.isHidden());
      previous = key;
    }

    await p.keyboard.press('Alt+2');
    await p.locator('#v-ranger').waitFor();
    const bookmarks = await p.evaluateHandle(() => {
      (document.activeElement as HTMLElement | null)?.blur();
      const hits: string[] = [];
      for (const action of ['set', 'jump']) {
        window.L.CMD(`wb-ranger-bookmark-${action}`, '', '', 'Record a physical register chord', () => { hits.push(action); return false; });
      }
      return hits;
    });
    const leaves = Array.from({ length: 95 }, (_, i) => String.fromCharCode(i + 32));
    for (const prefix of ['m', "'"]) for (const leaf of leaves) {
      await p.keyboard.press(prefix);
      await p.keyboard.press(leaf === ' ' ? 'Space' : leaf === '+' ? 'Shift+Equal' : leaf);
    }
    const actual = await bookmarks.jsonValue();
    check('All printable ASCII register leaves physically reach their Set or Jump command',
      actual.length === leaves.length * 2 && actual.every((action, i) => action === (i < leaves.length ? 'set' : 'jump')), actual);
  } finally { await p.close(); }
});
