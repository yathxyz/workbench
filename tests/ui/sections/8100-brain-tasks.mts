import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Page, Request, Response } from 'playwright-core';
import { HIDING_REFUSAL, UNSAFE_BODY, UNSAFE_TITLE, WARNING, startBrain } from '../brain.mts';
import { H, ORIGIN, api, ctx, dpage, harnessCtl, settled } from '../daemon.mts';
import { TMP, check, section, shot, until } from '../shared.mts';

const PREFIX = '/api/brain/';
const isBrain = (url: string) => url.includes(PREFIX) || new URL(url).pathname.startsWith('/v1/');
const brain = (p: Page) => p.locator('#tk-brain');
const rows = (p: Page, col?: string) => brain(p).locator((col ? `[data-col="${col}"] ` : '') + '.tk-card .tk-t');
const row = (p: Page, title: string, col?: string) => rows(p, col).filter({ hasText: title });
const card = (p: Page, title: string) => brain(p).locator('.tk-card').filter({ has: p.getByText(title, { exact: true }) });
const editor = (p: Page) => p.locator('#tk-brain-editor');
const formMessage = (p: Page) => editor(p).locator('.tk-form-message');
const detail = (p: Page) => p.locator('#tk-brain-detail');
const field = (p: Page, name: string | RegExp) => editor(p).getByLabel(name, { exact: true });
const key = (p: Page, k: string) => p.keyboard.press(k);
const marker = (p: Page, text: string) => p.locator('#v-tasks').getByText(text, { exact: false }).first();
const save = (p: Page) => editor(p).getByRole('button', { name: 'Save', exact: true }).click();
const selected = (p: Page) => brain(p).locator('.tk-card:is(.on,[aria-selected="true"]) .tk-t').textContent();
const edit = async (p: Page, title: string) => { await card(p, title).click(); await key(p, 'e'); await editor(p).waitFor(); };
const mutate = async (p: Page, method: string, tail: string, action: () => Promise<unknown>) => {
  const [reply] = await Promise.all([p.waitForResponse(r => r.request().method() === method && r.url() === ORIGIN + PREFIX + tail), action()]);
  return reply;
};

