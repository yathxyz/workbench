import fs from 'node:fs';
import path from 'node:path';
import type { Frame, Page } from 'playwright-core';
import { artifactContent, artifactFrame, check, section, until, watchErrors } from '../shared.mts';
import { H, ORIGIN, ctx, dpage, settled } from '../daemon.mts';

const openReview = async (p: Page, f: Frame, cap: string) => {
  await f.evaluate(name => {
    void wb.use('permissions').then(permissions => permissions.request(name)).catch(() => {});
  }, cap);
  await p.click('#grant-review'); await p.locator('#grant:modal').waitFor();
};
const permission = (f: Frame, cap: string) => f.evaluate(async name => (await wb.use('permissions')).state(name), cap);
const cardFrame = async (p: Page, id: string, marker: string) => {
  const sel = `.node[data-id="${id}"] .art-frame`;
  await artifactContent(p.locator(sel)).locator(marker).waitFor({ state: 'attached' });
  await p.waitForFunction(id => window.__canvas.live[id]?.hello, id);
  return artifactFrame(p.locator(sel));
};

await section('Artifact consent tracks edits before presentation refresh', async () => {
  const p = await dpage();
  let pageId: string | undefined, cardId: string | undefined;
  try {
    pageId = await p.evaluate(async () => {
      const C = window.__canvas, page = C.openPage('consent-block-generation', null, true);
      if (!await C.pageSetText(page, '# Customer note\n\n```html {#note}\n<p id="customer-note">original</p>\n```\n')) throw new Error('page did not take text');
      C.jumpNode(page, 1);
      return page.id;
    });
    await p.waitForFunction(id => {
      const C = window.__canvas, n = C.S.nodes[id], replica = C.FR.Ed?.sync.buffers.get(n.buf);
      return !!n.buf && !C.FR.hold.has(id) && replica?.sver >= 0;
    }, pageId!, { timeout: 8000 });
    cardId = await p.evaluate(id => {
      const C = window.__canvas, page = C.S.nodes[id];
      return C.AGENT_TOOLS.find((t: AgentTool) => t.name === 'tear_out_block').run({ page: page.name, block: 'note' }).then(() =>
        Object.values<ArtifactNode>(C.S.nodes).find(n => n.block?.page === id)!.id);
    }, pageId!);
    const request = await cardFrame(p, cardId!, '#customer-note');
    await openReview(p, request, 'db');
    // Two separately applied edits, in one turn, with the original content restored before the debounce can fire.
    const result = await p.evaluate(({ page, card }) => {
      const C = window.__canvas, pg = C.S.nodes[page], at = C.pageText(page).indexOf('original');
      const f = C.live[card].frame;
      const edited = C.pageEdit(pg, at, at + 8, 'modified');
      const withdrew = !(document.getElementById('grant') as HTMLDialogElement).open;
      const restored = C.pageEdit(pg, at, at + 8, 'original');
      return { edited, withdrew, restored, sameFrame: f === C.live[card].frame, reviewDisabled: (document.getElementById('grant-review') as HTMLButtonElement).disabled };
    }, { page: pageId!, card: cardId! });
    check('An ABA edit withdraws consent synchronously while the old frame still awaits debounced refresh',
      result.edited && result.restored && result.withdrew && result.sameFrame && result.reviewDisabled, result);
    if (await p.locator('#grant').isVisible()) await p.click('#grant-allow');
    check('Restoring the original block does not install a decision from the old prompt', await until(async () =>
      await permission(await cardFrame(p, cardId!, '#customer-note'), 'db') === 'prompt', 3000));
  } finally {
    await p.evaluate(ids => ids.forEach(id => { if (id) window.__canvas.removeNode(id); }), [cardId, pageId]);
    await settled(p); await p.close();
  }
});

