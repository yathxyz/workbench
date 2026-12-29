import assert from 'node:assert/strict';
import type { BrowserContext, Page, Request } from 'playwright-core';
import { RECORD_PROBE_URL, RECORD_QUERY } from '../brain.mts';
import { H, ORIGIN, newDaemonPage } from '../daemon.mts';
import { ofRecords, withRecordService } from '../record-service.mts';
import { check, section, state, until, watchErrors } from '../shared.mts';

/* RECORD_QUERY as the service gets it: its words, and its tag apart. */
const WORDS = '"records café"', AGENTS = ['artifact', 'issue', '-closing-record'];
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

await section('second-brain Records: search, explicit follows and device-local navigation', () => withRecordService(async f => {
  const { record, related, hidden, imported } = f;
  const devices: BrowserContext[] = [], brainRequests: { request: Request; api: string }[] = [], popups: Page[] = [];
  const probes: string[] = [], frameBrain: string[] = [];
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
        // Agents reads its lists on every board (N115).
        const url = new URL(request.url()), route = request.method() + ' ' + url.origin + url.pathname, api = base + '/api/brain/';
        if (route === `GET ${api}seen` || route === `GET ${api}find` && AGENTS.includes(url.searchParams.get('tag')!) && !ofRecords(url.href)) return;
        if (url.pathname.includes('/api/brain/') || url.href.startsWith(f.url + '/')) brainRequests.push({ request, api });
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
    async function search(p: Page, text: string, expectedCount: number, base = ORIGIN, words = text) {
      await pressInView(p, '/');
      assert.equal(await query(p).evaluate(el => el === document.activeElement), true, '/ must focus record search');
      await query(p).fill(text);
      const [reply] = await Promise.all([p.waitForResponse(r => r.request().method() === 'GET'
        && r.url().split('?')[0] === base + '/api/brain/find' && new URL(r.url()).searchParams.get('words') === words), p.keyboard.press('Enter')]);
      assert.ok(reply.ok(), `search returned HTTP ${reply.status()}`);
      await p.waitForFunction(n => document.querySelectorAll('#records-list button[data-record-id]').length === n, expectedCount);
    }

    const p = await device();
    await openRecords(p);
    const readsRelated = () => f.log.filter(r => r.method === 'GET' && r.path === `/v1/show/${related.id}`).length;
    const readsBeforeSearch = readsRelated();
    await row(p, record.id).waitFor(); // Wait for the default listing before replacing the query.
    await search(p, RECORD_QUERY, 2, ORIGIN, WORDS);
    check('Record search forwards the words as they were typed and the tags apart, and labels distinct IDs with the same literal title',
      f.log.some(r => r.method === 'GET' && r.path === '/v1/find' && r.query.get('words') === WORDS && r.query.getAll('tag').join() === '-secret') &&
      (await row(p, record.id).textContent())?.includes(record.body.title) && (await row(p, related.id).textContent())?.includes(related.body.title) &&
      !(await row(p, hidden.id).count()) && !(await rows(p).locator('[data-record-probe]').count()));

    await row(p, record.id, true).waitFor();
    await pressInView(p, 'j');
    await row(p, related.id, true).waitFor();
    await pressInView(p, 'k');
    await row(p, record.id, true).waitFor();
    check('Keyboard selection alone does not open a second-brain result', !(await view(p).locator('#records-detail[data-record-id]').isVisible()) && readsRelated() === readsBeforeSearch);
    await pressInView(p, 'Enter');
    await detail(p, record.id).waitFor();
    await detail(p, record.id).locator('#records-history').getByText('Earlier café record title', { exact: false }).waitFor();
    check('Record detail renders the exact body, literal title, and earlier versions',
      await body(p, record.id) === record.body.text && await detail(p, record.id).locator('#records-title').textContent() === record.body.title);
    check('Tags and owner confirmation are rendered separately',
      (await detail(p, record.id).locator('.records-tag').allTextContents()).join() === 'literal,memory' &&
      await detail(p, record.id).locator('.records-trust').textContent() === 'Owner-confirmed');
    check('second-brain markup, URLs, and embedded link syntax stay inert before an explicit follow',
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
    check('Explicit outbound follow opens the exact unconfirmed UUID even when titles match', await body(p, related.id) === related.body.text &&
      !await detail(p, related.id).locator('.records-trust').count());
    await pressInView(p, '[');
    await detail(p, record.id).waitFor();
    await pressInView(p, ']');
    await detail(p, related.id).waitFor();
    await pressInView(p, '[');
    await detail(p, record.id).waitFor();
    await follow('i', '#records-inbound', imported.id);
    check('Explicit inbound follow opens a record of another program as literal Records content, not an Editor file',
      await body(p, imported.id) === imported.body.text && !(await p.locator('#v-editor').isVisible()));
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
        p.waitForResponse(r => r.url().split('?')[0] === `${ORIGIN}/api/brain/show/${id}` && r.request().method() === 'GET'),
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
      JSON.stringify(absent) === JSON.stringify(withheld) && !JSON.stringify(withheld).includes(hidden.body.title));
    const refresh = p.waitForResponse(r => r.request().method() === 'GET' && ofRecords(r.url()));
    await pressInView(p, 'r');
    assert.ok((await refresh).ok(), 'Records refresh must re-read from second-brain');
    await detail(p, record.id).waitFor();

    const q = await device();
    check('A fresh device does not inherit the first device’s active Records view', !(await view(q).isVisible()));
    f.refusing.request = (_, path) => path === '/v1/find' ? 'this key may not search' : undefined;
    try {
      const listing = new URL(ORIGIN + '/api/brain/find');
      listing.searchParams.set('words', WORDS);
      assert.equal(await q.evaluate(async url => (await fetch(url)).status, listing.href), 403);
      const beforeExact = f.log.length;
      await q.evaluate(id => window.__canvas.openView('records', { kind: 'brain', id }), related.id);
      await detail(q, related.id).waitFor();
      check('An authorized exact UUID opens on a fresh device without consulting its denied listing',
        await body(q, related.id) === related.body.text && await row(q, related.id, true).isVisible() &&
        !f.log.slice(beforeExact).some(r => r.path === '/v1/find' && r.query.get('cut') === '240'));
    } finally { f.refusing.request = undefined; }
    await search(q, imported.body.title, 1);
    await row(q, imported.id).click();
    await detail(q, imported.id).waitFor();
    await Promise.all([p.goto(ORIGIN + '/'), q.goto(ORIGIN + '/')]);
    await Promise.all([booted(p), booted(q)]);
    await Promise.all([detail(p, record.id).waitFor(), detail(q, imported.id).waitFor()]);
    check('Reload restores each device’s own Records query, selected UUID and opened body',
      await query(p).inputValue() === RECORD_QUERY && await row(p, record.id, true).isVisible() && await body(p, record.id) === record.body.text &&
      await query(q).inputValue() === imported.body.title && await row(q, imported.id, true).isVisible() && await body(q, imported.id) === imported.body.text);

    if (H.mountAlias) {
      await row(p, related.id).click();
      await detail(p, related.id).waitFor();
      const aliasBase = H.caddy + H.mountAlias, alias = await device(aliasBase, p);
      check('The second mount does not inherit the active view from a tab in the same browser context', !(await view(alias).isVisible()));
      await openRecords(alias);
      await row(alias, record.id).waitFor();
      check('A fresh mount of the same board has no restored query, selection or detail from the first mount',
        await query(alias).inputValue() === '' && !(await row(alias, related.id, true).isVisible()) && !(await detail(alias, related.id).isVisible()));
      await search(alias, imported.body.title, 1, aliasBase);
      await row(alias, imported.id).click();
      await detail(alias, imported.id).waitFor();
      await Promise.all([p.goto(ORIGIN + '/'), alias.goto(aliasBase + '/')]);
      await Promise.all([booted(p), booted(alias)]);
      await Promise.all([detail(p, related.id).waitFor(), detail(alias, imported.id).waitFor()]);
      check('Each mount restores its own Records query and selected UUID in the same browser context',
        await query(p).inputValue() === RECORD_QUERY && await row(p, related.id, true).isVisible() &&
        await query(alias).inputValue() === imported.body.title && await row(alias, imported.id, true).isVisible());
    }

    const searches = new Set(['', imported.body.title].map(words => `${words}|`).concat(WORDS + '|-secret'));
    const sameOriginRead = async ({ request, api }: typeof brainRequests[number]) => {
      const { searchParams: asked, search } = new URL(request.url()), route = request.url().split('?')[0]!;
      return request.method() === 'GET' && !(await request.allHeaders()).authorization && route.startsWith(api) &&
        (route === api + 'find'
          ? [...asked.keys()].every(k => ['words', 'tag', 'full', 'cut', 'limit'].includes(k)) && (asked.get('limit') === null || searches.has(`${asked.get('words') ?? ''}|${asked.getAll('tag')}`))
          : search === '?versions=1&cut=2000' && /^show\/[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/.test(route.slice(api.length)));
    };
    check('Records navigation uses only fixed same-origin GET routes, without browser credentials or edwind second-brain calls',
      brainRequests.length > 0 && (await Promise.all(brainRequests.map(sameOriginRead))).every(Boolean) &&
      !frameBrain.length && !probes.length && !popups.length && !f.saves.length && !f.misses.length,
      { frameBrain, probes, popups: popups.length, misses: f.misses });
  } finally {
    await Promise.all(devices.map(context => context.close()));
  }
}));