await section('Brain Tasks', async () => {
  const token = randomBytes(32).toString('hex'), tokenFile = path.join(TMP, 'brain-token');
  const f = await startBrain(token, new URL(ORIGIN).hostname);
  const requests: Request[] = [], replies: Response[] = [], streams = new Set<Page>();
  const pages: Page[] = [];
  let enableAttempted = false, previousView: string | undefined;
  const request = (r: Request) => requests.push(r);
  const response = (r: Response) => {
    if (r.url() === ORIGIN + PREFIX + 'changes') {
      if (r.ok()) streams.add(r.request().frame().page());
    } else if (isBrain(r.url())) replies.push(r);
  };
  ctx.on('request', request); ctx.on('response', response);
  try {
    fs.writeFileSync(tokenFile, token + '\n', { mode: 0o400, flag: 'wx' });
    const before = await api(PREFIX + 'tasks');
    check('Brain Tasks: the shared harness started without any brain configuration', (await before.json()).code === 'brain_not_configured');
    async function openTasks() {
      const p = await dpage(); pages.push(p); p.setDefaultTimeout(8000);
      previousView ??= await p.evaluate(() => document.body.dataset.view);
      await p.evaluate(() => window.__canvas.setView('tasks'));
      return p;
    }
    const p = await openTasks();
    const retry = (tab: Page) => tab.getByRole('button', { name: 'Retry', exact: true });
    await marker(p, 'brain is not configured').waitFor();
    const listReply = (tab: Page) => tab.waitForResponse(r => r.request().method() === 'GET' && new URL(r.url()).pathname === PREFIX + 'tasks');
    const [notConfigured] = await Promise.all([listReply(p), retry(p).click()]);
    check('Brain Tasks: the unconfigured view offers a working retry and no capture',
      (await notConfigured.json()).code === 'brain_not_configured' && !(await p.locator('#v-tasks input:visible, #v-tasks .tk-card:visible').count()));
    enableAttempted = true;
    const on = await harnessCtl('brain ' + JSON.stringify({ url: f.url, tokenFile }));
    if (on?.event !== 'restarted' || on.what !== 'brain') throw new Error('harness did not enable brain');
    await key(p, 'r'); await row(p, f.old.title).waitFor();

    await section('N61: responsive Brain task columns', async () => {
      const viewport = p.viewportSize()!;
      async function fit(width: number) {
        await p.setViewportSize({ width, height: viewport.height });
        // A refresh replaces the cards. Resolve the live title and measure its
        // line boxes in one browser turn, after the requested resize has landed.
        const sample = await p.waitForFunction(({ id, title, width }) => {
          if (innerWidth !== width) return;
          const board = document.querySelector<HTMLElement>('#tk-brain')!;
          const e = board.querySelector(`[data-task-id="${CSS.escape(id)}"] .tk-t`);
          if (!e?.getClientRects().length || e.textContent !== title) return;
          const text = document.createRange(); text.selectNodeContents(e);
          return {
            width: document.querySelector('#v-tasks')!.clientWidth,
            columns: getComputedStyle(board).gridTemplateColumns.split(' ').length,
            wrapped: text.getClientRects().length >= 2,
            fit: [...board.querySelectorAll<HTMLElement>('.tk-col')].every(c => c.scrollWidth <= c.clientWidth + 1),
          };
        }, { width, id: f.long.id, title: f.long.title });
        return (await sample.jsonValue())!;
      }
      try {
        const wide = await fit(1500), medium = await fit(1500 - wide.width + 760), narrow = await fit(500);
        check('N61: long task titles wrap inside their columns at four, two and one column',
          wide.columns === 4 && medium.columns === 2 && narrow.columns === 1 && [wide, medium, narrow].every(s => s.fit && s.wrapped),
          { wide, medium, narrow });
      } finally { await p.setViewportSize(viewport); }
    });

    await section('Brain Tasks columns, keyboard and literal text', async () => {
      check('Brain Tasks: columns include closed tasks, with tags, priority, overdue date and actors',
        await row(p, f.old.title, 'TODO').isVisible() && await row(p, f.next.title, 'NEXT').isVisible()
        && await row(p, f.now.title, 'WAITING').isVisible() && await row(p, f.closed.title, 'DONE').isVisible()
        && (await card(p, f.old.title).locator('.over').textContent())?.includes(f.yesterday)
        && (await card(p, f.old.title).textContent())?.includes('#release')
        && await card(p, f.old.title).getByText('#A', { exact: true }).isVisible()
        && await card(p, f.old.title).getByText(/Fixture Owner/).first().isVisible()
        && await card(p, f.old.title).getByText(/Fixture Agent/).first().isVisible());
      const ref = `task:${f.old.number}`;
      await card(p, f.old.title).getByRole('button', { name: ref, exact: true }).click();
      check('Brain Tasks: the card and detail show the exact timestamp reference',
        (await detail(p).locator('.tk-detail-meta').textContent())?.startsWith(ref + ' · '));
      await key(p, 'Escape'); await detail(p).waitFor({ state: 'hidden' });
      await card(p, f.old.title).click();
      await key(p, 'j'); const down = await selected(p);
      await key(p, 'ArrowUp'); const back = await selected(p);
      await key(p, 'ArrowDown'); const arrow = await selected(p);
      await key(p, 'k');
      check('Brain Tasks: j/k and arrow keys move selection without opening a task',
        down !== f.old.title && back === f.old.title && arrow === down && await selected(p) === f.old.title);
      // The change feed can put the card in NEXT before PATCH returns and its
      // authoritative reread finishes. That snapshot is not write readiness.
      const release = Promise.withResolvers<void>();
      await p.route(ORIGIN + PREFIX + 'tasks/' + f.old.id, async route => {
        const reply = await route.fetch();
        await release.promise; await route.fulfill({ response: reply });
      }, { times: 1 });
      const forward = await mutate(p, 'PATCH', 'tasks/' + f.old.id, async () => {
        try {
          await key(p, 't');
          await row(p, f.old.title, 'NEXT').waitFor();
          check('Brain Tasks indicates an outstanding save even after the feed moves the card',
            await brain(p).getAttribute('aria-busy') === 'true');
        } finally { release.resolve(); }
      });
      await p.locator('#tk-brain[aria-busy="false"]').waitFor();
      const backward = await mutate(p, 'PATCH', 'tasks/' + f.old.id, () => key(p, 'Shift+T'));
      await row(p, f.old.title, 'TODO').waitFor();
      await p.locator('#tk-brain[aria-busy="false"]').waitFor();
      check('Brain Tasks: t/T move forward and back using brain writes', forward.ok() && backward.ok());
      await card(p, UNSAFE_TITLE).click(); await key(p, 'Enter'); await detail(p).waitFor();
      check('Brain Tasks: task title and multiline body stay literal in card and Enter detail',
        await rows(p).filter({ hasText: UNSAFE_TITLE }).textContent() === UNSAFE_TITLE
        && (await detail(p).textContent())?.includes(UNSAFE_BODY)
        && await p.locator('[data-brain-probe]').count() === 0);
      await key(p, 'Escape'); await detail(p).waitFor({ state: 'hidden' });
    });

    await section('Brain Tasks agenda and filters', async () => {
      await key(p, 'a'); await row(p, f.now.title, 'today').waitFor();
      check('Brain Tasks: a shows overdue, today, coming and undated next buckets without projected or closed tasks',
        await row(p, f.old.title, 'overdue').isVisible() && await row(p, f.upcoming.title, 'coming').isVisible()
        && await row(p, f.next.title, 'next').isVisible() && await row(p, f.now.title, 'today').count() === 1
        && await card(p, f.now.title).getByText('Due and scheduled', { exact: true }).isVisible()
        && await row(p, f.closed.title).count() === 0 && f.log.some(r => r.path === '/v1/agenda' && !r.query.has('projections')));
      await shot(p, 'brain-agenda');
      await key(p, '/'); const filter = p.locator('#tk-brain-filter'); await filter.waitFor();
      await filter.getByLabel('Search', { exact: true }).fill(f.Q);
      await filter.getByLabel('Tag', { exact: true }).fill('release');
      await filter.getByLabel('State', { exact: true }).selectOption('open');
      await filter.getByRole('button', { name: 'Apply', exact: true }).click();
      const expected = [f.old.title, f.now.title].sort();
      const matches = async () => JSON.stringify((await rows(p).allTextContents()).sort()) === JSON.stringify(expected);
      check('Brain Tasks: agenda intersects stored occurrences with the exact Brain query, tag and state',
        await until(matches) && await row(p, f.old.title, 'overdue').isVisible() && await row(p, f.now.title, 'today').isVisible()
        && f.log.some(r => r.path === '/v1/tasks' && r.query.get('q') === f.Q && r.query.get('tag') === 'release' && r.query.get('state') === 'open')
        && f.log.some(r => r.path === '/v1/agenda' && r.query.get('tag') === 'release'));
      await key(p, 'a'); await row(p, f.old.title, 'TODO').waitFor();
      check('Brain Tasks: the exact same filter applies in Columns', await until(matches));
      await key(p, '/'); await filter.getByRole('button', { name: 'Clear filters' }).click();
      await row(p, f.closed.title, 'DONE').waitFor();
      await key(p, 'a'); await row(p, f.now.title, 'today').waitFor();
      const target = (id: string) => p.evaluate(id => window.__canvas.openView('tasks', { kind: 'brain', id }), id);
      await target(f.closed.id);
      check('Opening a Brain id outside the agenda selects the actual closed task',
        await selected(p) === f.closed.title && await detail(p).getByRole('heading', { name: f.closed.title }).isVisible());
      await target(f.next.id);
      check('A second Brain target updates the open detail and its exact task reference',
        await selected(p) === f.next.title && (await detail(p).locator('.tk-detail-meta').innerText()).startsWith('task:' + f.next.number + ' · '));
      await key(p, 'Escape'); await detail(p).waitFor({ state: 'hidden' });
    });

    const q = await openTasks();
    await row(q, f.old.title).waitFor();
    // A board hash update can navigate the same document; only a new document is a reload.
    const documentStarts = () => Promise.all([p, q].map(tab => tab.evaluate(() => performance.timeOrigin)));
    await section('Brain Tasks two browser streams share one long poll', async () => {
      const attached = await until(() => f.activePolls() === 1 && streams.has(p) && streams.has(q));
      const feed = f.log.filter(r => r.path === '/v1/changes');
      check('Brain Tasks: two browser streams share one upstream kind=task wait poll with the opaque cursor',
        attached && f.maxPolls() === 1 && feed[0]?.query.get('after') === 'now'
        && feed[1]?.query.get('after') === '9007199254740993' && Number(feed[1]?.query.get('wait')) > 0,
        feed.map(r => r.query.toString()));
      const docs = await documentStarts();
      f.external(f.next.id, 'Changed externally in both tabs');
      check('Brain Tasks: one external change refreshes both tabs without reload',
        await until(async () => await row(p, f.next.title, 'NEXT').isVisible() && await row(q, f.next.title, 'NEXT').isVisible())
        && f.maxPolls() === 1 && (await documentStarts()).every((start, i) => start === docs[i]));
    });

    await section('Brain Tasks keyboard capture and field editing', async () => {
      await key(p, 'n'); const quick = p.locator('#tk-brain-quick');
      check('Brain Tasks: n focuses quick capture', await quick.evaluate(e => e === document.activeElement));
      const title = 'Capture café';
      await quick.fill(`${title} -- #Release due:${f.tomorrow} scheduled:${f.today}`);
      const added = await mutate(p, 'POST', 'tasks', () => quick.press('Enter'));
      const capture = f.writes.at(-1), first = capture?.body;
      await row(p, title, 'TODO').waitFor();
      check('Brain Tasks: explicit quick-capture suffix sets dates and tags with a UTF-8 sized upstream body',
        added.ok() && capture && first?.title === title && first.due === f.tomorrow && first.scheduled === f.today
        && capture.bytes > JSON.stringify(first).length
        && Array.isArray(first.tags) && first.tags.join().toLowerCase() === 'release' && await until(() => row(q, title).isVisible()));
      const made = [...f.tasks.values()].find(t => t.title === title)!;
      await edit(p, title);
      check('Brain Tasks: the editor shows the created task’s timestamp reference',
        await editor(p).getByRole('heading', { name: `Edit task:${made.number}`, exact: true }).isVisible());
      await field(p, 'Title').fill('Edited café'); await field(p, 'Body').fill('Edited body\nSecond line.');
      await field(p, 'State').selectOption('waiting'); await field(p, 'Priority').selectOption('C');
      await field(p, 'Scheduled').fill(''); await field(p, 'Deadline').fill(f.today + 'T13:00');
      await field(p, 'Add tags').fill('done-later, review'); await field(p, 'Remove tags').fill('release');
      const edited = await mutate(p, 'PATCH', 'tasks/' + made.id, () => save(p));
      await row(p, 'Edited café', 'WAITING').waitFor();
      const submitted = f.writes.at(-1)?.body;
      check('Brain Tasks: e edits title/body/state/priority, sets a timed deadline, clears scheduled and changes tags with expect_revision',
        edited.ok() && submitted?.expect_revision === 1 && submitted.scheduled === null && made.props.due === f.today + 'T13:00'
        && made.body === 'Edited body\nSecond line.' && made.props.priority === 'C' && made.props.scheduled === undefined
        && made.tags.join() === 'done-later,review' && await until(() => row(q, 'Edited café', 'WAITING').isVisible()));
      await card(p, 'Edited café').click(); await key(p, 'Shift+N'); await editor(p).waitFor();
      const ambiguous = 'Literal #review due:tomorrow';
      await field(p, 'Title').fill(ambiguous); await field(p, 'Body').fill('Capture with explicit fields.');
      await field(p, 'Tags').fill('field-added');
      const fieldsResult = await mutate(p, 'POST', 'tasks', () => save(p));
      await row(p, ambiguous).waitFor();
      const fromFields = f.writes.at(-1)?.body;
      check('Brain Tasks: N opens full capture fields and keeps tag-like title prose literal', fieldsResult.ok()
        && fromFields?.title === ambiguous && fromFields.body === 'Capture with explicit fields.' && Array.isArray(fromFields.tags) && fromFields.tags.join() === 'field-added');
      await editor(p).waitFor({ state: 'hidden' });
      await card(p, ambiguous).click(); await key(p, 'n');
      const malformed = 'Ambiguous dates -- due:' + f.today + ' due:' + f.tomorrow;
      const writes = f.writes.length;
      await quick.fill(malformed); await quick.press('Enter'); await editor(p).waitFor();
      check('Brain Tasks: an ambiguous quick-capture suffix opens fields without guessing or writing',
        await field(p, 'Title').inputValue() === malformed && f.writes.length === writes);
      await key(p, 'Escape'); await editor(p).waitFor({ state: 'hidden' }); await key(p, 'Escape');
    });

    await section('Brain Tasks preserves a stored priority outside A/B/C', async () => {
      const task = f.upcoming, priority = task.props.priority;
      await edit(p, task.title);
      check('Brain Tasks: the editor shows the exact stored priority', await field(p, 'Priority').inputValue() === priority);
      await field(p, 'Body').fill('An unrelated edit.');
      const saveBody = await mutate(p, 'PATCH', 'tasks/' + task.id, () => save(p));
      await editor(p).waitFor({ state: 'hidden' });
      check('Brain Tasks: saving another field does not rewrite the stored priority', saveBody.ok()
        && !('priority' in f.writes.at(-1)!.body) && task.props.priority === priority && task.body === 'An unrelated edit.');
      await edit(p, task.title);
      await field(p, 'Priority').selectOption('');
      const clearPriority = await mutate(p, 'PATCH', 'tasks/' + task.id, () => save(p));
      await editor(p).waitFor({ state: 'hidden' });
      check('Brain Tasks: choosing None explicitly clears an unknown stored priority', clearPriority.ok()
        && f.writes.at(-1)?.body.priority === null && task.props.priority === undefined);
    });

    await section('Brain Tasks errors return to the authoritative task', async () => {
      await edit(p, f.old.title);
      const staleRevision = f.old.revision;
      await field(p, 'Title').fill('This stale title must not appear');
      await field(p, 'Body').fill('Keep this draft body too.');
      f.external(f.old.id, 'Latest truth from another editor');
      await row(q, f.old.title).waitFor();
      check('Brain Tasks: outside updates do not overwrite an open editor', await field(p, 'Title').inputValue() === 'This stale title must not appear');
      const stale = await mutate(p, 'PATCH', 'tasks/' + f.old.id, () => save(p));
      await row(p, f.old.title, 'TODO').waitFor();
      const conflict = `${f.CONFLICT} ${f.old.revision}`;
      check('Brain Tasks: stale PATCH shows brain’s exact 409 on the authoritative card', stale.status() === 409
        && f.writes.at(-1)?.body.expect_revision === staleRevision
        && (await stale.json()).error === conflict && await until(() => card(p, f.old.title).getByText(conflict, { exact: true }).isVisible())
        && await row(p, 'This stale title must not appear').count() === 0);
      await formMessage(p).waitFor();
      check('Brain Tasks: a stale save keeps the draft and shows the exact conflict in the form',
        await formMessage(p).textContent() === conflict && await field(p, 'Title').inputValue() === 'This stale title must not appear'
        && await field(p, 'Body').inputValue() === 'Keep this draft body too.');
      await key(p, 'Escape'); await editor(p).waitFor({ state: 'hidden' });
      await edit(p, f.old.title); await field(p, 'Remove tags').fill('restricted'); await field(p, 'Title').fill('Refused update');
      const refused = await mutate(p, 'PATCH', 'tasks/' + f.old.id, () => save(p));
      check('Brain Tasks: the hiding-tag refusal stays on the unchanged card in brain’s own words', refused.status() === 403
        && (await refused.json()).error === HIDING_REFUSAL && await until(() => card(p, f.old.title).getByText(HIDING_REFUSAL, { exact: true }).isVisible())
        && f.old.tags.includes('restricted') && await row(p, 'Refused update').count() === 0);
      await formMessage(p).waitFor();
      check('Brain Tasks: a refusal keeps the proposed title and tags in the form',
        await formMessage(p).textContent() === HIDING_REFUSAL && await field(p, 'Title').inputValue() === 'Refused update'
        && await field(p, 'Remove tags').inputValue() === 'restricted');
      await key(p, 'Escape'); await editor(p).waitFor({ state: 'hidden' });
    });

    await section('Brain Tasks repeat write quirks', async () => {
      await edit(p, f.ended.title); await field(p, 'State').selectOption('done'); await save(p);
      await row(p, f.ended.title, 'DONE').waitFor();
      await editor(p).waitFor({ state: 'hidden' });
      check('Brain Tasks: final published date stays Done and reports date list ended',
        f.ended.props.scheduled === f.today && f.ended.body === '- [x] last step' && await until(() => marker(p, 'date list ended').isVisible()));
      await edit(p, f.repeated.title); await field(p, 'State').selectOption('done'); await save(p);
      await editor(p).waitFor({ state: 'hidden' });
      check('Brain Tasks: repeat completion reopens from brain truth and shows the checklist source warning',
        await until(() => marker(p, WARNING).isVisible()) && await row(p, f.repeated.title, 'TODO').isVisible()
        && !await row(p, f.repeated.title, 'DONE').isVisible() && f.repeated.props.state === 'todo' && f.repeated.props.scheduled === f.tomorrow);
      await card(p, f.repeated.title).click(); await key(p, 'Enter'); await detail(p).waitFor();
      check('Brain Tasks: reopened task shows the unticked body returned by brain', (await detail(p).textContent())?.includes('- [ ] same step'));
      await key(p, 'Escape');
    });

    await section('Brain Tasks same-origin routes and browser credential boundary', async () => {
      const source = await (await api('/')).text();
      const brainRequests = requests.filter(r => isBrain(r.url()) || r.url().startsWith(f.url));
      const safeRequest = async (r: Request) => {
        const headers = await r.allHeaders();
        return r.url().startsWith(ORIGIN + PREFIX) && !headers.authorization && !headers['x-token']
          && !JSON.stringify([r.url(), headers, r.postData()]).includes(token);
      };
      check('Brain Tasks: browser asks only same-origin routes and never receives or sends the upstream token',
        brainRequests.length > 0 && (await Promise.all(brainRequests.map(safeRequest))).every(Boolean)
        && !(source + await p.locator('html').innerHTML() + await q.locator('html').innerHTML()).includes(token)
        && (await Promise.all(replies.map(async r => !((await r.text()) + JSON.stringify(await r.allHeaders())).includes(token)))).every(Boolean));
      const before = f.log.filter(r => r.method !== 'GET').length;
      const post = (body: object) => api(PREFIX + 'tasks', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      // Cross the limit on the last byte so Caddy can finish writing the upstream request before the 413.
      const oversized = { title: 'Oversize body', body: '' };
      oversized.body = 'x'.repeat((1 << 20) + 1 - JSON.stringify(oversized).length);
      const [unknown, large, outside] = await Promise.all([post({ title: 'Unknown field', props: { private: 'not a named field' } }),
        post(oversized), api(PREFIX + 'whoami')]);
      check('Brain Tasks: unlisted route, unknown mutation field and oversized body stop at Workbench',
        outside.status === 404 && unknown.status === 400 && large.status === 413 && f.log.filter(r => r.method !== 'GET').length === before
        && !f.log.some(r => r.path === '/v1/whoami'), [outside.status, unknown.status, large.status]);
      const redact = await post({ title: 'Credential refusal probe' });
      const webLog = fs.readFileSync(path.resolve(H.stateDir, '../../web.log'), 'utf8');
      const error = (await redact.json()).error;
      check('Brain Tasks: even a Brain error that repeats credentials keeps the token out of the response and web log',
        redact.status === 400 && typeof error === 'string' && error.includes('fixture refused credential') && !error.includes(token) && !webLog.includes(token));
    });

    await section('Brain Tasks outage and recovery', async () => {
      const docs = await documentStarts(), starts = () => f.log.filter(r => r.path === '/v1/changes' && r.query.get('after') === 'now').length;
      if (!await until(() => f.activePolls() === 1)) throw new Error('no upstream long poll to interrupt');
      const task = f.upcoming, draft = 'Keep a draft across network failure';
      await edit(p, task.title); await field(p, 'Title').fill(draft);
      await p.route(ORIGIN + PREFIX + 'tasks/' + task.id, route => route.abort(), { times: 1 });
      await save(p); await formMessage(p).waitFor();
      check('Brain Tasks: a network failure keeps the typed edit and explains it in the editor',
        (await formMessage(p).textContent())?.includes('Could not reach brain') && await field(p, 'Title').inputValue() === draft
        && task.title !== draft);
      const startsBefore = starts();
      f.setAvailable(false);
      const status = () => Promise.all([p, q].map(tab => tab.locator('#tk-status').textContent()));
      const outage = await until(async () => await retry(p).isVisible() && await retry(q).isVisible(), 12000);
      const messages = await status();
      check('Brain Tasks: an outage shows a retry in both tabs instead of task data or capture',
        outage && messages.every(m => m?.includes('brain is unavailable')) && !await brain(p).isVisible()
        && !(await q.locator('#v-tasks input:visible, #v-tasks .tk-card:visible').count()), messages);
      const [unreachable] = await Promise.all([listReply(q), retry(q).click()]);
      check('Brain Tasks: retry re-reads the source during an outage', !unreachable.ok() && await retry(q).isVisible());
      const attempts = requests.filter(r => r.method() === 'PATCH').length;
      await save(p);
      check('Brain Tasks: submitting offline explains that no request was sent and keeps the draft',
        await until(async () => (await formMessage(p).textContent())?.includes('Nothing was sent.'))
        && await field(p, 'Title').inputValue() === draft && requests.filter(r => r.method() === 'PATCH').length === attempts);
      f.external(f.now.id, 'Recovered release notes'); f.setAvailable(true);
      const restored = await until(async () => await row(p, f.now.title, 'WAITING').isVisible() && await row(q, f.now.title, 'WAITING').isVisible(), 35000);
      const sameDocuments = (await documentStarts()).every((start, i) => start === docs[i]), feedStarts = starts();
      check('Brain Tasks: the original tabs recover without reloading and refetch a saved change from the outage',
        restored && sameDocuments && feedStarts === startsBefore, { restored: !!restored, sameDocuments, feedStarts, startsBefore, status: await status() });
      const saved = await mutate(p, 'PATCH', 'tasks/' + task.id, () => save(p));
      await editor(p).waitFor({ state: 'hidden' });
      check('Brain Tasks: the unchanged draft saves and closes after recovery', saved.ok() && task.title === draft);
      const [refresh] = await Promise.all([listReply(p), key(p, 'r')]);
      check('Brain Tasks: r explicitly reloads Brain tasks', refresh.ok());
    });
    await section('Brain Tasks stops paging when brain repeats the first page', async () => {
      const before = f.log.length, status = p.locator('#tk-status');
      const offsets = () => f.log.slice(before).filter(r => r.path === '/v1/tasks').map(r => r.query.get('offset'));
      f.repeatTaskPage(true);
      try {
        await key(p, 'r');
        const truncated = await until(async () => (await status.textContent())?.includes('Task list cut short'));
        check('Brain Tasks: a duplicate page stops pagination, keeps the unique rows and reports a partial list',
          truncated && offsets().includes('100') && !offsets().includes('200') && await rows(p).count() === 100
          && await row(p, f.old.title, 'TODO').isVisible(), offsets());
      } finally { f.repeatTaskPage(false); }
      await key(p, 'r');
      check('Brain Tasks: a complete refresh clears the partial-list notice',
        await until(async () => !(await status.textContent())?.includes('Task list cut short') && await rows(p).count() === f.tasks.size));
    });
    check('Brain Tasks: fixture received only the documented workbench subset', !f.misses.length, f.misses);
  } finally {
    ctx.off('request', request); ctx.off('response', response);
    try {
      for (const p of pages.slice(1)) await p.close();
      if (pages[0]) {
        try {
          if (previousView) { await pages[0].evaluate(v => window.__canvas.setView(v), previousView); await settled(pages[0]); }
        } finally { await pages[0].close(); }
      }
    } finally {
      try {
        if (enableAttempted) {
          const off = await harnessCtl('brain off');
          check('Brain Tasks: the harness returns to its unconfigured state', off?.event === 'restarted' && off.what === 'brain'
            && (await (await api(PREFIX + 'tasks')).json()).code === 'brain_not_configured');
        }
      } finally { await f.close(); fs.rmSync(tokenFile, { force: true }); }
    }
  }
});