await section('Malformed block input never mounts a document', async () => {
  const p = await ctx.newPage(); watchErrors(p);
  try {
    const benign = '# Customer note\n\n```html {#note}\n<span id="customer-note">Quality: \ufffd</span>\n```\n';
    await p.route('**/api/info', async route => {
      const response = await route.fetch(); await route.fulfill({ response, json: { ...await response.json(), edit: false } });
    });
    await p.route('**/api/board', route => route.request().method() === 'GET' ? route.continue() : route.fulfill({ status: 204 }));
    await p.goto(ORIGIN + '/');
    await p.waitForFunction(() => window.__canvas?.BOOTED);
    const ids = await p.evaluate(async benign => {
      const C = window.__canvas, page = C.openPage('consent-block-unicode', null, true);
      await C.pageSetText(page, benign);
      await C.AGENT_TOOLS.find((t: AgentTool) => t.name === 'tear_out_block').run({ page: page.name, block: 'note' });
      return { page: page.id, card: Object.values<ArtifactNode>(C.S.nodes).find(n => n.block?.page === page.id)!.id };
    }, benign);
    const f = await cardFrame(p, ids.card, '#customer-note');
    await openReview(p, f, 'db'); await p.click('#grant-allow');
    check('A well-formed note containing a replacement character can receive consent', await permission(f, 'db') === 'granted');
    await openReview(p, f, 'sample');
    const adoption = await p.evaluate(({ ids, benign }) => {
      const C = window.__canvas, b = JSON.parse(C.serialize());
      // TextEncoder encodes this as the same bytes as the preceding well-formed text.
      b.nodes[ids.page].text = benign.replace('\ufffd', '\ud800');
      C.boardAdopt(b);
      return { applied: C.pageText(ids.page).includes('\ud800'), withdrew: !(document.getElementById('grant') as HTMLDialogElement).open };
    }, { ids, benign });
    check('Adoption withdraws the pending review before returning', adoption.applied && adoption.withdrew, adoption);
    await p.waitForFunction(id => {
      const L = window.__canvas.live[id], f = L?.frame;
      return !!f && (L.hello || !L.notice.hidden);
    }, ids.card);
    const rejected = await p.evaluate(id => {
      const L = window.__canvas.live[id]; return !L.frame.hasAttribute('srcdoc') && !L.hello && !L.notice.hidden && L.notice.textContent.includes('Unicode');
    }, ids.card);
    check('A malformed adopted block cannot run under the well-formed note’s digest', adoption.applied && rejected);
  } finally { await p.close(); }
});

await section('Artifact consent tracks a watched file and a publish', async () => {
  const p = await dpage();
  const file = path.join(H.notesDir, 'consent-generation-file.html');
  const htmlA = '<p id="file-first">Customer note</p>', htmlB = '<p id="file-second">Revised customer note</p>';
  fs.writeFileSync(file, htmlA);
  let id: string | undefined, plain: string | undefined;
  try {
    id = await p.evaluate(file => window.__canvas.addNode({ kind: 'artifact', file, name: 'consent file', capabilities: { db: {} }, x: 100, y: 100, w: 400, h: 300 }).id, file);
    const f = await cardFrame(p, id!, '#file-first'); await openReview(p, f, 'db');
    const { promise: blocked, resolve: release } = Promise.withResolvers<void>();
    await p.route('**/api/cat?*', async route => {
      if (new URL(route.request().url()).searchParams.get('path') === file) await blocked;
      await route.continue();
    });
    try {
      const reading = p.waitForRequest(r => new URL(r.url()).pathname === '/api/cat' && new URL(r.url()).searchParams.get('path') === file, { timeout: 8000 });
      fs.writeFileSync(file, htmlB);
      fs.utimesSync(file, new Date(), new Date(Date.now() - 15000));
      await reading;
      check('Detecting a changed file withdraws the prompt before the replacement bytes arrive', await p.locator('#grant').isHidden());
      if (await p.locator('#grant').isVisible()) await p.click('#grant-deny');
    } finally { release(); }
    const next = await cardFrame(p, id!, '#file-second');
    check('The changed file has no consent from its former content', await permission(next, 'db') === 'prompt');

    const html = '<p id="published-note">Customer note</p>';
    plain = await p.evaluate(async html => (await window.__canvas.newArtifact('consent identical publish', html, { db: {} })).id, html);
    const published = await cardFrame(p, plain!, '#published-note'); await openReview(p, published, 'db');
    await p.evaluate(async ({ id, html }) => window.__canvas.AGENT_TOOLS.find((t: AgentTool) => t.name === 'publish_artifact').run({ id, html }), { id: plain, html });
    const post = await cardFrame(p, plain!, '#published-note');
    check('Even publishing identical bytes cannot revive a pending consent', await p.locator('#grant').isHidden() && await permission(post, 'db') === 'prompt');
  } finally {
    await p.evaluate(ids => ids.forEach(id => { if (id) window.__canvas.removeNode(id); }), [id, plain]);
    await settled(p); await p.close(); fs.unlinkSync(file);
  }
});