await section('second-brain Records: any record can be shown, whatever its tags and fields', () => withRecordService(async f => {
  const every = f.add({
    title: 'Every kind of field', tags: ['issue', 'artifact', 'closing-record', 'note', 'flashcard', 'a word nobody knows'], names: ['odd:1'], of: f.related.id, text: 'An answer.',
    state: 7, priority: ['A'], due: { day: 1 }, artifact: 'a word', supersedes: 5, answered: [1], resolved: {}, trust: 3, occurred_at: false, journal: true, format: 12,
    colour: '<img data-record-probe src=x>', deep: { a: [{ b: null }, [], ''] },
  });
  const bare = f.add({}), gone = f.add({ title: 'A withdrawn note', text: 'Still here.' }, { gone: true });
  const site = f.add({}, { place: 'address', address: 'https://fixture.invalid/page' }), script = f.add({}, { place: 'address', address: 'javascript:window.__xss=3' });
  const file = f.add({}, { place: 'home', address: 'plans/pier.md', text: '# The pier' });
  const p = await newDaemonPage({ isolated: true });
  const show = async (id: string) => {
    await p.evaluate(id => window.__canvas.openView('records', { kind: 'brain', id }), id);
    await detail(p, id).waitFor();
    return { title: await detail(p, id).locator('#records-title').textContent(), body: await body(p, id), all: await detail(p, id).innerText(), link: await detail(p, id).locator('a').evaluateAll(all => all[0]?.getAttribute('href') ?? null) };
  };
  try {
    await p.goto(ORIGIN + '/'); await booted(p);
    const odd = await show(every.id), fields = await detail(p, every.id).locator('.records-fields > div').evaluateAll(all => all.map(e => [...e.children].map(c => c.textContent).join(' ')));
    check('A record shows each field that it has beside its text, as text, whatever the field holds', odd.body === 'An answer.' &&
      Object.entries(every.body).filter(([name]) => !['title', 'text', 'tags', 'format', 'of'].includes(name)).every(([name, value]) => fields.includes(`${name} ${typeof value === 'string' ? value : JSON.stringify(value)}`)) &&
      every.body.tags.every((tag: string) => odd.all.includes(tag)) && !await view(p).locator('img').count(), fields);
    const nothing = await show(bare.id);
    check('A record without any field shows its ID', nothing.title === bare.id && nothing.body === '', nothing);
    const taken = await show(gone.id);
    check('One that was taken away shows its text and says so', taken.body === 'Still here.' && /taken away/.test(taken.all), taken);
    const [web, no, held] = [await show(site.id), await show(script.id), await show(file.id)];
    check('What is no document shows where it is, a link only to the web, and the text of a file', web.link === 'https://fixture.invalid/page' && no.link === null && no.all.includes('javascript:') &&
      held.all.includes('plans/pier.md') && held.body === '# The pier' && !await detail(p, file.id).getByRole('button', { name: 'Edit the text' }).count(), [web, no, held]);

    await show(f.related.id);
    const answer = view(p).locator('#records-thread li');
    check('A record shows the answers under it with who wrote them', await answer.count() === 1 && /^Every kind of field[^]*fixture-agent[^]*An answer\.$/.test(await answer.innerText()), await answer.allInnerTexts());
    await answer.getByRole('button').click(); await detail(p, every.id).waitFor();
    check('and an answer opens, with a link to what it answers', await view(p).locator(`#records-outbound button[data-record-id="${f.related.id}"]`).count() === 1);
    await p.evaluate(() => { window.__canvas.setView('agents'); });
    check('Agents shows its lists when such a record is among them', await until(() => p.locator('#mesh-made .made-head').isVisible(), 8000) && /^1 finished$/.test(await p.locator('#finished-count').textContent() ?? '') &&
      !await p.getByText('may be missing here').filter({ visible: true }).count(), await p.locator('#v-agents').innerText());
  } finally { await p.close(); }
}));
