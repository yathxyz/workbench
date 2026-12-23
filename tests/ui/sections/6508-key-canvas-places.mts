import { ORIGIN, newDaemonPage } from '../daemon.mts';
import { check, section } from '../shared.mts';

await section('Canvas controls use the same commands as keys and Scheme', async () => {
  const p = await newDaemonPage({ isolated: true });
  try {
    await p.emulateMedia({ reducedMotion: 'reduce' });
    await p.route('**/api/board', r => r.request().method() === 'GET' ? r.continue() : r.fulfill({ status: 204 }));
    await p.route('https://web.test/**', r => r.fulfill({ contentType: 'text/html', body: '<title>Web fixture</title>' }));
    await p.goto(ORIGIN);
    await p.waitForFunction(() => window.__canvas?.BOOTED && window.__perf?.frame?.ready);
    const ids = await p.evaluate(() => {
      const C = window.__canvas;
      const outer = C.addNode({ kind: 'frame', mode: 'free', name: 'Command folder', x: 4000, y: 1200, w: 1000, h: 420, in: null });
      const inner = C.addNode({ kind: 'frame', mode: 'free', name: 'Nested command folder', x: 4100, y: 1310, w: 350, h: 220, in: outer.id });
      const image = C.addNode({ kind: 'image', name: 'Exact target image', src: '', iw: 320, ih: 160, x: 5500, y: 1200, w: 460, h: 280, in: null, tags: ['command-test'] });
      const web = C.addNode({ kind: 'web', name: 'Address target', url: '', x: 6200, y: 1200, w: 560, h: 400, in: null });
      C.jumpFolder(outer); C.activate(web.id);
      return { outer: outer.id, inner: inner.id, image: image.id, web: web.id };
    });
    const folder = p.locator(`.frame[data-id="${ids.outer}"]`);
    const modes = () => p.evaluate(({ outer, inner }) => [window.__canvas.S.nodes[outer].mode, window.__canvas.S.nodes[inner].mode], ids);
    await folder.locator('.fmodes [data-m=pack]').click();
    check('Clicking a folder mode targets that folder, not the unrelated selected card', (await modes()).join() === 'pack,free');
    await folder.locator('.fmodes [data-m=tile]').click({ modifiers: ['Shift'] });
    check('Shift-click applies the cascading command to that folder’s descendants', (await modes()).join() === 'tile,tile');
    await folder.locator('.fshape').click();
    check('The shape control changes the exact folder', await folder.evaluate(e => e.classList.contains('shape-box')));
    await p.evaluate(id => { const C = window.__canvas; C.jumpFolder(C.S.nodes[id]); }, ids.outer);
    await p.waitForFunction(() => !window.__canvas.LOD.busy());   // the jump lands on a later frame, also with reduced motion
    await p.evaluate(() => { const C = window.__canvas; C.S.cam.z *= 0.6; C.applyCam(); C.activate(null); });
    const zoom = () => p.evaluate(() => window.__canvas.S.cam.z), far = await zoom();
    await folder.locator('.fico').dblclick();
    await p.waitForFunction(far => window.__canvas.S.cam.z > far, far);
    check('Double-click on a folder’s icon selects it and fits it in the view', await p.evaluate(id => {
      const r = document.querySelector(`.frame[data-id="${id}"]`)!.getBoundingClientRect(), v = document.querySelector('#viewport')!.getBoundingClientRect();
      return window.__canvas.activeId === id && r.left >= v.left && r.right <= v.right && r.top >= v.top && r.bottom <= v.bottom;
    }, ids.outer));

    const tree = p.locator('#toggle-tree');
    if (!await p.locator('body').evaluate(e => e.classList.contains('tree-open'))) await tree.click();
    const row = p.locator(`#tp-list .tp-row[data-id="${ids.outer}"] .tp-tw`);
    await row.click();
    check('The tree disclosure hides descendants without changing the displayed folder', await p.locator(`#tp-list .tp-row[data-id="${ids.inner}"]`).count() === 0);
    await row.click();
    await p.locator(`#tp-list .tp-row[data-id="${ids.inner}"] .tp-nm`).click();
    check('Choosing a tree row navigates to that nested folder', await p.locator(`.frame.active[data-id="${ids.inner}"]`).count() === 1);
    const before = await p.evaluate(() => Object.keys(window.__canvas.S.nodes));
    await p.locator('#tp-new').click();
    const created = await p.evaluate(before => Object.keys(window.__canvas.S.nodes).find(id => !before.includes(id)), before);
    check('The tree adds a folder through the same command as the toolbar', !!created);
    const rename = p.locator(`.frame[data-id="${created}"] .fname`);
    await p.locator(`.frame[data-id="${created}"] .fname[contenteditable=true]`).waitFor();
    await rename.fill('Inline command folder'); await rename.press('Enter');
    const savedName = () => p.evaluate(id => id && window.__canvas.S.nodes[id]?.name, created);
    check('Return accepts the inline folder name', await rename.getAttribute('contenteditable') === 'false' && await savedName() === 'Inline command folder');
    await rename.dblclick();
    await rename.fill('Not submitted'); await rename.press('Escape');
    check('Escape cancels the inline edit without changing the saved folder name', await rename.textContent() === 'Inline command folder' &&
      await savedName() === 'Inline command folder');
    await p.locator('#tp-close').click();

    const shape = await p.evaluate(() => window.__canvas.addShape({ type: 'rect', x: 7000, y: 1200, w: 240, h: 160 }).id);
    const label = p.getByRole('textbox', { name: 'Shape label' });
    for (const [key, draft] of [['Escape', 'First draft'], ['Control+Enter', 'Second draft'], ['Meta+Enter', 'Third draft']]) {
      await p.evaluate(id => window.L.call('wb-shape-edit-text', [id]), shape);
      await label.fill(draft);
      if (key === 'Escape') {
        await label.press('End'); await label.press('Enter'); await p.keyboard.type('more');
        check('Plain Return stays in the shape editor as text', await label.inputValue() === `${draft}\nmore`);
      }
      await label.press(key);
      const saved = await p.evaluate(id => window.__canvas.S.shapes.find((s: Shape) => s.id === id)?.text, shape);
      check(`${key} closes the shape label and saves its text`, await label.count() === 0 && saved === (key === 'Escape' ? `${draft}\nmore` : draft));
    }

    const draw = p.locator('#dock-draw');
    if (!await draw.isVisible()) await p.locator('#toggle-draw').click();
    const tool = (id: string) => draw.locator(`[data-tool="${id}"]`);
    await tool('rect').click();
    check('A toolbar tool changes the active canvas tool', await tool('rect').evaluate(e => e.classList.contains('on')));
    await p.evaluate(() => {
      const L = window.L;
      L.CMD('wb-tool-rect', '', '', 'Use an ellipse instead', () => L.call('wb-tool-ellipse', []));
      (document.activeElement as HTMLElement | null)?.blur();
    });
    await p.keyboard.press('r');
    check('A canvas key uses the Scheme definition of its command', await tool('ellipse').evaluate(e => e.classList.contains('on')));
    await tool('select').click(); await tool('rect').click();
    check('The matching toolbar control uses the same Scheme definition', await tool('ellipse').evaluate(e => e.classList.contains('on')));
    await tool('select').click();
    const red = draw.locator('.sw[data-color=red]');
    await red.click();
    check('Selecting an ink colour enables the pen when the select tool was active', await red.evaluate(e => e.classList.contains('on')) &&
      await tool('pen').evaluate(e => e.classList.contains('on')));
    await tool('select').click();

    await p.evaluate(({ image, web }) => { const C = window.__canvas; C.jumpNode(C.S.nodes[image]); C.activate(web); }, ids);
    const image = p.locator(`.node[data-id="${ids.image}"]`);
    // Native keyboard activation of a card control doesn't activate its card via pointerdown.
    const natural = image.locator('button[data-command=wb-image-natural-size]');
    await natural.focus(); await natural.press('Enter');
    check('A card button operates on its own card even without selecting it first', await p.evaluate(({ image, web }) => {
      const S = window.__canvas.S; return S.nodes[image].w === 320 && S.nodes[web].w === 560;
    }, ids));
    await image.locator('.tags').getByText('#command-test').click();
    check('A tag label filters the board', await p.locator('#tag-chip').innerText().then(s => s.includes('#command-test')));
    await p.locator('#tag-chip button').click();
    check('The filter chip clears that tag', await p.locator('#tag-chip').count() === 0);

    await p.evaluate(id => window.__canvas.jumpNode(window.__canvas.S.nodes[id]), ids.web);
    const web = p.locator(`.node[data-id="${ids.web}"]`), address = web.locator('.web-bar input');
    await address.fill('https://web.test/entered'); await address.press('Enter');
    check('Native Enter loads a safe address in its Web card', await web.locator('.web-frame').getAttribute('src') === 'https://web.test/entered');
    await address.fill('javascript:alert(1)'); await web.locator('.web-bar').getByRole('button', { name: 'Go' }).click();
    check('The Go button uses the same Web command and still refuses non-web URLs', await web.locator('.web-frame').getAttribute('src') === null);

    await p.evaluate(() => window.__canvas.ovwOpen());
    await p.locator(`.ov-box[data-id="${ids.image}"]`).click();
    check('An Overview box goes to its card', await p.evaluate(id => window.__canvas.activeId === id, ids.image) && await p.locator('#overview').count() === 0);

    await p.evaluate(({ image, web }) => { const C = window.__canvas; C.focusOpen(C.S.nodes[image]); C.focusOpen(C.S.nodes[web]); }, ids);
    const tabs = p.locator('#focus-tabs'), imageTab = tabs.getByRole('tab', { name: /Exact target image/ });
    await imageTab.click({ position: { x: 12, y: 10 } });
    check('A focus-tab selection shows that card', await p.evaluate(id => window.__canvas.FOCUS.cur === id, ids.image));
    await tabs.getByRole('button', { name: /canvas/ }).click();
    check('The Canvas tab hides the focus view without closing either tab', await tabs.getByRole('tab').count() === 2);
    await imageTab.locator('.x').click();
    check('Closing a background focus tab removes only the tab clicked', await tabs.getByRole('tab').count() === 1 && await imageTab.count() === 0);
  } finally { await p.close(); }
});
