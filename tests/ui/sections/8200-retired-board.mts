import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { ORIGIN, api, settled } from '../daemon.mts';
import { check, section, state, watchErrors } from '../shared.mts';

await section('Retired cards in a saved board', async () => {
  const fixture = JSON.parse(readFileSync(new URL('../retired-board.json', import.meta.url), 'utf8'));
  const get = () => api('/api/board');
  async function put(body: object) {
    const tag = (await get()).headers.get('ETag')!;
    const r = await api('/api/board', { method: 'PUT', headers: { 'Content-Type': 'application/json', 'If-Match': tag }, body: JSON.stringify(body) });
    assert.equal(r.status, 204); return r.headers.get('ETag')!;
  }
  const previous = await (await get()).json();
  const p = await state.browser.newPage({ serviceWorkers: 'block' }); watchErrors(p);
  const booted = () => p.waitForFunction(() => window.__canvas?.BOOTED);
  const snapshot = () => p.evaluate(() => JSON.parse(window.__canvas.serialize()));
  const tabs = () => p.evaluate(() => [...window.__canvas.FOCUS.tabs]);
  function expectBoard(b: typeof fixture, stage: 'boot' | 'adopt' | 'edit') {
    assert.ok(!('fs' in b) && !('chat' in b));
    assert.deepEqual(b.rgBookmarks, stage === 'boot' ? { a: 'sheet', c: 'tab' } : { a: 'sheet' });
    assert.deepEqual(Object.keys(b.nodes).sort(), stage === 'boot' ? ['picture', 'quote', 'sheet', 'tab'] : ['picture', 'quote', 'sheet']);
    assert.equal(b.nodes.picture.src, fixture.nodes.picture.src); assert.equal(b.nodes.picture.at, undefined);
    assert.deepEqual(b.nodes.sheet.tags, stage === 'edit' ? ['keep', 'edited'] : ['keep']);
    assert.equal(b.nodes.sheet.name, stage === 'boot' ? 'drawing' : 'remote drawing');
    assert.deepEqual(b.nodes.quote.src, fixture.nodes.quote.src); assert.equal(b.nodes.quote.text, 'ink study');
    assert.deepEqual(b.edges, [fixture.edges[0]]); assert.deepEqual(b.views, fixture.views);
    assert.deepEqual(b.desks[0].members, { sheet: null }); assert.deepEqual(b.desks[0].saved.members, { quote: null });
    assert.deepEqual(b.sticky, ['sheet']); assert.deepEqual(b.strokes[0], fixture.strokes[0]);
    assert.deepEqual(b.strokes[1], { ...fixture.strokes[1], owner: null, pts: [[81,503,0.2],[91,523,0.7]] });
    assert.equal(b.shapes[0].a, undefined); assert.deepEqual([b.shapes[0].x1, b.shapes[0].y1], [85,516]);
    assert.deepEqual(b.shapes[0].b, fixture.shapes[0].b);
  }
  try {
    await put(fixture); await p.goto(ORIGIN + '/'); await booted();
    expectBoard(await snapshot(), 'boot'); assert.deepEqual(await tabs(), ['sheet','tab']);
    await p.evaluate(() => window.__canvas.focusOpen(window.__canvas.S.nodes.tab)); await settled(p);
    const next = structuredClone(fixture);
    next.nodes.tab.kind = 'op'; next.nodes.sheet.name = 'remote drawing';
    const tag = await put(next);
    await p.waitForFunction(tag => window.__canvas.BOARD_ETAG === tag, tag);
    expectBoard(await snapshot(), 'adopt'); assert.deepEqual(await tabs(), ['sheet']);
    assert.equal(await p.locator('.node.focused').count(), 0);
    const saved = p.waitForResponse(r => r.url() === ORIGIN + '/api/board' && r.request().method() === 'PUT' && r.status() === 204);
    await p.evaluate(() => window.__canvas.setTags(window.__canvas.S.nodes.sheet, ['edited'])); await saved;
    expectBoard(await (await get()).json(), 'edit');
    await settled(p); await p.reload(); await booted(); expectBoard(await snapshot(), 'edit');
    check('Retired cards are pruned on boot, remote adoption, save and reload without losing the remaining board', (await tabs()).join() === 'sheet');
  } finally { await p.close(); await put(previous); }
});
