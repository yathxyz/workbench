import { artifactContent, artifactFrame, check, section, sleep, until } from '../shared.mts';
import { settled } from '../daemon.mts';
import { artifactRpcPage } from '../artifact-rpc.mts';

await section('Artifact reservation cleanup', async () => {
  const p = await artifactRpcPage({ isolated: true });
  let id: string | undefined;
  try {
    await p.clock.install();
    id = await p.evaluate(async () => (await window.__canvas.newArtifact('Reservations', '<p id="reservations">Reservations</p>',
      { sample: { images: true }, db: {} })).id);
    const selector = `.node[data-id="${id}"] .art-frame`;
    await artifactContent(p.locator(selector)).locator('#reservations').waitFor();
    const frame = await artifactFrame(p.locator(selector));
    const waiting = await frame.evaluateHandle(async () => {
      const sample = await wb.use('sample'), ctl = new AbortController();
      const outcome = () => sample('Awaiting consent', { signal: ctl.signal }).then(() => 'accepted', (e: { code: string }) => e.code);
      return { ctl, waits: Array.from({ length: 8 }, outcome), ninth: outcome() };
    });
    await p.click('#grant-review');
    check('Unanswered grants hold at most eight calls on one port', await waiting.evaluate(o => o.ninth) === 'busy');
    await p.clock.fastForward(61_000);
    const timedOut = await Promise.race([waiting.evaluate(o => Promise.all(o.waits)), sleep(450).then(() => null)]);
    check('A grant deadline settles every waiter without granting or leaving the prompt open',
      timedOut?.every(d => d === 'not_granted') && await p.locator('#grant').isHidden() &&
      await frame.evaluate(async () => (await wb.use('permissions')).state('sample')) === 'prompt', timedOut);
    if (!timedOut) {
      await waiting.evaluate(o => o.ctl.abort());
      await waiting.evaluate(o => Promise.all(o.waits));
    }
    await waiting.dispose();

    const allow = frame.evaluate(async () => (await wb.use('permissions')).request('sample'));
    await p.click('#grant-review'); await p.click('#grant-allow'); await allow;
    const cancelAtReady = await frame.evaluateHandle(async () => {
      const sample = await wb.use('sample'), ctl = new AbortController();
      return { ctl, done: sample('Cancel while connecting', { signal: ctl.signal }).then(() => 'accepted', (e: { code: string }) => e.code) };
    });
    if (!await until(() => p.evaluate(() => window.artifactRpc.socket.opens.size), 1500)) throw new Error('RPC ready listener was not installed');
    await cancelAtReady.evaluate(o => o.ctl.abort());
    check('Cancellation detaches readiness immediately', await cancelAtReady.evaluate(o => o.done) === 'cancelled' &&
      await p.evaluate(() => window.artifactRpc.socket.opens.size) === 0);
    await cancelAtReady.dispose();

    const noOpen = await frame.evaluateHandle(async () => {
      const sample = await wb.use('sample');
      return { done: sample.limits() };
    });
    await until(() => p.evaluate(() => window.artifactRpc.socket.opens.size >= 1), 1500);
    await p.clock.fastForward(4100);
    const readiness = await Promise.race([noOpen.evaluate(o => o.done).then(value => ({ value })), sleep(450).then(() => null)]);
    check('Readiness timeout settles without retaining a listener or sending limits', readiness?.value === null && await p.evaluate(() =>
      !window.artifactRpc.socket.opens.size && !window.artifactRpc.socket.sent.some(m => m.t === 'limits')));
    await noOpen.dispose();

    await p.evaluate(() => {
      // Observe the actual map reservation, not just the Promise, since the timeout used to settle only the latter.
      const set = Map.prototype.set;
      Map.prototype.set = function (key, value) {
        if (typeof key === 'string' && /^l\d+$/.test(key) && typeof value?.on === 'function') window.limitsPending = this;
        return set.call(this, key, value);
      };
      window.artifactRpc.socket.open();
    });
    const limits = await frame.evaluateHandle(async () => ({ done: (await wb.use('sample')).limits() }));
    const sent = await until(() => p.evaluate(() => window.artifactRpc.socket.sent.find(m => m.t === 'limits')?.id), 1500);
    if (!sent) throw new Error('No authorized limits call reached the open socket');
    await p.clock.fastForward(4100);
    const noReply = await Promise.race([limits.evaluate(o => o.done).then(value => ({ value })), sleep(450).then(() => null)]);
    check('An unanswered limits request releases its RPC map entry at the deadline', noReply?.value === null &&
      await p.evaluate(id => !window.limitsPending?.has(id), sent));
    await limits.dispose();

    const next = await frame.evaluateHandle(async () => ({ done: (await wb.use('sample')).limits() }));
    const nextId = await until(() => p.evaluate(old => window.artifactRpc.socket.sent.find(
      (m): m is Extract<HubClientMsg, { t: 'limits' }> => m.t === 'limits' && m.id !== old)?.id, sent), 1500);
    if (!nextId) throw new Error('Limits was not reusable after timeout');
    await p.evaluate(id => window.artifactRpc.socket.receive({ t: 'ok', id, value: { maxPromptBytes: 1234, images: true, tools: true } }), nextId);
    check('A new limits request receives its own value and releases on completion',
      (await next.evaluate(o => o.done))?.maxPromptBytes === 1234 && await p.evaluate(id => !window.limitsPending?.has(id), nextId));
    await next.dispose();

    const readers = await frame.evaluateHandle(async () => {
      const sample = await wb.use('sample'), ctl = new AbortController();
      const png = () => new Blob(['pixel'], { type: 'image/png' });
      const outcome = (r: Promise<unknown>) => r.then(() => 'accepted', e => e.code);
      return { ctl, failed: outcome(sample('One reader fails', { images: [png(), png()] })),
        cancelled: outcome(sample('Cancel reading', { images: [png()], signal: ctl.signal })),
        aborted: outcome(sample('Reader aborts', { images: [png()] })) };
    });
    await until(() => p.evaluate(() => window.artifactRpc.reads.length === 4), 1500);
    await p.evaluate(() => {
      window.artifactRpc.reads[0].finish('error');
      window.artifactRpc.reads[3].finish('abort');
    });
    await readers.evaluate(o => o.ctl.abort());
    const outcomes = await Promise.race([readers.evaluate(o => Promise.all([o.failed, o.cancelled, o.aborted])), sleep(450).then(() => null)]);
    check('Image error, reader abort and caller cancellation all settle and stop sibling/own readers',
      outcomes?.join() === 'upstream_error,cancelled,upstream_error' && await p.evaluate(() =>
        window.artifactRpc.reads.every(r => r.stopped) && !window.artifactRpc.socket.sent.some(m => m.t === 'sample')), outcomes);
    await readers.dispose();

    const lost = await frame.evaluateHandle(async () => {
      const sample = await wb.use('sample');
      return { limits: sample.limits(), sample: sample('Lose connection').then(() => 'accepted', (e: { code: string }) => e.code) };
    });
    const lostIds = await until(() => p.evaluate(last => {
      const wire = window.artifactRpc.socket.sent, l = wire.findLast(m => m.t === 'limits');
      const s = wire.find(m => m.t === 'sample');
      return l?.id && l.id !== last && s ? [l.id, s.id] : null;
    }, nextId), 1500);
    if (!lostIds) throw new Error('No outstanding requests to interrupt');
    await p.evaluate(() => window.artifactRpc.socket.close());
    const afterLoss = await Promise.race([lost.evaluate(o => Promise.all([o.limits, o.sample])), sleep(450).then(() => null)]);
    check('Socket loss settles both calls and frees the pending RPC map', afterLoss?.[0] === null && afterLoss[1] === 'upstream_error' &&
      await p.evaluate(ids => ids.every(id => !window.limitsPending?.has(id)), lostIds));
    await lost.dispose();
  } finally {
    try { if (id) await p.evaluate(id => window.__canvas.removeNode(id), id); await settled(p); }
    finally { await p.close(); }
  }
});

