import { artifactContent, artifactFrame, check, section, sleep } from '../shared.mts';
import { dpage, settled } from '../daemon.mts';

await section('Artifact ingress and consent', async () => {
  const P = await dpage();
  let id: string | undefined;
  try {
    id = await P.evaluate(async () => (await window.__canvas.newArtifact('Ingress', '<p id="ingress">Ingress</p>',
      { db: {}, open: {}, room: {}, sample: {} })).id);
    const cardOuter = P.locator(`.node[data-id="${id}"] .art-frame`);
    await artifactContent(cardOuter).locator('#ingress').waitFor();
    const card = await artifactFrame(cardOuter);
    const cancelCard = await card.evaluateHandle(async () => {
      const db = await wb.use('db'), perms = await wb.use('permissions');
      const stop = db.doc('notes/card').onSnapshot(() => {});
      await perms.state('db'); // the subscription has reached the host
      return stop;
    });
    const early = await Promise.race([card.evaluate(async () => {
      const db = await wb.use('db'), perms = await wb.use('permissions');
      const nested = Array.from({ length: 18 }).reduce<unknown>(value => ({ value }), null);
      const outcome = (call: Promise<unknown>) => call.then(() => 'accepted', e => e.code);
      return Promise.all([outcome(db.doc('notes/invalid').set('not a document')), outcome(perms.request(['db', 1])),
        outcome(db.doc('notes/nested').set(nested))]);
    }), sleep(1500).then(() => 'waiting for consent')]);
    const rejected = Array.isArray(early) && early.every(code => code === 'invalid_request');
    check('Invalid argument types and excess nesting fail immediately behind a pending grant', rejected, JSON.stringify(early));
    if (!rejected) return;
    await P.locator(`.node[data-id="${id}"] button[title="Open as view"]`).click();
    const viewOuter = P.locator(`.artifact-view[data-artifact="${id}"] iframe`);
    await artifactContent(viewOuter).locator('#ingress').waitFor();
    const view = await artifactFrame(viewOuter);
    await P.locator('#grant-review:enabled').waitFor();
    await P.click('#grant-review');
    const destination = await Promise.race([view.evaluate(async () =>
      (await wb.use('open'))('unknown test view').then(() => 'accepted', (e: { code: string }) => e.code)),
    sleep(1500).then(() => 'waiting for consent')]);
    check('An unknown view fails immediately instead of waiting for consent', destination === 'invalid_request', destination);

    // Interleave a different capability. A duplicate db grant must attach to the open
    // question rather than go to the back of the queue, even from another port.
    const room = await card.evaluateHandle(async () => {
      const room = await wb.use('room'), perms = await wb.use('permissions');
      const result = room.emit('message', new Blob(['hello'])).then(() => 'dispatched', (e: { code: string }) => e.code);
      await perms.state('room');
      return { result };
    });

    const waiting = await view.evaluateHandle(async () => {
      const db = await wb.use('db');
      const watch = (name: string) => {
        const { promise, resolve } = Promise.withResolvers<string>();
        const stop = db.doc('notes/' + name).onSnapshot(() => resolve('dispatched'), (e: { code: string }) => resolve(e.code));
        return { promise, stop };
      };
      const write = (name: string) => db.doc('notes/' + name).set({ note: name }).then(() => 'dispatched', (e: { code: string }) => e.code);
      const watches = Array.from({ length: 8 }, (_, i) => watch('watch' + i));
      const writes = Array.from({ length: 8 }, (_, i) => write('write' + i));
      return { watches, writes, watch, overflow: write('overflow') };
    });
    const overflow = await Promise.race([waiting.evaluate(o => o.overflow), sleep(1500).then(() => 'waiting for consent')]);
    check('An artifact has a limit on simultaneous unresolved calls', overflow === 'busy', overflow);
    if (overflow !== 'busy') return;
    const replacement = await waiting.evaluateHandle(({ watches, watch }) => {
      watches[0].stop();
      return { result: watch('replacement').promise };
    });
    await cancelCard.evaluate(stop => stop());
    await cancelCard.dispose();
    await card.evaluate(async () => (await wb.use('permissions')).state('db')); // the cancellation has reached the host
    const coalesced = await P.locator('#grant:modal').isVisible();
    check('Canceling the first port’s waiter keeps the coalesced question open for the other port', coalesced);
    if (!coalesced) return;
    await P.click('#grant-deny');
    const outcomes = await Promise.race([
      waiting.evaluate(({ watches, writes }) => Promise.all([...writes, ...watches.slice(1).map(w => w.promise)])),
      sleep(1500).then(() => 'waiting for consent'),
    ]);
    check('One denial settles the remaining coalesced calls without invoking their handlers',
      Array.isArray(outcomes) && outcomes.every(code => code === 'not_granted'), JSON.stringify(outcomes));
    check('Canceling a subscription awaiting consent releases its slot for the next subscription',
      await Promise.race([replacement.evaluate(o => o.result), sleep(1500).then(() => 'waiting for consent')]) === 'not_granted');
    await replacement.dispose(); await waiting.dispose();
    const after = await view.evaluate(async () => (await wb.use('permissions')).state('db'));
    const written = await P.evaluate(id => Object.keys(window.__canvas.S.nodes[id].db.docs), id!);
    check('Capacity is reusable after denial; denied writes did not change the database', after === 'denied' && !written.length, JSON.stringify({ after, written }));
    check('The later room request with a Blob payload is reviewed separately', await P.locator('#grant-review').isEnabled());
    await P.click('#grant-review');
    check('The queued room request keeps its own capability', /talk to other open copies/.test((await P.textContent('#grant-text'))!));
    await P.click('#grant-deny');
    check('A denied room request settles without sending',
      await Promise.race([room.evaluate(o => o.result), sleep(1500).then(() => 'waiting for consent')]) === 'not_granted');
    await room.dispose();

    const sampleCall = await view.evaluateHandle(async () => {
      const sample = await wb.use('sample'), ctl = new AbortController();
      const canvas = document.createElement('canvas'); canvas.width = canvas.height = 1;
      const { promise, resolve } = Promise.withResolvers<Blob | null>();
      canvas.toBlob(resolve, 'image/png');
      const file = new File([(await promise)!], 'pixel.png', { type: 'image/png' });
      const result = sample('Describe the pixel.', { images: [file], signal: ctl.signal }).then(() => 'dispatched', (e: { code: string }) => e.code);
      return { result, ctl };
    });
    await P.locator('#grant-review:enabled').waitFor({ timeout: 3000 });
    await P.click('#grant-review');
    await sampleCall.evaluate(({ ctl }) => ctl.abort());
    const cancelled = await Promise.race([sampleCall.evaluate(o => o.result), sleep(1500).then(() => 'waiting for consent')]);
    check('Cancelling a pending sample with an image file withdraws the question without granting or dispatching',
      cancelled === 'cancelled' && await P.locator('#grant').isHidden() &&
      await view.evaluate(async () => (await wb.use('permissions')).state('sample')) === 'prompt', cancelled);
    await sampleCall.dispose();
  } finally {
    try { if (id) await P.evaluate(id => window.__canvas.removeNode(id), id); await settled(P); }
    finally { await P.close(); }
  }
});
