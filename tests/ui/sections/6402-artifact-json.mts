import { isDeepStrictEqual } from 'node:util';
import { artifactContent, artifactFrame, check, section, until } from '../shared.mts';
import { api, boardFile, dpage, settled } from '../daemon.mts';

await section('Artifact DB JSON writes', async () => {
  const P = await dpage();
  let id: string | undefined;
  try {
    id = await P.evaluate(async () => (await window.__canvas.newArtifact('JSON writes', '<p id="json-db">JSON writes</p>', { db: {} })).id);
    const selector = `.node[data-id="${id}"] .art-frame`;
    await P.waitForFunction(id => window.__canvas.live[id]?.hello, id!);
    await artifactContent(P.locator(selector)).locator('#json-db').waitFor({ state: 'attached' });
    const frame = await artifactFrame(P.locator(selector));
    const path = 'notes/current';
    const benign = { _id: 'current', label: 'révision', entries: [{ enabled: true, _dbT: 'document data' }, null] };
    await Promise.all([
      frame.evaluate(async ({ path, benign }) => (await wb.use('db')).doc(path).set(benign), { path, benign }),
      (async () => { await P.click('#grant-review'); await P.click('#grant-allow'); })(),
    ]);
    const savedDb = async () => (await (await api('/api/db/' + id)).json()).docs;
    const savedNode = () => boardFile()?.nodes?.[id!] as ArtifactNode | undefined;
    check('User underscore keys survive in both copies; the artifact timer is not a document field', await until(async () => {
      const node = savedNode();
      return !!node && !Object.hasOwn(node, '_dbT') && isDeepStrictEqual(node.db.docs[path], benign)
        && isDeepStrictEqual((await savedDb())?.[path], benign);
    }));

    const outcome = await frame.evaluate(async ({ path, benign }) => {
      const doc = (await wb.use('db')).doc(path);
      // All of these still serialize on older hosts: the red run does not poison the board.
      const attempts = [() => doc.set({ value: new Date(0) }), () => doc.set({ value: new Map([['item', 1]]) }),
        () => doc.update({ value: [Infinity] }), () => doc.update({ value: undefined })];
      const codes = [];
      let unchanged = true;
      for (const attempt of attempts) {
        codes.push(await attempt().then(() => 'accepted', (e: { code: string }) => e.code));
        unchanged = JSON.stringify((await doc.get()).data()) === JSON.stringify(benign) && unchanged;
        if (codes.at(-1) === 'accepted') await doc.set(benign);
      }
      return { codes, unchanged };
    }, { path, benign });
    check('Writes reject non-JSON values and keep the last document unchanged',
      outcome.unchanged && outcome.codes.every(code => code === 'invalid_request'), outcome);

    const bounds = await frame.evaluate(async path => {
      const db = await wb.use('db');
      const doc = db.doc(path);
      const block = '界'.repeat(12_000);
      await doc.update({ block });
      const before = JSON.stringify((await doc.get()).data());
      const merge = await doc.update({ extra: block }).then(() => 'accepted', (e: { code: string }) => e.code);
      const unchanged = JSON.stringify((await doc.get()).data()) === before;
      if (merge === 'accepted') await doc.set(JSON.parse(before));
      await doc.set({ block: '界'.repeat(21_000) });
      const collection = db.collection('notes');
      const records = [collection.doc('one'), collection.doc('two'), collection.doc('three')];
      const payload = { block: '界'.repeat(21_000) };
      for (const row of records) await row.set(payload);
      const next = collection.doc('next');
      const total = await next.set(payload).then(() => 'accepted', (e: { code: string }) => e.code);
      const absent = !(await next.get()).exists;
      await records[0].delete();
      await next.set(payload);
      return { merge, unchanged, total, absent, retained: (await next.get()).exists };
    }, path);
    check('UTF-8 size is checked on the whole shallow merge before replacement',
      bounds.merge === 'invalid_request' && bounds.unchanged, bounds);
    check('A store rejects a document that would exceed its aggregate size and accepts it after space is freed',
      bounds.total === 'invalid_request' && bounds.absent && bounds.retained, bounds);

    await frame.evaluate(async path => (await wb.use('db')).doc(path).update({ label: 'kept' }), path);
    await P.evaluate(id => { const C = window.__canvas; C.S.nodes[id].name = 'JSON writes saved'; C.dirty(); }, id!);
    check('Valid updates and ordinary board saves still persist after a rejection', await until(async () => {
      const node = savedNode();
      return node?.name === 'JSON writes saved' && (node.db.docs[path] as JsonObject)?.label === 'kept' &&
        (await savedDb())?.[path]?.label === 'kept';
    }));
  } finally {
    try { if (id) await P.evaluate(id => window.__canvas.removeNode(id), id); await settled(P); }
    finally { await P.close(); }
  }
});