await section('Artifact subscriptions hold separate slots and bytes', async () => {
  const p = await artifactRpcPage();
  let id: string | undefined;
  try {
    id = await p.evaluate(async () => (await window.__canvas.newArtifact('Watch slots', '<p id="watch">Watch</p>',
      { db: {}, sample: { images: true } })).id);
    const selector = `.node[data-id="${id}"] .art-frame`;
    await artifactContent(p.locator(selector)).locator('#watch').waitFor();
    const frame = await artifactFrame(p.locator(selector));
    const allow = frame.evaluate(async () => (await wb.use('permissions')).request(['db', 'sample']));
    for (let i = 0; i < 2; i++) { await p.click('#grant-review'); await p.click('#grant-allow'); }
    await allow;
    const work = await frame.evaluateHandle(async () => {
      const db = await wb.use('db'), sample = await wb.use('sample');
      const watch = (query: any) => {
        const { promise, resolve } = Promise.withResolvers<string>();
        return { promise, stop: query.onSnapshot(() => resolve('ready'), (e: { code: string }) => resolve(e.code)) };
      };
      const large = db.collection('notes').where('label', '==', 'q'.repeat(1 << 21));
      const watches = [watch(large), ...Array.from({ length: 7 }, (_, i) => watch(db.doc('notes/' + i)))];
      const extra = watch(db.doc('notes/extra'));
      const png = new Blob([new Uint8Array(15 << 20)], { type: 'image/png' });
      const ctl = new AbortController();
      const ask = (signal?: AbortSignal) => sample('Placeholder image', { images: [png], signal })
        .then((r: SampleResult) => r.text, (e: { code: string }) => e.code);
      return { watches, extra, ctl, calls: [ask(ctl.signal), ask(ctl.signal)], ask,
        read: () => db.doc('notes/today').get().then(() => 'ready', (e: { code: string }) => e.code), watch, large };
    });
    const first = await Promise.race([work.evaluate(async o => ({
      watches: await Promise.all(o.watches.map(w => w.promise)), extra: await o.extra.promise, read: await o.read(),
    })), sleep(1500).then(() => null)]);
    const reached = await until(() => p.evaluate(() => window.artifactRpc.reads.length === 2), 1500);
    check('A full subscription pool leaves ordinary reads and their own byte budget available', reached &&
      first?.watches.every(w => w === 'ready') && first.extra === 'busy' && first.read === 'ready', first);
    await work.evaluate(o => o.ctl.abort());
    const cancelled = await Promise.race([work.evaluate(o => Promise.all(o.calls)), sleep(1500).then(() => null)]);
    const retry = await work.evaluateHandle(o => ({ result: o.ask() }));
    if (await until(() => p.evaluate(() => window.artifactRpc.reads.length === 3), 1500)) {
      await p.evaluate(() => {
        window.artifactRpc.socket.open();
        window.artifactRpc.reads[2].finish('load');
      });
      const sent = await until(() => p.evaluate(() => window.artifactRpc.socket.sent.find(m => m.t === 'sample')?.id), 1500);
      if (sent) await p.evaluate(id => window.artifactRpc.socket.receive({ t: 'done', id, text: 'Replacement completed' }), sent);
    }
    const reusedCall = await Promise.race([retry.evaluate(o => o.result), sleep(450).then(() => null)]);
    await retry.dispose();
    const second = await work.evaluate(async o => {
      o.watches[7].stop(); // leave a slot free so the next watch tests the separate byte budget
      const noBudget = o.watch(o.large);
      const over = await noBudget.promise;
      o.watches[0].stop();
      const replacement = o.watch(o.large);
      return { over, reused: await replacement.promise };
    });
    check('Cancellation frees image calls and unsubscribe reuses watch capacity without disturbing live watches',
      cancelled?.every(c => c === 'cancelled') && reusedCall === 'Replacement completed' && second.over === 'busy' &&
      second.reused === 'ready', { cancelled, reusedCall, second });
    await work.dispose();
  } finally {
    try { if (id) await p.evaluate(id => window.__canvas.removeNode(id), id); await settled(p); }
    finally { await p.close(); }
  }
});

declare global { interface Window { limitsPending?: Map<string, unknown> } }
