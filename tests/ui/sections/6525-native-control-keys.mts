import { routeSocket } from '../native-socket.mts';
import { newDaemonPage, ORIGIN } from '../daemon.mts';
import { check, section, TMP, until } from '../shared.mts';

await section('Native controls and browser shortcuts own their keys before the Workbench maps', async () => {
  const p = await newDaemonPage({ isolated: true });
  p.setDefaultTimeout(5000);
  try {
    await p.route('**/api/board', r => r.request().method() === 'GET'
      ? r.fulfill({ json: { v: 5, nodes: {}, edges: [], strokes: [], shapes: [], views: {}, cam: { x: 0, y: 0, z: 1 } }, headers: { etag: '"native-keys"' } })
      : r.fulfill({ status: 204 }));
    const decisions: JsonValue[] = [];
    await routeSocket(p, /\/acp$/, ws => {
      const send = (...messages: object[]) => messages.forEach(m => ws.send(JSON.stringify(m)));
      ws.onMessage(raw => {
        const m: AcpClientMsg = JSON.parse(String(raw));
        if (m.t === 'permission') decisions.push(m.outcome);
        if (m.t !== 'open') return;
        send({ t: 'hello', status: 'attached', head: 1, from: 1, info: {
          sid: m.id, kind: 'acp', host: 'fixture', createdAt: 123, updatedAt: 123, alive: true, viewers: 1, cwd: TMP,
          state: 'waiting_permission', acp: { agent: 'stub', agentSessionId: 'native-keys', revivable: true, activity: 'none', pending: [], headSeq: 1, seenSeq: 0 },
        } }, { t: 'ev', ev: { seq: 1, ts: 123, e: 'permission', toolCall: { title: 'Local test request' }, options: [
          { optionId: 'yes', name: 'Allow', kind: 'allow_once' }, { optionId: 'no', name: 'Reject', kind: 'reject_once' },
        ] } }, { t: 'replayed', head: 1, truncated: false });
      });
    });
    await p.goto(ORIGIN); await p.bringToFront();
    await p.waitForFunction(() => window.__canvas?.BOOTED && window.__canvas.FR.ready, undefined, { timeout: 30000 });
    const focused = (selector: string) => p.locator(selector).evaluate(el => el === document.activeElement);
    await p.evaluate(() => { window.L.evalText(`
      (define-key wb-canvas-map "TAB" 'wb-help)
      (define-key wb-canvas-map "S-TAB" 'wb-help)
      (define-key wb-canvas-map "RET" 'wb-help)
      (define-key wb-canvas-map "SPC" 'wb-help)
      (define-key wb-canvas-map "M-b" 'wb-toolbar-draw)
      (define-key wb-text-map "j" 'wb-help)
      (define-key wb-text-map "<down>" 'wb-help)
      (define-key wb-text-map "S-<left>" 'wb-help)
      (define-key wb-text-map "RET" 'wb-help)`); });
    const help = p.locator('#help'), draw = p.locator('#toggle-draw'), tools = p.locator('#dock-draw');
    await draw.focus(); await p.keyboard.press('Tab');
    const forward = await focused('#toggle-new');
    await draw.focus(); await p.keyboard.press('Shift+Tab');
    check('Canvas toolbar Tab and Shift-Tab traverse native focus despite competing Canvas bindings',
      forward && await focused('#open-palette') && await help.isHidden());
    if (await help.isVisible()) await p.keyboard.press('Escape');
    await draw.press('Enter');
    const entered = await tools.isVisible();
    await draw.press('Space');
    const spaced = await tools.isHidden();
    await draw.press('Alt+b');
    check('Toolbar Return and Space activate the native button, but an intentional control chord still works',
      entered && spaced && await tools.isVisible() && await help.isHidden());
    await draw.press('Space');

    const id = await p.evaluate(cwd => new Promise<string>(ready => {
      const C = window.__canvas;
      const n = C.addNode({ kind: 'acp', agent: 'stub', name: 'Native controls test', cwd, x: 200, y: 150, w: 600, h: 430, _spawn: false });
      const fields = document.createElement('div');
      fields.innerHTML = '<textarea id="native-area"></textarea><div id="native-edit" contenteditable></div><select id="native-select"><option>First</option><option>Second</option></select>';
      document.body.append(fields);
      C.jumpNode(n, 1, () => ready(n.id));
    }), TMP);
    const allow = `.node[data-id="${id}"] .ag-perm button[data-kind="allow_once"]`;
    const reject = `.node[data-id="${id}"] .ag-perm button[data-kind="reject_once"]`;
    await p.locator(allow).scrollIntoViewIfNeeded();
    await p.locator(allow).focus(); await p.keyboard.press('Tab');
    check('Tab from an inline ACP Allow focuses Reject without answering the request',
      await focused(reject) && decisions.length === 0 && await help.isHidden());
    if (await help.isVisible()) await p.keyboard.press('Escape');
    await p.locator(reject).scrollIntoViewIfNeeded();
    const exposed = await p.locator(reject).evaluate(e => {
      const { x, y, width, height } = e.getBoundingClientRect();
      return e === document.activeElement && e.contains(document.elementFromPoint(x + width / 2, y + height / 2));
    });
    await p.keyboard.press('Enter');
    check('Physical Return on the displayed ACP Reject sends only its native decision',
      exposed && await until(() => decisions.length > 0) && decisions.length === 1 &&
      JSON.stringify(decisions[0]) === JSON.stringify({ outcome: 'selected', optionId: 'no' }) && await help.isHidden(), { exposed, decisions });

    const area = p.locator('#native-area'), editable = p.locator('#native-edit'), select = p.locator('#native-select');
    await area.fill('ab'); await p.keyboard.press('End'); await p.keyboard.press('Shift+ArrowLeft');
    const selected = await area.evaluate(el => {
      const e = el as HTMLTextAreaElement;
      return e.value.slice(e.selectionStart, e.selectionEnd);
    });
    await p.keyboard.press('j'); await p.keyboard.press('Enter');
    check('Textarea keeps a selection arrow, a typed binding, and native newline',
      selected === 'b' && await area.inputValue() === 'aj\n' && await help.isHidden());
    if (await help.isVisible()) await p.keyboard.press('Escape');
    await editable.fill(''); await p.keyboard.press('j');
    check('Contenteditable keeps a printable key rebound in the text map', await editable.textContent() === 'j' && await help.isHidden());
    if (await help.isVisible()) await p.keyboard.press('Escape');
    await select.focus(); await p.keyboard.press('ArrowDown');
    check('A focused select owns its arrow selection despite a text-map binding', await select.inputValue() === 'Second' && await help.isHidden());
    if (await help.isVisible()) await p.keyboard.press('Escape');

    await p.evaluate(id => { (document.activeElement as HTMLElement)?.blur(); window.__canvas.activate(id); }, id);
    await p.keyboard.press('m');
    await p.locator(`.node[data-id="${id}"].arranging`).waitFor();
    const reserved = await p.evaluate(() => {
      const { L } = window, arrange = L.get('wb-arrange-map');
      // Chromium may not deliver some of these keys from the real keyboard (it owns reload/find).
      for (const key of ['C-f', '<super-f>', 'C-S-r', '<f5>', '<f1>']) L.call('define-key', [arrange, key, L.intern('wb-arrange-left')]);
      const accelerators: [string, KeyboardEventInit][] = [
        ['Ctrl-F', { key: 'f', code: 'KeyF', ctrlKey: true }], ['Cmd-F', { key: 'f', code: 'KeyF', metaKey: true }],
        ['Ctrl-C', { key: 'c', code: 'KeyC', ctrlKey: true }], ['Ctrl-X', { key: 'x', code: 'KeyX', ctrlKey: true }],
        ['Ctrl-V', { key: 'v', code: 'KeyV', ctrlKey: true }],
        ['Ctrl-Shift-R', { key: 'R', code: 'KeyR', ctrlKey: true, shiftKey: true }], ['F5', { key: 'F5', code: 'F5' }],
        ['F1', { key: 'F1', code: 'F1' }],
      ];
      return accelerators.filter(([, init]) => !document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', {
        ...init, bubbles: true, cancelable: true,
      }))).map(([label]) => label);
    });
    check('Arrange releases unbound clipboard keys and reserves Find, hard reload and browser F-keys despite bindings',
      !reserved.length, reserved);
    await p.keyboard.press('Escape');

    await p.evaluate(() => {
      window.__canvas.openView('graph');
      window.L.evalText(`(define-key wb-graph-search-map "j" 'wb-help)
        (define-key wb-graph-search-map "C-RET" 'wb-help)`);
    });
    const search = p.locator('#g-q');
    await search.fill(''); await p.keyboard.press('j');
    const typed = await search.inputValue();
    const native = await help.isHidden();
    if (!native) await p.keyboard.press('Escape');
    await search.press('Control+Enter');
    check('A field-specific map cannot steal typing but can intentionally bind Ctrl-Return',
      typed === 'j' && native && await help.isVisible());

    await p.keyboard.press('Escape');
    await p.evaluate(() => {
      window.__canvas.openView('canvas');
      window.L.evalText(`(define-key wb-canvas-map "j" 'wb-toolbar-draw)`);
      // Keep the dismissed dialog's field focusable, as during an exit transition, without
      // depending on the browser's timing between closing a modal and restoring focus.
      const dialog = document.createElement('dialog');
      dialog.style.cssText = 'display:block; opacity:0; pointer-events:none';
      dialog.innerHTML = '<input id="dismissed-native-field">';
      document.body.append(dialog);
    });
    const dismissed = p.locator('#dismissed-native-field');
    await dismissed.focus();
    const departed = await focused('#dismissed-native-field'), before = await tools.isVisible();
    await p.keyboard.press('j');
    check('An old focus target inside a closed dialog cannot steer or consume the next host key',
      departed && await tools.isVisible() !== before && await dismissed.inputValue() === '');
  } finally { await p.close(); }
});
