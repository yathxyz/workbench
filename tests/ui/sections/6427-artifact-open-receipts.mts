import { artifactContent, artifactFrame, check, section } from '../shared.mts';
import { dpage, settled } from '../daemon.mts';

await section('Artifact navigation receipts and pending lifetime', async () => {
  const P = await dpage(true, { isolated: true });
  const ids: string[] = [];
  try {
    const frameFor = async (id: string) => {
      const selector = `.node[data-id="${id}"] iframe`;
      await artifactContent(P.locator(selector)).locator('p').waitFor();
      return artifactFrame(P.locator(selector));
    };
    const review = P.locator('#navigation-review'), dialog = P.locator('#navigation-dialog');
    const submit = async (frame: Awaited<ReturnType<typeof frameFor>>, view = 'editor') => frame.evaluate(async view =>
      (await wb.use('open'))(view, { kind: 'file', path: 'customer-report.txt' }).catch((e: { code: string }) => e.code), view);
    await P.evaluate(() => window.__canvas.openView('canvas'));
    for (const [i, name] of ['First report', 'Second report'].entries()) {
      const id = await P.evaluate(({ i, name }) => {
        const c = window.__canvas;
        Object.assign(c.S.cam, { x: 0, y: 0, z: 1 }); c.applyCam();
        return c.addNode({ kind: 'artifact', name, html: '<p>Report</p>', capabilities: { open: {} },
          x: 60 + i * 380, y: 100, w: 320, h: 260 }).id;
      }, { i, name });
      ids.push(id);
      const permission = (await frameFor(id)).evaluate(async () => (await wb.use('permissions')).request('open'));
      await P.click('#grant-review'); await P.click('#grant-allow'); await permission;
    }
    await P.clock.install();
    const [first, second] = ids;
    const other = await frameFor(second);
    const source = await frameFor(first);
    const admitted = await submit(source), duplicate = await submit(source);
    const occupied = await submit(other, 'ranger');
    check('Pending, duplicate and occupied submissions all return the same receipt',
      admitted === null && duplicate === null && occupied === null, [admitted, duplicate, occupied]);
    if (!await review.isEnabled()) return;
    await review.click();
    check('An occupied submission does not replace the original pending review', (await P.locator('#navigation-target').innerText()).includes('Editor'));
    await P.keyboard.press('Escape');
    const cooling = await submit(source);
    check('Dismissing a review cannot instantly rearm it for the same artifact', cooling === null && await review.isDisabled(), cooling);
    if (await review.isEnabled()) { await review.click(); await P.keyboard.press('Escape'); }
    const unrelated = await submit(other, 'ranger');
    check('Cooldown leaves another artifact able to submit a review', unrelated === null && await review.isEnabled());
    await review.click(); await P.keyboard.press('Escape');
    await P.clock.fastForward(5000);
    await submit(source);
    check('The same artifact can submit again after its short cooldown', await review.isEnabled());
    await review.click();
    await P.clock.fastForward(120000);
    const expired = await review.isDisabled() && await dialog.isHidden();
    check('An unacted review expires and closes both the dialog and toolbar slot', expired);
    if (!expired) await P.keyboard.press('Escape');
    await P.clock.fastForward(5000);
    await submit(source);
    check('The request is pending before revocation', await review.isEnabled());
    await P.locator(`.node[data-id="${first}"] button[title="Permissions: what this page may use"]`).click();
    await P.getByRole('dialog', { name: 'Artifact permissions', exact: true }).getByRole('button', { name: 'Revoke open', exact: true }).click();
    const revoked = await review.isDisabled();
    check('Withdrawing the grant clears the pending review without needing another navigation request', revoked);
    if (!revoked) await P.evaluate(async () => { await window.__canvas.openView('graph'); await window.__canvas.openView('canvas'); });
    await submit(other);
    await P.click('#navigation-review');
    await dialog.waitFor({ timeout: 3000 });
    const url = '**/api/artifact/' + second;
    const { promise: paused, resolve: pause } = Promise.withResolvers<void>();
    const { promise: resume, resolve: release } = Promise.withResolvers<void>();
    await P.route(url, async route => {
      if (route.request().method() === 'PUT') { pause(); await resume; }
      await route.continue();
    });
    const publishing = P.evaluate(async id => {
      const tool = window.__canvas.AGENT_TOOLS.find((t: AgentTool) => t.name === 'publish_artifact');
      await tool.run({ id, html: '<p>New report</p>', capabilities: { open: {} } });
    }, second);
    try {
      await Promise.race([paused, publishing]);
      check('Replacing content clears the pending review before the publishing response', await review.isDisabled() && await dialog.isHidden());
    } finally { release(); await publishing; await P.unroute(url); }
  } finally {
    try { await P.evaluate(ids => ids.forEach(id => window.__canvas.removeNode(id)), ids); await settled(P); }
    finally { await P.close(); }
  }
});
