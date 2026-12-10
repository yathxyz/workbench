import { artifactContent, artifactFrame, check, section } from '../shared.mts';
import { dpage, settled } from '../daemon.mts';

await section('Artifact destination launch requires host review', async () => {
  const P = await dpage();
  const ids: string[] = [];
  try {
    const [source, target] = await P.evaluate(async targetName => {
      const c = window.__canvas;
      await c.openView('canvas');
      Object.assign(c.S.cam, { x: 0, y: 0, z: 1 }); c.applyCam();
      const add = (name: string, label: string, x: number, capabilities: Record<string, object>) =>
        c.addNode({ kind: 'artifact', name, html: `<p>${label}</p>`, capabilities, x, y: 100, w: 320, h: 260 }).id as string;
      return [add('Source', 'Source', 60, { open: {} }), add(targetName, 'Destination', 440, {})];
    }, 'דו״ח\u202e 2026');
    ids.push(source, target);
    const ownSelector = `.node[data-id="${source}"] iframe`, targetSelector = `.artifact-view[data-artifact="${target}"] iframe`;
    const review = P.locator('#navigation-review');
    await artifactContent(P.locator(ownSelector)).locator('p').waitFor();
    const card = await artifactFrame(P.locator(ownSelector));
    const permission = card.evaluate(async () => (await wb.use('permissions')).request('open'));
    await P.click('#grant-review'); await P.click('#grant-allow'); await permission;
    const receipt = await card.evaluate(async id =>
      (await wb.use('open'))('artifact', { kind: 'artifact', id }).catch((e: { code: string }) => e.code), target);
    const started = await P.locator(targetSelector).count();
    const reviewable = await review.isEnabled();
    check('Cross-artifact open only submits a request; it does not start the destination iframe', receipt === null && !started && reviewable, { receipt, started });
    if (!reviewable) return;
    await review.click();
    const destination = P.locator('#navigation-target');
    const fields = await destination.locator('bdi').allTextContents();
    check('The host sees the immutable destination and its isolated printable name before launch',
      fields.includes(target) && fields.includes('דו״ח\\u202E 2026'), fields);
    await P.click('#navigation-open');
    await artifactContent(P.locator(targetSelector)).getByText('Destination').waitFor();
    // The source is still running only in its card and already has the open grant.
    await P.evaluate(() => window.__canvas.openView('canvas'));
    await artifactContent(P.locator(ownSelector)).locator('p').waitFor();
    const selfView = `.artifact-view[data-artifact="${source}"] iframe`;
    const own = await artifactFrame(P.locator(ownSelector));
    const selfReceipt = await own.evaluate(async id => (await wb.use('open'))(`artifact:${id}`).catch((e: { code: string }) => e.code), source);
    const selfReviewable = await review.isEnabled();
    check('An artifact cannot silently start its own second presentation', selfReceipt === null && !await P.locator(selfView).count() && selfReviewable, selfReceipt);
    if (!selfReviewable) return;
    await review.click(); await P.click('#navigation-cancel');
    await own.evaluate(async () => (await wb.use('open'))('graph'));
    check('Graph remains directly navigable with an open grant', await P.locator('#v-graph').isVisible());
  } finally {
    try { await P.evaluate(ids => ids.forEach(id => window.__canvas.removeNode(id)), ids); await settled(P); }
    finally { await P.close(); }
  }
});
