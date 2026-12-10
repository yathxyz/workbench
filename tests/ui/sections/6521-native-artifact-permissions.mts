import { artifactContent, artifactFrame, check, section } from '../shared.mts';
import { dpage, settled } from '../daemon.mts';

await section('Artifact permissions require native host consent', async () => {
  const p = await dpage(true, { isolated: true });
  p.setDefaultTimeout(5000);
  let id: string | undefined;
  const html = '<p id="permission-fixture">Local fixture</p>';
  try {
    id = await p.evaluate(async (html): Promise<string> => {
      const c = window.__canvas;
      await c.openView('canvas');
      Object.assign(c.S.cam, { x: 0, y: 0, z: 1 }); c.applyCam();
      return c.addNode({ kind: 'artifact', name: 'Permission controls', html,
        capabilities: { db: {}, room: {}, open: {} }, x: 60, y: 100, w: 360, h: 260 }).id;
    }, html);
    const card = `.node[data-id="${id}"]`;
    await artifactContent(p.locator(`${card} iframe`)).locator('#permission-fixture').waitFor();
    const frame = await artifactFrame(p.locator(`${card} iframe`));
    const state = (cap: string) => frame.evaluate(async name => (await wb.use('permissions')).state(name), cap);
    const focused = (selector: string) => p.locator(selector).evaluate(node => node === document.activeElement);
    const review = p.locator('#grant-review'), approval = p.locator('#grant');
    const palette = p.locator('#palette');
    const manage = p.locator(`${card} button[title="Permissions: what this page may use"]`);
    const management = p.getByRole('dialog', { name: 'Artifact permissions', exact: true });
    const close = management.getByRole('button', { name: 'Close', exact: true });
    const request = (cap: string) => frame.evaluate(async name => (await wb.use('permissions')).request(name), cap);

    const hostOnly = await frame.evaluate(async () => (await wb.use('permissions')).manage().catch((e: { code: string }) => e.code));
    check('An artifact cannot open permission management', hostOnly === 'host_only' && await p.locator('dialog:modal').count() === 0 && await palette.isHidden());
    await manage.focus();
    const room = request('room');
    await p.locator('#grant-review:enabled').waitFor();
    check('A request only enables its review control, without opening UI or moving focus', await approval.isHidden() &&
      await palette.isHidden() && await manage.evaluate(node => node === document.activeElement));
    await review.click();
    check('The approval is a native modal that starts on Deny', await p.locator('#grant:modal').count() === 1 &&
      await focused('#grant-deny') && await palette.isHidden());
    await p.keyboard.press('Escape');
    check('Escape denies the pending request', (await room).room === 'denied' && await approval.isHidden() && await state('room') === 'denied');
    const open = request('open');
    await review.click();
    await approval.evaluate(node => (node as HTMLDialogElement).close());
    check('Closing the native approval also denies its pending request', (await open).open === 'denied' && await state('open') === 'denied');

    await manage.press('Enter');
    const isModal = await p.locator('#artifact-permissions:modal').count() === 1;
    const isOutsidePalette = await palette.isHidden();
    check('The card opens native permission management, not a command palette', isModal && isOutsidePalette,
      { isModal, isOutsidePalette });
    if (!isModal || !isOutsidePalette) { await p.keyboard.press('Escape'); return; }
    const closeFocused = await close.evaluate(node => node === document.activeElement);
    check('Permission management starts on the neutral Close button', closeFocused);
    // Never activate an unknown default control, even on a broken implementation.
    if (closeFocused) await p.keyboard.press('Enter');
    else await close.click();
    check('Closing management leaves an undecided capability undecided and restores focus', await management.isHidden() &&
      await state('db') === 'prompt' && await manage.evaluate(node => node === document.activeElement));
    await manage.press('Enter');
    await p.keyboard.press('Escape');
    check('Escape dismisses management without changing any decisions', await management.isHidden() &&
      await state('db') === 'prompt' && await state('room') === 'denied' && await state('open') === 'denied');

    await p.locator('#open-palette').click();
    await p.locator('#pal-in').fill('>permission');
    check('The named-command palette has no artifact permission or decision command', await p.locator('#pal-list [role="option"]')
      .filter({ hasText: /artifact.*permission|permission.*artifact|allow db|revoke db/i }).count() === 0);
    await p.keyboard.press('Escape');

    await manage.press('Enter');
    await p.keyboard.press('Tab');
    const allow = management.getByRole('button', { name: 'Allow db', exact: true });
    const allowFocused = await allow.evaluate(node => node === document.activeElement);
    check('The displayed per-capability Allow is keyboard-reachable', allowFocused);
    if (allowFocused) await p.keyboard.press('Enter');
    else await allow.click();
    check('Explicit Allow authorizes only the selected capability', await management.isHidden() &&
      await state('db') === 'granted' && await state('room') === 'denied' && await state('open') === 'denied');
    const readDb = () => frame.evaluate(async () => {
      try { return (await (await wb.use('db')).doc('fixtures/note').get()).exists; }
      catch (e) { return e.code; }
    });
    check('Management Allow authorizes a real capability call', await readDb() === false);
    await manage.click();
    await management.getByRole('button', { name: 'Revoke db', exact: true }).click();
    check('Revoke withdraws that authority from real calls', await management.isHidden() &&
      await state('db') === 'denied' && await readDb() === 'not_granted');

    await manage.click();
    const head = await p.evaluate(id => window.__canvas.S.nodes[id].head, id);
    await p.evaluate(async ({ id, html }) => {
      const publish = window.__canvas.AGENT_TOOLS.find((t: AgentTool) => t.name === 'publish_artifact')!;
      await publish.run({ id, html });
    }, { id, html });
    await allow.click();
    await artifactContent(p.locator(`${card} iframe`)).locator('#permission-fixture').waitFor();
    const republished = await artifactFrame(p.locator(`${card} iframe`));
    check('An Allow shown before an identical publish cannot grant in the new generation',
      !!head && head === await p.evaluate(id => window.__canvas.S.nodes[id].head, id) &&
      await republished.evaluate(async () => (await wb.use('permissions')).state('db')) === 'denied');
  } finally {
    try { if (id) await p.evaluate(id => window.__canvas.removeNode(id), id); await settled(p); }
    finally { await p.close(); }
  }
});
