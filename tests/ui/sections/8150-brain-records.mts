import assert from 'node:assert/strict';
import type { BrowserContext, Page, Request } from 'playwright-core';
import { RECORD_PROBE_URL, RECORD_QUERY } from '../brain.mts';
import { H, ORIGIN } from '../daemon.mts';
import { withRecordService } from '../record-service.mts';
import { check, section, state, watchErrors } from '../shared.mts';

const missing = '0194a000-0000-7000-8000-00000000815f';
const view = (p: Page) => p.locator('#v-records');
const query = (p: Page) => view(p).locator('#records-query');
const rows = (p: Page) => view(p).locator('#records-list button[data-record-id]');
const row = (p: Page, id: string, selected = false) =>
  view(p).locator(`#records-list button[data-record-id="${id}"]${selected ? '[aria-pressed="true"]' : ''}`);
const detail = (p: Page, id: string) => view(p).locator(`#records-detail[data-record-id="${id}"]`);
const body = (p: Page, id: string) => detail(p, id).locator('#records-body').textContent();
const pressInView = async (p: Page, key: string) => { await view(p).focus(); await p.keyboard.press(key); };
const booted = (p: Page) => p.waitForFunction(() => window.__canvas?.BOOTED && window.__perf?.frame?.ready, null, { timeout: 30000 });

