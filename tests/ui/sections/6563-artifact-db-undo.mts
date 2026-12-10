import { createHash } from 'node:crypto';
import type { Page } from 'playwright-core';
import { newDaemonPage, ORIGIN } from '../daemon.mts';
import { artifactContent, check, section, until } from '../shared.mts';

const id = 'n_artifact_db_undo', dbUrl = `/api/db/${id}`;
const cardSelector = `.node[data-id="${id}"]`;
const onlyDoc = { 'notes/last': { title: 'The last document' } };
const html = `<button id="delete">Delete document</button><button id="read">Read document</button><output id="result"></output>
<script>
  const db = wb.use('db'), doc = async () => (await db).doc('notes/last');
  const result = document.querySelector('#result');
  document.querySelector('#delete').onclick = async () => { await (await doc()).delete(); result.textContent = 'Deleted'; };
  db.then(() => document.querySelector('#read').dataset.ready = 'true');
  document.querySelector('#read').onclick = async () => { result.textContent = (await (await doc()).get()).data()?.title ?? 'Missing'; };
</script>`;
const revision = createHash('sha256').update(JSON.stringify({ kind: 'page', html })).digest('hex');

function board(docs: ArtifactNode['db']['docs']): Board {
  const art: ArtifactNode = { id, kind: 'artifact', name: 'DB fixture', x: 100, y: 120, w: 440, h: 320,
    head: revision, capabilities: { db: {} }, db: { docs } };
  return { v: 5, nodes: { [id]: art }, edges: [], strokes: [], shapes: [], views: {}, cam: { x: 0, y: 0, z: 1 }, side: false, noOverlap: false };
}
async function open(p: Page, initial: Board, server: ArtifactNode['db']) {
  const headers = { etag: '"artifact-db-undo"', 'x-workbench-board-scope': 'artifact-db-undo' };
  const writes: ArtifactNode['db'][] = [];
  await p.route('**/api/info', async r => { const response = await r.fetch(); await r.fulfill({ json: { ...await response.json(), edit: false } }); });
  await p.route('**/api/board', r => r.fulfill(r.request().method() === 'GET' ? { json: initial, headers } : { status: 204, headers }));
  await p.route(`**/api/artifact/${id}`, r => r.fulfill({ json: { meta: { head: revision, capabilities: { db: {} } }, content: { kind: 'page', html } } }));
  await p.route(`**${dbUrl}`, async r => {
    if (r.request().method() === 'GET') return r.fulfill({ json: server });
    const data = r.request().postDataJSON();
    writes.push(data); server.docs = data.docs;
    await r.fulfill({ status: 204 });
  });
  await p.goto(ORIGIN + '/');
  await p.waitForFunction(() => window.__canvas?.BOOTED && window.L?.get('wb-canvas-map'));
  await artifactContent(p.locator(`${cardSelector} iframe`)).locator('#read[data-ready]').waitFor();
  await p.locator(`${cardSelector} button[title="Permissions: what this page may use"]`).click();
  await p.getByRole('dialog', { name: 'Artifact permissions', exact: true }).getByRole('button', { name: 'Allow db', exact: true }).click();
  return writes;
}
async function remove(p: Page) {
  await p.locator(`${cardSelector} .hdel`).press('Enter');
  await p.locator(cardSelector).waitFor({ state: 'detached' });
}
async function undo(p: Page) {
  await p.locator('#viewport').focus();
  await p.keyboard.press('Control+z');
  await artifactContent(p.locator(`${cardSelector} iframe`)).locator('#read').waitFor({ state: 'attached' });
}
async function read(p: Page) {
  const frame = artifactContent(p.locator(`${cardSelector} iframe`)), result = frame.locator('#result');
  await frame.locator('#read').press('Enter');
  await result.filter({ hasText: /\S/ }).waitFor({ state: 'attached' });
  return result.textContent();
}

await section('Artifact removal undo preserves and flushes an authoritative empty store', async () => {
  const p = await newDaemonPage({ isolated: true });
  p.setDefaultTimeout(5000);
  try {
    const server = { docs: { ...onlyDoc } }, writes = await open(p, board(onlyDoc), server);
    const now = new Date();
    await p.clock.install({ time: now });
    await p.clock.pauseAt(new Date(+now + 1000));
    const frame = artifactContent(p.locator(`${cardSelector} iframe`));
    await frame.locator('#delete').press('Enter');
    await frame.locator('#result').filter({ hasText: 'Deleted' }).waitFor({ state: 'attached' });
    await remove(p);
    await p.clock.runFor(450);
    check('Removing the card suspends the pending artifact write', writes.length === 0, writes);
    await undo(p);
    await p.clock.runFor(800);
    await p.clock.resume();
    await until(() => writes.length > 0, 1000);
    const restored = await read(p);
    check('Undo keeps the last document deleted and flushes the empty store to the server', restored === 'Missing' &&
      writes.length === 1 && Object.keys(writes[0].docs).length === 0, { restored, writes });
  } finally { await p.close(); }
});

declare global { interface Window { __undoDbRead: { parsed: boolean; release: () => void } } }

for (const transition of ['undo', 'adoption'] as const) {
  await section(`Artifact ${transition} cannot import a DB response from before the transition`, async () => {
    const p = await newDaemonPage({ isolated: true });
    p.setDefaultTimeout(5000);
    try {
      // Hold the first real fixture response after parsing, when an abort can no longer prevent it from resolving.
      await p.addInitScript(dbUrl => {
        if (window !== window.top) return;
        const { promise, resolve } = Promise.withResolvers<void>();
        const state: Window['__undoDbRead'] = { parsed: false, release: resolve };
        window.__undoDbRead = state;
        const fetcher = window.fetch;
        let first = true;
        window.fetch = (...args) => {
          const response = fetcher(...args);
          if (!first || args[0] !== dbUrl || args[1]?.method === 'PUT') return response;
          first = false;
          return response.then(r => {
            const json = r.json.bind(r);
            r.json = async () => { const data = await json(); state.parsed = true; await promise; return data; };
            return r;
          });
        };
      }, dbUrl);
      const server: ArtifactNode['db'] = { docs: { ...onlyDoc } };
      await open(p, board({}), server);
      await p.waitForFunction(() => window.__undoDbRead.parsed);
      server.docs = {};
      if (transition === 'undo') {
        await remove(p);
        const freshRead = p.waitForResponse(r => r.url().endsWith(dbUrl) && r.request().method() === 'GET' && r.ok());
        await undo(p);
        await (await freshRead).finished();
      } else {
        await p.evaluate(incoming => window.__canvas.boardAdopt(incoming), board({}));
      }
      await p.evaluate(async () => {
        window.__undoDbRead.release();
        await new Promise(resolve => setTimeout(resolve, 0));
      });
      const restored = await read(p);
      check(transition === 'undo' ? 'A late GET from the old mount cannot repopulate the restored artifact' :
        'A late GET cannot repopulate a store replaced by adoption in place', restored === 'Missing', restored);
    } finally { await p.close(); }
  });
}
