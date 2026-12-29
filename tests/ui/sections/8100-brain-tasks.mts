import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Page, Request, Response } from 'playwright-core';
import { CONFLICT, HIDING_REFUSAL, PRIVATE, TASK_LIST, UNSAFE_BODY, UNSAFE_TITLE, short, startBrain, type Doc } from '../brain.mts';
import { H, ORIGIN, api, ctx, dpage, harnessCtl, tidied } from '../daemon.mts';
import { TMP, check, section, shot, until } from '../shared.mts';

const PREFIX = '/api/brain/', SAVE = ORIGIN + PREFIX + 'save';
const isSave = (r: Request) => r.method() === 'POST' && r.url() === SAVE;
const name = (d: Doc): string => d.body.title;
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
// On the title: the middle of a card with a refusal on it is the button that opens it.
const edit = async (p: Page, title: string) => { await card(p, title).locator('.tk-t').click(); await key(p, 'e'); await editor(p).waitFor(); };
const mutate = async (p: Page, action: () => Promise<unknown>) => {
  const [reply] = await Promise.all([p.waitForResponse(r => isSave(r.request())), action()]);
  return reply;
};

await section('second-brain Tasks', async () => {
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
    const before = await api(PREFIX + 'find');
    check('second-brain Tasks: the shared harness started without any brain configuration', (await before.json()).code === 'brain_not_configured');
    async function openTasks() {
      const p = await dpage(); pages.push(p);
      previousView ??= await p.evaluate(() => document.body.dataset.view);
      await p.evaluate(() => window.__canvas.setView('tasks'));
      return p;
    }
    const p = await openTasks();
    const retry = (tab: Page) => tab.getByRole('button', { name: 'Retry', exact: true });
    await marker(p, 'second-brain is not configured').waitFor();
    const listReply = (tab: Page) => tab.waitForResponse(TASK_LIST);
    const [notConfigured] = await Promise.all([listReply(p), retry(p).click()]);
    check('second-brain Tasks: the unconfigured view offers a working retry and no capture',
      (await notConfigured.json()).code === 'brain_not_configured' && !(await p.locator('#v-tasks input:visible, #v-tasks .tk-card:visible').count()));
    enableAttempted = true;
    const begun = Math.max(...[...f.docs.values()].map(d => d.moved));
    const on = await harnessCtl('brain ' + JSON.stringify({ url: f.url, tokenFile }));
    if (on?.event !== 'restarted' || on.what !== 'brain') throw new Error('harness did not enable brain');
    await key(p, 'r'); await row(p, name(f.old)).waitFor();

    await section('N61: responsive second-brain task columns', async () => {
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
        }, { width, id: f.long.id, title: name(f.long) });
        return (await sample.jsonValue())!;
      }
      try {
        const wide = await fit(1500), medium = await fit(1500 - wide.width + 760), narrow = await fit(500);
        check('N61: long task titles wrap inside their columns at four, two and one column',
          wide.columns === 4 && medium.columns === 2 && narrow.columns === 1 && [wide, medium, narrow].every(s => s.fit && s.wrapped),
          { wide, medium, narrow });
      } finally { await p.setViewportSize(viewport); }
    });

    await section('second-brain Tasks columns, keyboard and literal text', async () => {
      check('second-brain Tasks: columns include closed tasks, with tags, priority, overdue date, writer and what a task waits for',
        await row(p, name(f.old), 'TODO').isVisible() && await row(p, name(f.next), 'NEXT').isVisible()
        && await row(p, name(f.now), 'WAITING').isVisible() && await row(p, name(f.closed), 'DONE').isVisible()
        && (await card(p, name(f.old)).locator('.over').textContent())?.includes(f.yesterday)
        && (await card(p, name(f.old)).textContent())?.includes('#release')
        && await card(p, name(f.old)).getByText('#A', { exact: true }).isVisible()
        && await card(p, name(f.old)).getByText('By: fixture-agent', { exact: true }).isVisible()
        && await card(p, name(f.now)).getByText('Waits for: the printer', { exact: true }).isVisible());
      const ref: string = f.old.body.names[0];
      await card(p, name(f.old)).getByRole('button', { name: ref, exact: true }).click();
      check('second-brain Tasks: the card and detail show the name that an older task has as its reference',
        (await detail(p).locator('.tk-detail-meta').textContent())?.startsWith(ref + ' · '));
      await key(p, 'Escape'); await detail(p).waitFor({ state: 'hidden' });
      await card(p, name(f.old)).click();
      await key(p, 'j'); const down = await selected(p);
      await key(p, 'ArrowUp'); const back = await selected(p);
      await key(p, 'ArrowDown'); const arrow = await selected(p);
      await key(p, 'k');
      check('second-brain Tasks: j/k and arrow keys move selection without opening a task',
        down !== name(f.old) && back === name(f.old) && arrow === down && await selected(p) === name(f.old));
      // The change feed can put the card in NEXT before the save returns and its
      // authoritative reread finishes. That snapshot is not write readiness.
      const release = Promise.withResolvers<void>();
      await p.route(SAVE, async route => {
        const reply = await route.fetch();
        await release.promise; await route.fulfill({ response: reply });
      }, { times: 1 });
      const forward = await mutate(p, async () => {
        try {
          await key(p, 't');
          await row(p, name(f.old), 'NEXT').waitFor();
          check('second-brain Tasks indicates an outstanding save even after the feed moves the card',
            await brain(p).getAttribute('aria-busy') === 'true');
        } finally { release.resolve(); }
      });
      await p.locator('#tk-brain[aria-busy="false"]').waitFor();
      const backward = await mutate(p, () => key(p, 'Shift+T'));
      await row(p, name(f.old), 'TODO').waitFor();
      await p.locator('#tk-brain[aria-busy="false"]').waitFor();
      check('second-brain Tasks: t/T move forward and back using brain writes', forward.ok() && backward.ok());
      await card(p, UNSAFE_TITLE).click(); await key(p, 'Enter'); await detail(p).waitFor();
      check('second-brain Tasks: task title and multiline body stay literal in card and Enter detail',
        await rows(p).filter({ hasText: UNSAFE_TITLE }).textContent() === UNSAFE_TITLE
        && (await detail(p).textContent())?.includes(UNSAFE_BODY)
        && await p.locator('[data-brain-probe]').count() === 0);
      await key(p, 'Escape'); await detail(p).waitFor({ state: 'hidden' });
    });

    await section('second-brain Tasks agenda and filters', async () => {
      await key(p, 'a'); await row(p, name(f.now), 'today').waitFor();
      check('second-brain Tasks: a shows overdue, today, coming and undated next buckets without closed tasks',
        await row(p, name(f.old), 'overdue').isVisible() && await row(p, name(f.upcoming), 'coming').isVisible()
        && await row(p, name(f.next), 'next').isVisible() && await row(p, name(f.now), 'today').count() === 1
        && await card(p, name(f.now)).getByText('Due and scheduled', { exact: true }).isVisible()
        && await row(p, name(f.closed)).count() === 0);
      await shot(p, 'brain-agenda');
      await key(p, '/'); const filter = p.locator('#tk-brain-filter'); await filter.waitFor();
      await filter.getByLabel('Search', { exact: true }).fill('"release notes" -tag:hidden');
      await filter.getByLabel('Tag', { exact: true }).fill('release');
      await filter.getByLabel('State', { exact: true }).selectOption('open');
      await filter.getByRole('button', { name: 'Apply', exact: true }).click();
      const expected = [name(f.old), name(f.now)].sort();
      const matches = async () => JSON.stringify((await rows(p).allTextContents()).sort()) === JSON.stringify(expected);
      check('second-brain Tasks: agenda applies the words, both tags and the state',
        await until(matches) && await row(p, name(f.old), 'overdue').isVisible() && await row(p, name(f.now), 'today').isVisible()
        && f.log.some(r => r.path === '/v1/find' && r.query.get('words') === '"release notes"' && r.query.getAll('tag').join() === 'issue,-hidden,release'));
      await key(p, 'a'); await row(p, name(f.old), 'TODO').waitFor();
      check('second-brain Tasks: the exact same filter applies in Columns', await until(matches));
      await key(p, '/'); await filter.getByRole('button', { name: 'Clear filters' }).click();
      await row(p, name(f.closed), 'DONE').waitFor();
      await key(p, 'a'); await row(p, name(f.now), 'today').waitFor();
      const target = (id: string) => p.evaluate(id => window.__canvas.openView('tasks', { kind: 'brain', id }), id);
      await target(f.closed.id);
      check('Opening a second-brain id outside the agenda selects the actual closed task',
        await selected(p) === name(f.closed) && await detail(p).getByRole('heading', { name: name(f.closed) }).isVisible());
      await target(f.next.id);
      check('A second second-brain target updates the open detail and its reference, the end of the ID of a task without such a name',
        await selected(p) === name(f.next) && (await detail(p).locator('.tk-detail-meta').innerText()).startsWith(short(f.next) + ' · '));
      await key(p, 'Escape'); await detail(p).waitFor({ state: 'hidden' });
    });

    const q = await openTasks();
    await row(q, name(f.old)).waitFor();
    // A board hash update can navigate the same document; only a new document is a reload.
    const documentStarts = () => Promise.all([p, q].map(tab => tab.evaluate(() => performance.timeOrigin)));
    await section('second-brain Tasks two browser streams share one long poll', async () => {
      const attached = await until(() => f.activePolls() === 1 && streams.has(p) && streams.has(q));
      const feed = f.log.filter(r => r.path === '/v1/changes');
      check('second-brain Tasks: two browser streams share one upstream wait poll, which goes on from where the service stood',
        attached && f.maxPolls() === 1 && feed[0]?.query.get('since') === 'now'
        && feed[1]?.query.get('since') === String(begun) && Number(feed[1]?.query.get('wait')) > 0,
        feed.map(r => r.query.toString()));
      const docs = await documentStarts();
      f.edit(f.next.id, { title: 'Changed externally in both tabs' });
      check('second-brain Tasks: one external change refreshes both tabs without reload',
        await until(async () => await row(p, name(f.next), 'NEXT').isVisible() && await row(q, name(f.next), 'NEXT').isVisible())
        && f.maxPolls() === 1 && (await documentStarts()).every((start, i) => start === docs[i]));
      f.edit(f.next.id, { tags: null });
      check('second-brain Tasks: a record that is no task any more leaves both tabs',
        await until(async () => !(await row(p, name(f.next)).count() + await row(q, name(f.next)).count())));
    });

    await section('second-brain Tasks keyboard capture and field editing', async () => {
      await key(p, 'n'); const quick = p.locator('#tk-brain-quick');
      check('second-brain Tasks: n focuses quick capture', await quick.evaluate(e => e === document.activeElement));
      const title = 'Capture café';
      await quick.fill(`${title} -- #Release due:${f.tomorrow} scheduled:${f.today}`);
      const added = await mutate(p, () => quick.press('Enter'));
      const capture = f.saves.at(-1), first = capture?.save.body;
      await row(p, title, 'TODO').waitFor();
      check('second-brain Tasks: explicit quick-capture suffix sets dates and tags with a UTF-8 sized upstream body',
        added.ok() && capture && first?.title === title && first.due === f.tomorrow && first.scheduled === f.today
        && capture.bytes > JSON.stringify(capture.save).length && first.tags.join() === 'issue,Release' && await until(() => row(q, title).isVisible()));
      const made = [...f.docs.values()].find(d => name(d) === title)!, base = made.change;
      await edit(p, title);
      check('second-brain Tasks: the editor shows the created task’s reference',
        await editor(p).getByRole('heading', { name: `Edit ${short(made)}`, exact: true }).isVisible());
      await field(p, 'Title').fill('Edited café'); await field(p, 'Body').fill('Edited body\nSecond line.');
      await field(p, 'State').selectOption('waiting'); await field(p, 'Priority').selectOption('C');
      await field(p, 'Scheduled').fill(''); await field(p, 'Deadline').fill(f.today + 'T13:00');
      await field(p, 'Add tags').fill('done-later, review'); await field(p, 'Remove tags').fill('Release');
      const edited = await mutate(p, () => save(p));
      await row(p, 'Edited café', 'WAITING').waitFor();
      const submitted = f.saves.at(-1)?.save;
      check('second-brain Tasks: e edits title/body/state/priority, sets a timed deadline, clears scheduled and changes tags, on top of what it showed',
        edited.ok() && submitted?.base === base && submitted.set.scheduled === null && made.body.due === f.today + 'T13:00'
        && made.body.text === 'Edited body\nSecond line.' && made.body.priority === 'C' && !('scheduled' in made.body)
        && made.body.tags.join() === 'done-later,issue,review' && await until(() => row(q, 'Edited café', 'WAITING').isVisible()));
      await card(p, 'Edited café').click();
      await mutate(p, () => key(p, 't')); await row(p, 'Edited café', 'DONE').waitFor();
      await p.locator('#tk-brain[aria-busy="false"]').waitFor();
      const ended = made.body.resolved;
      await mutate(p, () => key(p, 'Shift+T')); await row(p, 'Edited café', 'WAITING').waitFor();
      check('second-brain Tasks: a task that is done says since when, and one taken up again does not',
        Math.abs(Date.now() - Date.parse(ended)) < 600000 && made.body.state === 'waiting' && !('resolved' in made.body), ended);
      await p.locator('#tk-brain[aria-busy="false"]').waitFor();
      await edit(p, 'Edited café');
      const sent = f.saves.length, day = `${f.today.slice(0, 5)}02-30`;
      await field(p, 'Scheduled').fill(day); await save(p);
      check('second-brain Tasks: a date that is none is not sent, and the form says so', await until(async () => (await formMessage(p).textContent())?.startsWith(day + ' is not a date.'))
        && await field(p, 'Scheduled').inputValue() === day && f.saves.length === sent);
      await key(p, 'Escape'); await editor(p).waitFor({ state: 'hidden' });
      await key(p, 'Shift+N'); await editor(p).waitFor();
      const ambiguous = 'Literal #review due:tomorrow';
      await field(p, 'Title').fill(ambiguous); await field(p, 'Body').fill('Capture with explicit fields.');
      await field(p, 'Tags').fill('field-added');
      const fieldsResult = await mutate(p, () => save(p));
      await row(p, ambiguous).waitFor();
      const fromFields = f.saves.at(-1)?.save.body;
      check('second-brain Tasks: N opens full capture fields and keeps tag-like title prose literal', fieldsResult.ok()
        && fromFields?.title === ambiguous && fromFields.text === 'Capture with explicit fields.' && fromFields.tags.join() === 'issue,field-added');
      await editor(p).waitFor({ state: 'hidden' });
      await card(p, ambiguous).click(); await key(p, 'n');
      await p.route(SAVE, async route => { await route.fetch(); await route.abort(); }, { times: 1 });
      await quick.fill('Sent twice'); await quick.press('Enter');
      await row(p, 'Sent twice').waitFor(); await p.locator('#tk-brain[aria-busy="false"]').waitFor();
      const kept = await quick.inputValue(), again = await mutate(p, () => quick.press('Enter'));
      check('second-brain Tasks: a new task whose answer was lost stays in the field, and sent again it is there once', kept === 'Sent twice' && again.ok()
        && [...f.docs.values()].filter(d => name(d) === 'Sent twice').length === 1 && await until(async () => !await quick.inputValue()));
      const malformed = 'Ambiguous dates -- due:' + f.today + ' due:' + f.tomorrow;
      const writes = f.saves.length;
      await quick.fill(malformed); await quick.press('Enter'); await editor(p).waitFor();
      check('second-brain Tasks: an ambiguous quick-capture suffix opens fields without guessing or writing',
        await field(p, 'Title').inputValue() === malformed && f.saves.length === writes);
      await key(p, 'Escape'); await editor(p).waitFor({ state: 'hidden' }); await key(p, 'Escape');
    });

    await section('second-brain Tasks preserves a stored priority outside A/B/C', async () => {
      const task = f.upcoming, priority = task.body.priority;
      await edit(p, name(task));
      check('second-brain Tasks: the editor shows the exact stored priority', await field(p, 'Priority').inputValue() === priority);
      await field(p, 'Body').fill('An unrelated edit.');
      const saveBody = await mutate(p, () => save(p));
      await editor(p).waitFor({ state: 'hidden' });
      check('second-brain Tasks: saving another field does not rewrite the stored priority', saveBody.ok()
        && !('priority' in f.saves.at(-1)!.save.set) && task.body.priority === priority && task.body.text === 'An unrelated edit.');
      await edit(p, name(task));
      await field(p, 'Priority').selectOption('');
      const clearPriority = await mutate(p, () => save(p));
      await editor(p).waitFor({ state: 'hidden' });
      check('second-brain Tasks: choosing None explicitly clears an unknown stored priority', clearPriority.ok()
        && f.saves.at(-1)?.save.set.priority === null && !('priority' in task.body));
      f.edit(task.id, { state: 'doing' }); await row(p, name(task)).waitFor();
      await until(async () => { await edit(p, name(task)); if (await field(p, 'State').inputValue() === 'doing') return true; await key(p, 'Escape'); await editor(p).waitFor({ state: 'hidden' }); return false; });
      await field(p, 'Body').fill('Another unrelated edit.');
      const kept = await mutate(p, () => save(p));
      await editor(p).waitFor({ state: 'hidden' });
      check('second-brain Tasks: a state that the form does not know is shown, and saving another field keeps it', kept.ok()
        && !('state' in f.saves.at(-1)!.save.set) && task.body.state === 'doing' && task.body.text === 'Another unrelated edit.');
    });

    await section('second-brain Tasks errors return to the authoritative task', async () => {
      await edit(p, name(f.old));
      const stood = f.old.change;
      await field(p, 'Title').fill('This stale title must not appear');
      await field(p, 'Body').fill('Keep this draft body too.');
      f.edit(f.old.id, { title: 'Latest truth from another editor' });
      await row(q, name(f.old)).waitFor();
      check('second-brain Tasks: outside updates do not overwrite an open editor', await field(p, 'Title').inputValue() === 'This stale title must not appear');
      const stale = await mutate(p, () => save(p));
      await row(p, name(f.old), 'TODO').waitFor();
      check('second-brain Tasks: a stale save shows second-brain’s exact 409 on the authoritative card', stale.status() === 409
        && f.saves.at(-1)?.save.base === stood
        && (await stale.json()).error === CONFLICT && await until(() => card(p, name(f.old)).getByText(CONFLICT, { exact: true }).isVisible())
        && await row(p, 'This stale title must not appear').count() === 0);
      await formMessage(p).waitFor();
      check('second-brain Tasks: a stale save keeps the draft and shows the exact conflict in the form',
        await formMessage(p).textContent() === CONFLICT && await field(p, 'Title').inputValue() === 'This stale title must not appear'
        && await field(p, 'Body').inputValue() === 'Keep this draft body too.');
      await key(p, 'Escape'); await editor(p).waitFor({ state: 'hidden' });
      await edit(p, name(f.old)); await field(p, 'Remove tags').fill(PRIVATE); await field(p, 'Title').fill('Refused update');
      const refused = await mutate(p, () => save(p));
      check('second-brain Tasks: the hiding-tag refusal stays on the unchanged card in second-brain’s own words', refused.status() === 403
        && (await refused.json()).error === HIDING_REFUSAL && await until(() => card(p, name(f.old)).getByText(HIDING_REFUSAL, { exact: true }).isVisible())
        && f.old.body.tags.includes(PRIVATE) && await row(p, 'Refused update').count() === 0);
      await formMessage(p).waitFor();
      check('second-brain Tasks: a refusal keeps the proposed title and tags in the form',
        await formMessage(p).textContent() === HIDING_REFUSAL && await field(p, 'Title').inputValue() === 'Refused update'
        && await field(p, 'Remove tags').inputValue() === PRIVATE);
      await key(p, 'Escape'); await editor(p).waitFor({ state: 'hidden' });
    });

    await section('second-brain Tasks same-origin routes and browser credential boundary', async () => {
      const source = await (await api('/')).text();
      const brainRequests = requests.filter(r => isBrain(r.url()) || r.url().startsWith(f.url));
      const safeRequest = async (r: Request) => {
        const headers = await r.allHeaders();
        return r.url().startsWith(ORIGIN + PREFIX) && !headers.authorization && !headers['x-token']
          && !JSON.stringify([r.url(), headers, r.postData()]).includes(token);
      };
      check('second-brain Tasks: browser asks only same-origin routes and never receives or sends the upstream token',
        brainRequests.length > 0 && (await Promise.all(brainRequests.map(safeRequest))).every(Boolean)
        && !(source + await p.locator('html').innerHTML() + await q.locator('html').innerHTML()).includes(token)
        && (await Promise.all(replies.map(async r => !((await r.text()) + JSON.stringify(await r.allHeaders())).includes(token)))).every(Boolean));
      const before = f.log.filter(r => r.method !== 'GET').length;
      const post = (body: object, route = 'save') => api(PREFIX + route, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      // Cross the limit on the last byte so Caddy can finish writing the upstream request before the 413.
      const oversized = { body: { title: 'Oversize body', text: '' } };
      oversized.body.text = 'x'.repeat((1 << 20) + 1 - JSON.stringify(oversized).length);
      const [list, unknown, large, outside] = await Promise.all([post([{ body: { title: 'No object' } }]), post({ ref: f.old.id, base: f.old.change, confirmed: true }, 'seen'),
        post(oversized), api(PREFIX + 'whoami')]);
      check('second-brain Tasks: an unlisted route, a save that is no object, an unknown field of the owner’s and an oversized body stop at Workbench',
        outside.status === 404 && list.status === 400 && unknown.status === 400 && large.status === 413 && f.log.filter(r => r.method !== 'GET').length === before
        && !f.log.some(r => r.path === '/v1/whoami'), [outside.status, list.status, unknown.status, large.status]);
      f.refusing.request = (_, path) => path === '/v1/save' ? 'fixture refused credential ' + token : undefined;
      const redact = await post({ body: { title: 'Credential refusal probe' } });
      f.refusing.request = undefined;
      const webLog = fs.readFileSync(path.resolve(H.stateDir, '../../web.log'), 'utf8');
      const error = (await redact.json()).error;
      check('second-brain Tasks: even a second-brain error that repeats credentials keeps the token out of the response and web log',
        redact.status === 403 && error === 'second-brain refused this' && !webLog.includes(token));
    });

    await section('second-brain Tasks outage and recovery', async () => {
      const docs = await documentStarts(), starts = () => f.log.filter(r => r.path === '/v1/changes' && r.query.get('since') === 'now').length;
      if (!await until(() => f.activePolls() === 1)) throw new Error('no upstream long poll to interrupt');
      const task = f.upcoming, draft = 'Keep a draft across network failure';
      await edit(p, name(task)); await field(p, 'Title').fill(draft);
      await p.route(SAVE, route => route.abort(), { times: 1 });
      await save(p); await formMessage(p).waitFor();
      check('second-brain Tasks: a network failure keeps the typed edit and explains it in the editor',
        (await formMessage(p).textContent())?.includes('Could not reach second-brain') && await field(p, 'Title').inputValue() === draft
        && name(task) !== draft);
      const startsBefore = starts();
      f.setAvailable(false);
      const status = () => Promise.all([p, q].map(tab => tab.locator('#tk-status').textContent()));
      const outage = await until(async () => await retry(p).isVisible() && await retry(q).isVisible(), 12000);
      const messages = await status();
      check('second-brain Tasks: an outage shows a retry in both tabs instead of task data or capture',
        outage && messages.every(m => m?.includes('second-brain is unavailable')) && !await brain(p).isVisible()
        && !(await q.locator('#v-tasks input:visible, #v-tasks .tk-card:visible').count()), messages);
      const [unreachable] = await Promise.all([listReply(q), retry(q).click()]);
      check('second-brain Tasks: retry re-reads the source during an outage', !unreachable.ok() && await retry(q).isVisible());
      const attempts = requests.filter(isSave).length;
      await save(p);
      check('second-brain Tasks: submitting offline explains that no request was sent and keeps the draft',
        await until(async () => (await formMessage(p).textContent())?.includes('Nothing was sent.'))
        && await field(p, 'Title').inputValue() === draft && requests.filter(isSave).length === attempts);
      f.edit(f.now.id, { title: 'Recovered release notes' }); f.setAvailable(true);
      const restored = await until(async () => await row(p, name(f.now), 'WAITING').isVisible() && await row(q, name(f.now), 'WAITING').isVisible(), 35000);
      const sameDocuments = (await documentStarts()).every((start, i) => start === docs[i]), feedStarts = starts();
      check('second-brain Tasks: the original tabs recover without reloading and refetch a saved change from the outage',
        restored && sameDocuments && feedStarts === startsBefore, { restored: !!restored, sameDocuments, feedStarts, startsBefore, status: await status() });
      const saved = await mutate(p, () => save(p));
      await editor(p).waitFor({ state: 'hidden' });
      check('second-brain Tasks: the unchanged draft saves and closes after recovery', saved.ok() && name(task) === draft);
      const [refresh] = await Promise.all([listReply(p), key(p, 'r')]);
      check('second-brain Tasks: r explicitly reloads second-brain tasks', refresh.ok());
    });
    await section('second-brain Tasks more than one answer holds', async () => {
      for (let i = 0; i < 1000; i++) f.add({ title: `Many ${i}`, state: 'done', resolved: '2026-12-01T10:00:00Z', tags: ['issue'] });
      const all = [...f.docs.values()].filter(d => d.body.tags?.includes('issue')).length;
      await key(p, 'r');
      check('second-brain Tasks: all tasks are read, however many, each once', await until(async () => await rows(p).count() === all, 20000)
        && f.log.some(r => TASK_LIST.test(`${r.path}?${r.query}`) && r.query.get('skip') === '1000') && await row(p, name(f.old), 'TODO').isVisible(), [all, await rows(p).count()]);
    });
    check('second-brain Tasks: fixture received only the documented workbench subset', !f.misses.length, f.misses);
  } finally {
    ctx.off('request', request); ctx.off('response', response);
    try {
      for (const p of pages.slice(1)) await p.close();
      if (pages[0]) {
        try {
          if (previousView) { await pages[0].evaluate(v => window.__canvas.setView(v), previousView); await tidied(pages[0]); }
        } finally { await pages[0].close(); }
      }
    } finally {
      try {
        if (enableAttempted) {
          const off = await harnessCtl('brain off');
          check('second-brain Tasks: the harness returns to its unconfigured state', off?.event === 'restarted' && off.what === 'brain'
            && (await (await api(PREFIX + 'find')).json()).code === 'brain_not_configured');
        }
      } finally { await f.close(); fs.rmSync(tokenFile, { force: true }); }
    }
  }
});