await section('Brain Records: search, explicit follows and device-local navigation', () => withRecordService(async f => {
  const { record, related, hidden, imported } = f;
  const devices: BrowserContext[] = [], brainRequests: { request: Request; recordsAPI: string }[] = [], popups: Page[] = [];
  const probes: string[] = [], frameBrain: string[] = [];
  const recordsAPI = ORIGIN + '/api/brain/records';
  try {
    async function device(base = ORIGIN, shared?: Page) {
      const context = shared?.context() ?? await state.browser.newContext({ serviceWorkers: 'block' });
      if (!shared) {
        devices.push(context);
        await context.route(`${new URL(RECORD_PROBE_URL).origin}/**`, route => { probes.push(route.request().url()); return route.abort(); });
      }
      const p = await context.newPage(); watchErrors(p);
      p.on('popup', popup => popups.push(popup));
      p.on('request', request => {
        // Agents reads its list of pages and builds on every board (N115).
        if (request.url() === base + '/api/brain/artifacts' && request.method() === 'GET') return;
        if (new URL(request.url()).pathname.includes('/api/brain/') || request.url().startsWith(f.url + '/'))
          brainRequests.push({ request, recordsAPI: base + '/api/brain/records' });
      });
      p.on('websocket', ws => {
        if (!ws.url().endsWith('/edit')) return;
        ws.on('framesent', ({ payload }) => {
          const m = JSON.parse(String(payload));
          if (m.t === 'call' && typeof m.cmd === 'string' && m.cmd.startsWith('brain-')) frameBrain.push(m.cmd);
        });
      });
      await p.goto(base + '/');
      await booted(p);
      return p;
    }
    const openRecords = (p: Page) => p.evaluate(() => window.__canvas.openView('records'));
    async function search(p: Page, text: string, expectedCount: number, base = ORIGIN) {
      await pressInView(p, '/');
      assert.equal(await query(p).evaluate(el => el === document.activeElement), true, '/ must focus record search');
      await query(p).fill(text);
      const [reply] = await Promise.all([p.waitForResponse(r => r.request().method() === 'GET'
        && r.url().split('?')[0] === base + '/api/brain/records' && new URL(r.url()).searchParams.get('q') === text), p.keyboard.press('Enter')]);
      assert.ok(reply.ok(), `search returned HTTP ${reply.status()}`);
      await p.waitForFunction(n => document.querySelectorAll('#records-list button[data-record-id]').length === n, expectedCount);
    }

    const p = await device();
    await openRecords(p);
    const readsRelated = () => f.log.filter(r => r.method === 'GET' && r.path === `/v1/nodes/${related.id}`).length;
    const readsBeforeSearch = readsRelated();
    await row(p, record.id).waitFor(); // Wait for the default listing before replacing the query.
    await search(p, RECORD_QUERY, 2);
    check('Record search forwards Brain syntax verbatim and labels distinct IDs with the same literal title',
      f.log.some(r => r.method === 'GET' && r.path === '/v1/search' && r.query.get('q') === RECORD_QUERY) &&
      (await row(p, record.id).textContent())?.includes(record.title) && (await row(p, related.id).textContent())?.includes(related.title) &&
      !(await row(p, hidden.id).count()) && !(await rows(p).locator('[data-record-probe]').count()));

    await row(p, record.id, true).waitFor();
    await pressInView(p, 'j');
    await row(p, related.id, true).waitFor();
    await pressInView(p, 'k');
    await row(p, record.id, true).waitFor();
    check('Keyboard selection alone does not open a Brain result', !(await view(p).locator('#records-detail[data-record-id]').isVisible()) && readsRelated() === readsBeforeSearch);
    await pressInView(p, 'Enter');
    await detail(p, record.id).waitFor();
    await detail(p, record.id).locator('#records-history').getByText('Earlier café record title', { exact: false }).waitFor();
    check('Record detail renders the exact body, literal title, and native revision history',
      await body(p, record.id) === record.body && await detail(p, record.id).locator('#records-title').textContent() === record.title);
    check('Record type, service tags and owner confirmation are rendered separately',
      await detail(p, record.id).locator('.records-kind').textContent() === 'memory' &&
      await detail(p, record.id).locator('.records-tag').allTextContents().then(tags => tags.includes('literal')) &&
      await detail(p, record.id).locator('.records-trust').textContent() === 'Owner-confirmed');
    check('Brain markup, URLs, and embedded link syntax stay inert before an explicit follow',
      await p.evaluate(() => !window.__xss && !document.querySelector('#v-records [data-record-probe], #records-body a, #records-body button, #records-body script')) &&
      readsRelated() === readsBeforeSearch && !probes.length && !popups.length);

    async function follow(key: string, list: string, id: string) {
      const button = view(p).locator(`${list} button[data-record-id="${id}"]`);
      await button.waitFor();
      await pressInView(p, key);
      assert.equal(await button.evaluate(el => el === document.activeElement), true, `${key} must focus the related record`);
      assert.ok(await detail(p, record.id).isVisible(), 'link focus must not follow');
      await p.keyboard.press('Enter');
      await detail(p, id).waitFor();
    }
    await follow('o', '#records-outbound', related.id);
    check('Explicit outbound follow opens the exact unconfirmed UUID even when titles match', await body(p, related.id) === related.body &&
      await detail(p, related.id).locator('.records-trust').textContent() === 'Unconfirmed');
    await pressInView(p, '[');
    await detail(p, record.id).waitFor();
    await pressInView(p, ']');
    await detail(p, related.id).waitFor();
    await pressInView(p, '[');
    await detail(p, record.id).waitFor();
    await follow('i', '#records-inbound', imported.id);
    check('Explicit inbound follow opens a projected record as literal Records content, not an Editor file',
      await body(p, imported.id) === imported.body && !(await p.locator('#v-editor').isVisible()));
    await pressInView(p, '[');
    await detail(p, record.id).waitFor();

    const stable = () => p.evaluate(() => ({
      view: document.body.dataset.view, url: location.href, focus: document.activeElement?.id,
      query: document.querySelector<HTMLInputElement>('#records-query')?.value,
      selected: document.querySelector<HTMLElement>('#records-list [aria-pressed="true"]')?.dataset.recordId,
      detail: document.querySelector<HTMLElement>('#records-detail')?.dataset.recordId,
      body: document.querySelector('#records-body')?.textContent,
    }));
    await query(p).focus();
    const before = await stable();
    async function rejected(id: string, status: number, message: RegExp) {
      const [reply, error] = await Promise.all([
        p.waitForResponse(r => r.url() === `${recordsAPI}/${id}` && r.request().method() === 'GET'),
        p.evaluate(async id => {
          try { await window.__canvas.openView('records', { kind: 'brain', id }); return null; }
          catch (error) { return String(error); }
        }, id),
      ]);
      assert.equal(reply.status(), status);
      assert.match(error ?? '', message);
      assert.deepEqual(await stable(), before);
      return reply.json();
    }
    const absent = await rejected(missing, 404, /not found|no visible/i);
    const withheld = await rejected(hidden.id, 404, /not found|no visible/i);
    f.setAvailable(false);
    try { await rejected(related.id, 503, /unavailable/i); }
    finally { f.setAvailable(true); }
    check('Unknown, hidden and unavailable preflight preserve query, selection, detail and focus; hidden looks unknown',
      JSON.stringify(absent) === JSON.stringify(withheld) && !JSON.stringify(withheld).includes(hidden.title));
    const refresh = p.waitForResponse(r => r.request().method() === 'GET' && r.url().startsWith(recordsAPI));
    await pressInView(p, 'r');
    assert.ok((await refresh).ok(), 'Records refresh must re-read from Brain');
    await detail(p, record.id).waitFor();

    const q = await device();
    check('A fresh device does not inherit the first device’s active Records view', !(await view(q).isVisible()));
    f.setRecordSearchAvailable(false);
    try {
      const listing = new URL(recordsAPI);
      listing.searchParams.set('q', RECORD_QUERY);
      assert.equal(await q.evaluate(async url => (await fetch(url)).status, listing.href), 403);
      const beforeExact = f.log.length;
      await q.evaluate(id => window.__canvas.openView('records', { kind: 'brain', id }), related.id);
      await detail(q, related.id).waitFor();
      check('An authorized exact UUID opens on a fresh device without consulting its denied listing',
        await body(q, related.id) === related.body && await row(q, related.id, true).isVisible() &&
        !f.log.slice(beforeExact).some(r => r.path === '/v1/search' || r.path === '/v1/titles'));
    } finally { f.setRecordSearchAvailable(true); }
    await search(q, imported.title, 1);
    await row(q, imported.id).click();
    await detail(q, imported.id).waitFor();
    await Promise.all([p.goto(ORIGIN + '/'), q.goto(ORIGIN + '/')]);
    await Promise.all([booted(p), booted(q)]);
    await Promise.all([detail(p, record.id).waitFor(), detail(q, imported.id).waitFor()]);
    check('Reload restores each device’s own Records query, selected UUID and opened body',
      await query(p).inputValue() === RECORD_QUERY && await row(p, record.id, true).isVisible() && await body(p, record.id) === record.body &&
      await query(q).inputValue() === imported.title && await row(q, imported.id, true).isVisible() && await body(q, imported.id) === imported.body);

    if (H.mountAlias) {
      await row(p, related.id).click();
      await detail(p, related.id).waitFor();
      const aliasBase = H.caddy + H.mountAlias, alias = await device(aliasBase, p);
      check('The second mount does not inherit the active view from a tab in the same browser context', !(await view(alias).isVisible()));
      await openRecords(alias);
      await row(alias, record.id).waitFor();
      check('A fresh mount of the same board has no restored query, selection or detail from the first mount',
        await query(alias).inputValue() === '' && !(await row(alias, related.id, true).isVisible()) && !(await detail(alias, related.id).isVisible()));
      await search(alias, imported.title, 1, aliasBase);
      await row(alias, imported.id).click();
      await detail(alias, imported.id).waitFor();
      await Promise.all([p.goto(ORIGIN + '/'), alias.goto(aliasBase + '/')]);
      await Promise.all([booted(p), booted(alias)]);
      await Promise.all([detail(p, related.id).waitFor(), detail(alias, imported.id).waitFor()]);
      check('Each mount restores its own Records query and selected UUID in the same browser context',
        await query(p).inputValue() === RECORD_QUERY && await row(p, related.id, true).isVisible() &&
        await query(alias).inputValue() === imported.title && await row(alias, imported.id, true).isVisible());
    }

    const sameOriginRead = async ({ request, recordsAPI }: typeof brainRequests[number]) => {
      const url = new URL(request.url()), q = url.searchParams.get('q');
      const route = request.url().split('?')[0]!;
      return request.method() === 'GET' && !(await request.allHeaders()).authorization &&
        (route === recordsAPI
          ? [...url.searchParams.keys()].every(k => k === 'q') && (q === null || ['', RECORD_QUERY, imported.title].includes(q))
          : route.startsWith(recordsAPI + '/') && !url.search && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/.test(route.slice(recordsAPI.length + 1)));
    };
    check('Records navigation uses only fixed same-origin GET routes, without browser credentials or edwind Brain calls',
      brainRequests.length > 0 && (await Promise.all(brainRequests.map(sameOriginRead))).every(Boolean) &&
      !frameBrain.length && !probes.length && !popups.length && !f.writes.length && !f.noteWrites.length && !f.misses.length,
      { frameBrain, probes, popups: popups.length, misses: f.misses });
  } finally {
    await Promise.all(devices.map(context => context.close()));
  }
}));
