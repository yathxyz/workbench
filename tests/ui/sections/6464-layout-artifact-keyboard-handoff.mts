import assert from 'node:assert/strict';
import { check, section } from '../shared.mts';
import { dpage, settled } from '../daemon.mts';

await section('Artifact keyboard handoff belongs to the focused layout group', async () => {
  const p = await dpage(true, { isolated: true });
  p.setDefaultTimeout(5000);
  const root = p.locator('#v-editor-layout');
  const groups = root.getByRole('region', { name: 'Editor group' });
  const left = groups.nth(0), right = groups.nth(1);
  const leftFrame = left.locator('iframe'), rightFrame = right.locator('iframe');
  const textbox = (frame: typeof leftFrame) => frame.contentFrame().getByRole('textbox', { name: 'Handoff field' });
  const leader = p.locator('#which-key'), review = p.locator('#navigation-review');
  const rightActive = () => right.getAttribute('data-active');
  let id: string | undefined;
  try {
    await p.bringToFront();
    id = await p.evaluate(() => {
      const c = window.__canvas;
      Object.assign(c.S.cam, { x: 0, y: 0, z: 1 }); c.applyCam();
      return c.addNode({ kind: 'artifact', name: 'Keyboard handoff', html: '<input aria-label="Handoff field">',
        capabilities: { open: {} }, x: 60, y: 100, w: 340, h: 270 }).id;
    });
    const card = p.locator(`.node[data-id="${id}"] iframe`);
    await textbox(card).waitFor();
    const allow = (await (await card.elementHandle())!.contentFrame())!.evaluate(async () =>
      (await wb.use('permissions')).request('open'));
    await p.click('#grant-review'); await p.click('#grant-allow'); await allow;
    await p.evaluate(id => window.__canvas.openView('editor-layout', { kind: 'artifact', id }), id);
    await textbox(leftFrame).waitFor();
    await root.getByRole('button', { name: 'Split right', exact: true }).click();
    await textbox(rightFrame).waitFor();
    const frame = (await (await rightFrame.elementHandle())!.contentFrame())!;

    await textbox(rightFrame).focus();
    assert.ok(await rightFrame.evaluate(el => !document.hidden && document.hasFocus() && document.activeElement === el));
    // Chromium's test tabs emulate foreground focus. Reproduce a visible host losing OS focus
    // without changing its active element or suppressing visibility-dependent navigation.
    const hostFocus = await p.evaluateHandle(() => {
      Object.defineProperty(document, 'hasFocus', { configurable: true, value: () => false });
      return () => Reflect.deleteProperty(document, 'hasFocus');
    });
    try {
      const receipt = await frame.evaluate(async () => {
        const open = await wb.use('open');
        window.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', code: 'Space', ctrlKey: true }));
        // Both operations use the same presentation port. The reply orders the key before our assertions.
        return open('editor-layout', { kind: 'scratch', id: 'Ordinary background request' }).catch((e: { code: string }) => e.code);
      });
      check('A visible but unfocused host refuses the keyboard handoff without blurring the iframe',
        await leader.isHidden() && await rightFrame.evaluate(el => document.activeElement === el && !document.hasFocus()));
      check('Losing host focus does not add a focus restriction to granted, reviewed navigation', receipt === null && await review.isEnabled());
    } finally { await hostFocus.evaluate(restore => restore()); await hostFocus.dispose(); }
    if (!await leader.isHidden()) await p.keyboard.press('Escape');
    await left.getByRole('tab', { name: 'Keyboard handoff' }).click();
    assert.equal(await rightActive(), 'false', 'The previously selected group must be the left one');
    const permissions = await frame.evaluateHandle(() => wb.use('permissions'));

    // Freeze timer delivery across the two iframe focuses and the real leader key: a later layout
    // focus sample cannot repair the group before the host gives away the iframe's focus.
    const now = new Date();
    await p.clock.install({ time: now });
    await p.clock.pauseAt(new Date(+now + 1000));
    await textbox(leftFrame).focus();
    assert.ok(await leftFrame.evaluate(el => document.activeElement === el));
    await textbox(rightFrame).focus();
    const observed = await rightFrame.evaluateHandle(el => {
      const frame = el as HTMLIFrameElement, group = frame.closest('.layout-group')!;
      const handoff = { groupWasActive: false };
      frame.blur = () => { handoff.groupWasActive = group.getAttribute('data-active') === 'true'; HTMLElement.prototype.blur.call(frame); };
      return handoff;
    });
    assert.ok(await rightFrame.evaluate(el => document.hasFocus() && document.activeElement === el));
    assert.equal(await rightActive(), 'false', 'The right frame must not have been sampled yet');
    await p.keyboard.press('Control+Space');
    // An ordinary round trip on the same port completes after the host processes the real key.
    assert.equal(await permissions.evaluate(api => api.state('open')), 'granted');
    await permissions.dispose();
    check('Keyboard handoff from the right artifact activates its group as the iframe blurs',
      !await leader.isHidden() && await observed.evaluate(probe => probe.groupWasActive) &&
      await rightFrame.evaluate(el => document.activeElement !== el) && await rightActive() === 'true');
    await observed.dispose();
    await p.keyboard.press('Escape');
    await root.getByRole('button', { name: 'Close group', exact: true }).focus();
    await p.keyboard.press('Enter');
    check('The next host layout command closes the originating group, not the previously active group',
      await groups.count() === 1 && frame.isDetached());
  } finally {
    try {
      await p.clock.resume();
      if (id) await p.evaluate(id => window.__canvas.removeNode(id), id);
      await settled(p);
    } finally { await p.close(); }
  }
});
