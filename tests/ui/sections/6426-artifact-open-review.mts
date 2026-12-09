import { check, section } from '../shared.mts';
import { dpage, settled } from '../daemon.mts';

await section('Artifact destination launch requires host review', async () => {
  const P = await dpage();
  const ids: string[] = [];
  try {
    const source = await P.evaluate(async () => (await window.__canvas.newArtifact('Source', '<p>Source</p>', { open: {} })).id);
    ids.push(source);
    const targetName = 'דו״ח\u202e 2026';
    const target = await P.evaluate(async name => (await window.__canvas.newArtifact(name, '<p>Destination</p>', {})).id, targetName);
    ids.push(target);
    const ownSelector = `.node[data-id="${source}"] iframe`, targetSelector = `.artifact-view[data-artifact="${target}"] iframe`;
    const review = P.locator('#navigation-review');
    await P.evaluate(id => window.__canvas.openView('canvas', { kind: 'node', id }), source);
    await P.frameLocator(ownSelector).locator('p').waitFor();
    const card = (await (await P.$(ownSelector))!.contentFrame())!;
    const launch = card.evaluate(async id => (await wb.use('open'))('artifact', { kind: 'artifact', id }), target);
    await P.click('#grant-review'); await P.click('#grant-allow');
    const receipt = await launch, started = await P.locator(targetSelector).count();
    const reviewable = await review.isEnabled();
    check('Cross-artifact open only submits a request; it does not start the destination iframe', receipt === null && !started && reviewable);
    if (!reviewable) return;
    await review.click();
    const destination = P.locator('#navigation-target');
    const fields = await destination.locator('bdi').allTextContents();
    check('The host sees the immutable destination and its isolated printable name before launch',
      fields.includes(target) && fields.includes('דו״ח\\u202E 2026'), fields);
    await P.click('#navigation-open');
    await P.frameLocator(targetSelector).getByText('Destination').waitFor();
    // Use a fresh artifact to exercise its own direct id, from its card.
    const self = await P.evaluate(async () => (await window.__canvas.newArtifact('Own', '<p>Own</p>', { open: {} })).id);
    ids.push(self);
    const selfCard = `.node[data-id="${self}"] iframe`, selfView = `.artifact-view[data-artifact="${self}"] iframe`;
    await P.frameLocator(selfCard).locator('p').waitFor();
    const own = (await (await P.$(selfCard))!.contentFrame())!;
    const selfLaunch = own.evaluate(async id => (await wb.use('open'))(`artifact:${id}`), self);
    await P.click('#grant-review'); await P.click('#grant-allow');
    check('An artifact cannot silently start its own second presentation', await selfLaunch === null && !await P.locator(selfView).count() && await review.isEnabled());
    await review.click(); await P.click('#navigation-cancel');
    await own.evaluate(async () => (await wb.use('open'))('graph'));
    check('Graph remains directly navigable with an open grant', await P.locator('#v-graph').isVisible());
  } finally {
    try { await P.evaluate(ids => ids.forEach(id => window.__canvas.removeNode(id)), ids); await settled(P); }
    finally { await P.close(); }
  }
});
