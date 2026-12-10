import assert from 'node:assert/strict';
import type { Frame } from 'playwright-core';
import { artifactContent, artifactFrame, check, section } from '../shared.mts';
import { dpage, settled } from '../daemon.mts';

await section('Editor layout artifact tabs use the opaque artifact bridge', async () => {
  const p = await dpage(true, { isolated: true });
  p.setDefaultTimeout(6000);
  const ids: string[] = [];
  try {
    await p.bringToFront();
    const [source, target] = await p.evaluate(async (): Promise<string[]> => {
      const c = window.__canvas;
      await c.openView('canvas');
      Object.assign(c.S.cam, { x: 0, y: 0, z: 1 }); c.applyCam();
      return [
        c.addNode({ kind: 'artifact', name: 'Tab source', html: '<input id="probe" aria-label="Artifact probe">',
          capabilities: { open: {}, downloads: {} }, x: 60, y: 100, w: 340, h: 270 }).id,
        c.addNode({ kind: 'artifact', name: 'Tab destination', html: '<p id="destination">A reviewed destination</p>',
          capabilities: {}, x: 450, y: 100, w: 340, h: 270 }).id,
      ];
    });
    ids.push(source, target);
    const card = `.node[data-id="${source}"]`, layout = '#v-editor-layout', root = p.locator(layout);
    const sourcePane = `${layout} .layout-artifact[data-artifact="${source}"]`;
    const targetPane = `${layout} .layout-artifact[data-artifact="${target}"]`;
    const sourceFrame = `${sourcePane} iframe`, probe = artifactContent(p.locator(sourceFrame)).locator('#probe');
    const pickSource = async () => {
      await root.getByRole('button', { name: 'Open artifact…', exact: true }).click();
      await p.locator('#pal-list .pi').filter({ hasText: 'Tab source' }).click();
      await probe.waitFor();
      return artifactFrame(p.locator(sourceFrame));
    };
    const sourceTab = root.getByRole('tab', { name: 'Tab source', exact: true });
    const targetTab = root.getByRole('tab', { name: 'Tab destination', exact: true });
    const review = p.locator('#navigation-review'), leader = p.locator('#which-key');
    const scratch = { kind: 'scratch', id: 'Unreviewed scratch' };
    const submit = (frame: Frame, destination = { kind: 'artifact', id: target }) => frame.evaluate(async destination =>
      (await wb.use('open'))('editor-layout', destination).catch((e: { code: string }) => e.code), destination);
    // The following permission round trip uses the same port, so the leader packet has been handled when it returns.
    const tryLeader = (frame: Frame) => frame.evaluate(async () => {
      const permissions = await wb.use('permissions');
      window.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', code: 'Space', ctrlKey: true }));
      return permissions.state('open');
    });

    await artifactContent(p.locator(`${card} iframe`)).locator('#probe').waitFor();
    const cardFrame = await artifactFrame(p.locator(`${card} iframe`));
    const consent = cardFrame.evaluate(async () => (await wb.use('permissions')).request(['open', 'downloads']));
    for (let i = 0; i < 2; i++) {
      await p.click('#grant-review');
      if (!i) {
        const scope = await p.locator('#grant .pal-hint').innerText();
        check('Before granting, the owner sees all three presentations that share permission',
          /card/i.test(scope) && /full-size view/i.test(scope) && /editor tabs/i.test(scope), scope);
      }
      await p.click('#grant-allow');
    }
    await consent;
    await p.evaluate(() => window.__canvas.openView('editor-layout'));
    const frame = await pickSource();
    const isolated = await frame.evaluate(() => {
      try { void window.parent.document; return false; } catch (e) { return e instanceof DOMException && e.name === 'SecurityError'; }
    });
    check('The host picker opens a distinct, parent-isolated tab, not a full-size view', isolated && frame !== cardFrame &&
      await p.locator(`.artifact-view[data-artifact="${source}"] iframe`).count() === 0);
    const shared = await tryLeader(frame);
    check('The tab shares its card grant but cannot take the leader before receiving focus', shared === 'granted' && await leader.isHidden());
    await probe.fill('state in this tab only'); await probe.focus();
    await p.waitForFunction(selector => document.activeElement === document.querySelector(selector), sourceFrame);
    await p.keyboard.press('Control+Space');
    await leader.waitFor();
    check('The focused sandbox gives keyboard control back to the host leader', await p.locator(sourceFrame).evaluate(iframe => document.activeElement !== iframe));
    await p.keyboard.press('Escape');
    await sourceTab.focus();

    const receipt = await submit(frame);
    check('A visible unfocused artifact can submit a mediated layout request without starting the target tab',
      receipt === null && await review.isEnabled() && await p.locator(`${targetPane} iframe`).count() === 0);
    await review.click();
    check('The host review identifies the artifact tab destination', (await p.locator('#navigation-target').innerText()).includes(target));
    await p.click('#navigation-open');
    await artifactContent(p.locator(`${targetPane} iframe`)).locator('#destination').waitFor();

    const denied = await submit(frame, scratch);
    const deniedDownload = await frame.evaluate(async () => (await wb.use('downloads')).save({ filename: 'hidden.txt', data: 'hidden' })
      .catch((e: { code: string }) => e.code));
    await tryLeader(frame);
    const parked = await p.locator(sourcePane).evaluate(e => {
      const panel = e.closest<HTMLElement>('[role=tabpanel]')!;
      return panel.hidden && panel.inert;
    });
    check('An inactive tab stays mounted and inert but cannot navigate, download, or invoke the leader',
      parked && denied === 'not_granted' && deniedDownload === 'not_granted' && await review.isDisabled() && await leader.isHidden());
    await sourceTab.click();
    check('Reselecting the artifact preserves its live document', await probe.inputValue() === 'state in this tab only');
    const scratchReceipt = await submit(frame, scratch);
    check('A granted scratch request returns the same mediated receipt without creating a tab',
      scratchReceipt === null && await review.isEnabled() && await root.getByRole('tab', { name: scratch.id, exact: true }).count() === 0);
    await targetTab.click();
    check('Hiding the source dismisses its pending review', await review.isDisabled());

    await p.evaluate(() => window.__canvas.openView('canvas'));
    await p.locator(`${card} button[title="Permissions: what this page may use"]`).click();
    await p.getByRole('dialog', { name: 'Artifact permissions', exact: true }).getByRole('button', { name: 'Revoke open', exact: true }).click();
    await p.evaluate(() => window.__canvas.openView('editor-layout'));
    await sourceTab.click();
    const revoked = await tryLeader(frame);
    check('Withdrawal through the card removes navigation authority from its existing tab',
      revoked === 'denied' && await submit(frame) === 'not_granted' && await review.isDisabled());
    await Promise.all([
      p.waitForEvent('framedetached', f => f === frame),
      root.getByRole('button', { name: 'Close tab', exact: true }).click(),
    ]);
    check('Closing the tab destroys its iframe without disturbing the card', await p.locator(sourceFrame).count() === 0 && !cardFrame.isDetached());

    await pickSource(); await targetTab.click();
    assert.ok(await settled(p), 'The artifact cards are saved before reloading');
    await p.reload(); await p.waitForFunction(() => window.__canvas?.BOOTED);
    await p.evaluate(() => window.__canvas.openView('editor-layout'));
    await targetTab.waitFor();
    check('Restoring an inactive artifact tab does not mount it until selected', await sourceTab.count() === 1 && await p.locator(sourceFrame).count() === 0);
    await sourceTab.click(); await probe.waitFor();
    await p.evaluate(async id => {
      const tool = window.__canvas.AGENT_TOOLS.find((t: AgentTool) => t.name === 'publish_artifact');
      await tool.run({ id, html: '<p id="new-revision">A different revision</p>', capabilities: { open: {} } });
    }, source);
    await artifactContent(p.locator(sourceFrame)).locator('#new-revision').waitFor();
    const newFrame = await artifactFrame(p.locator(sourceFrame));
    check('Publishing remounts the tab without inheriting the old revision decision', await tryLeader(newFrame) === 'prompt');
    await Promise.all([
      p.waitForEvent('framedetached', f => f === newFrame),
      p.evaluate(id => window.__canvas.removeNode(id), source),
    ]);
    check('Removing an artifact tears down its formerly active sandbox', await p.locator(sourceFrame).count() === 0);
  } finally {
    try {
      await p.evaluate(ids => ids.forEach(id => { if (window.__canvas.S.nodes[id]) window.__canvas.removeNode(id); }), ids);
      await settled(p);
    } finally { await p.close(); }
  }
});
