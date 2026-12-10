import { newDaemonPage, ORIGIN } from '../daemon.mts';
import { check, section } from '../shared.mts';

await section('The palette uses its live map and command identities', async () => {
  const p = await newDaemonPage({ isolated: true });
  p.setDefaultTimeout(5000);
  try {
    const headers = { etag: '"palette-live"', 'x-workbench-board-scope': 'palette-live-fixture' };
    await p.route('**/api/board', r => r.fulfill(r.request().method() === 'GET'
      ? { json: { v: 5, nodes: {}, edges: [], strokes: [], shapes: [], views: {}, cam: { x: 0, y: 0, z: 1 } }, headers }
      : { status: 204, headers }));
    await p.goto(ORIGIN + '/');
    await p.waitForFunction(() => window.__canvas?.BOOTED && !!window.L?.get('wb-palette-map'));
    await p.locator('#open-palette').click();
    const input = p.locator('#pal-in'), selected = p.locator('#pal-list .pi.sel');
    const undoRemoval = 'wb-selection-undo-remove';
    await input.fill('Undo the last removal');
    const hiddenFromMixedSearch = await p.locator(`#pal-list [data-command="${undoRemoval}"]`).count() === 0;
    await input.fill('>' + undoRemoval);
    check('An explicit command search finds an unavailable command by its Scheme name',
      hiddenFromMixedSearch && await selected.getAttribute('data-command') === undoRemoval);
    await p.evaluate(() => window.L.CMD('palette-fixture-command', '', '', 'Find me by my Scheme symbol', () => false));
    await input.fill('>palette-fixture-command');
    check('Explicit search also finds Scheme commands outside the Workbench namespace',
      await selected.getAttribute('data-command') === 'palette-fixture-command');
    await input.fill('');
    await p.keyboard.type('>Theme:');
    const first = await selected.getAttribute('data-command');
    await p.keyboard.press('ArrowDown');
    const second = await selected.getAttribute('data-command');
    check('Typed text searches normally, and the default Down binding advances', await input.inputValue() === '>Theme:' &&
      first?.startsWith('wb-theme-') && second?.startsWith('wb-theme-') && first !== second);
    for (const previous of ['ArrowUp', 'Control+p', 'Control+k']) {
      await p.keyboard.press(previous);
      const wentBack = await selected.getAttribute('data-command') === first;
      await p.keyboard.press('Control+j');
      check(`Palette ${previous} goes back, and Ctrl-J advances without leaving the palette`, wentBack && await selected.getAttribute('data-command') === second);
    }

    await p.evaluate(() => {
      const L = window.L, map = L.get('wb-palette-map');
      L.call('define-key', [map, '<down>', L.intern('wb-palette-previous')]);
      L.call('define-key', [map, 'C-g', L.intern('wb-palette-next')]);
    });
    await p.keyboard.press('ArrowDown');
    const remapped = await selected.getAttribute('data-command');
    await p.keyboard.press('Control+g');
    await p.locator('#pal-keys').getByText(/Ctrl-G/).waitFor();
    check('Rebinding the open palette changes selection and its visible shortcut hint', remapped === first && await selected.getAttribute('data-command') === second);

    const native = await input.evaluate(elt => elt.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true })));
    check('A composing Enter is not captured or accepted', native && await input.isVisible() && await selected.getAttribute('data-command') === second);
    await p.keyboard.press('Enter');
    await input.waitFor({ state: 'hidden' });
    await p.waitForFunction(name => window.__canvas.S.recentCmds?.[0] === name, second);
    await p.evaluate(name => {
      window.L.CMD(name!, '', '', 'Theme renamed in Edwin', () => false);
    }, second);
    await p.locator('#open-palette').click();
    const recent = p.locator(`#pal-list .pi[data-command="${second}"]`);
    check('Recent results resolve the current command label by identity', (await recent.textContent())?.includes('Theme renamed in Edwin'));

    await input.fill('>save Palette lookout');
    await p.locator('#pal-list .pi[data-command="wb-view-save"]').click();
    await p.locator('#open-palette').click();
    await input.fill('Palette lookout');
    const saved = p.locator('#pal-list .pi', { hasText: 'Palette lookout' }).filter({ hasText: 'saved view' });
    check('Saving takes a name as command data and searching finds the new view as data', await saved.isVisible() && await saved.getAttribute('data-command') === null);
    await p.keyboard.press('Escape');
    await input.waitFor({ state: 'hidden' });
  } finally { await p.close(); }
});
