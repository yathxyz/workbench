import { dpage, ORIGIN } from '../daemon.mts';
import { check, section } from '../shared.mts';

await section('Task navigation validates frame-local data before leaving the source or reading Brain', async () => {
  const p = await dpage(true, { isolated: true });
  p.setDefaultTimeout(5000);
  try {
    await p.evaluate(() => window.__canvas.openView('editor', { kind: 'scratch', id: 'Task handoff boundary' }));
    const requests: string[] = [];
    p.on('request', r => {
      if (new URL(r.url()).pathname.startsWith('/api/brain/') || new URL(r.url()).hostname === 'other.example.invalid') requests.push(r.method() + ' ' + r.url());
    });
    const call = (fields: string) => p.evaluate(fields => {
      const { L } = window, f = window.__canvas.ED.frame!;
      try {
        return window.Ed.withFrame(f, () => { L.resetOps(); return L.evalText(`(wb-open-view "tasks" ${fields})`); });
      } catch (e) { return e.kind; }
    }, fields);
    const captureTags = (value: string) => `'((kind . "task-capture") (text . "") (page . "page-a") (pos . 0) (tags . ${value}))`;
    for (const [label, fields, why] of [
      ['invalid calendar date', `'((kind . "agenda") (arrangement . "week") (from . "2027-02-29"))`, 'date range'],
      ['range overflow', `'((kind . "agenda") (arrangement . "week") (from . "9999-12-31") (days . 2))`, 'date range'],
      ['span beyond 31 days', `'((kind . "agenda") (arrangement . "week") (days . 32))`, 'field: days'],
      ['non-integer span', `'((kind . "agenda") (arrangement . "week") (days . 2.5))`, 'field: days'],
      ['unknown arrangement', `'((kind . "agenda") (arrangement . "closed"))`, 'arrangement'],
      ['write-shaped request', `'((kind . "task-capture") (text . "draft") (page . "page-a") (pos . 2) (save . #t))`, 'Unexpected'],
      ['ambiguous source', `'((kind . "task-capture") (text . "draft") (page . "page-a") (path . "a.md") (pos . 2))`, 'one local'],
      ['nested source object', `'((kind . "task-capture") (text . "draft") (path . ((token . "not-a-credential"))) (pos . 1))`, 'field: path'],
      ['remote source', `'((kind . "task-capture") (text . "draft") (path . "https://other.example.invalid/notes") (pos . 0))`, 'one local'],
      ['no source position', `'((kind . "task-capture") (text . "draft") (page . "page-a"))`, 'Missing'],
      ['negative position', `'((kind . "task-capture") (text . "draft") (page . "page-a") (pos . -1))`, 'field: pos'],
      ['oversized capture', `'((kind . "task-capture") (text . "${'x'.repeat(8193)}") (page . "page-a") (pos . 0))`, 'field: text'],
      ['tags as a scalar', captureTags('"lab"'), 'field: tags'],
      ['nested tag value', captureTags('("lab" ("dispatch"))'), 'field: tags'],
      ['non-text tag', captureTags('("lab" #t)'), 'field: tags'],
      ['multiple tags in one item', captureTags('("alpha,beta")'), 'field: tags'],
      ['overlong tag', captureTags(`("${'é'.repeat(65)}")`), 'field: tags'],
      ['too many defaults', captureTags(`(${' "lab"'.repeat(33)})`), 'field: tags'],
      ['arbitrary capture defaults', `'((kind . "task-capture") (text . "") (page . "page-a") (pos . 0) (defaults . ((state . "done"))))`, 'Unexpected'],
      ['service override', `'((kind . "brain") (id . "0194a000-0000-7000-8000-000000008140") (url . "https://other.example.invalid"))`, 'Unexpected'],
      ['credential field', `'((kind . "brain") (id . "0194a000-0000-7000-8000-000000008140") (token . "not-a-credential"))`, 'Unexpected'],
    ]) {
      await call(fields);
      check(`Task opener rejects ${label} in the originating frame`, (await p.locator('#toast').innerText()).includes(why) &&
        await p.locator('body').getAttribute('data-view') === 'editor' && !await p.locator('#v-tasks dialog[open]').count());
    }
    const badValue = await call('(list (cons \'kind "task-capture") (cons \'text (lambda () #t)))');
    check('Scheme objects cannot be smuggled in a task target', badValue === 'user-error');
    const exceedsTransport = await call(`'((kind . "task-capture") (text . "${'x'.repeat(8192)}") (path . "${'a'.repeat(8157)}") (pos . 0) (tags "dispatch"))`);
    check('Tag defaults do not extend the whole Scheme target text budget', exceedsTransport === 'user-error' &&
      await p.locator('body').getAttribute('data-view') === 'editor');
    check('Rejected descriptors neither contact Brain nor contact a supplied service', !requests.length, requests);

    const waiting = Promise.withResolvers<void>();
    const id = '0194a000-0000-7000-8000-000000008140';
    await p.route('**/api/brain/tasks?*', async route => {
      await waiting.promise;
      await route.fulfill({ json: { tasks: [{ id, revision: 1, title: 'No longer the destination', number: '1', tags: [], props: { state: 'next' } }] } });
    });
    const lookup = p.waitForRequest(r => new URL(r.url()).pathname === '/api/brain/tasks');
    const opening = p.evaluate(id => window.__canvas.openView('tasks', { kind: 'brain', id }), id);
    try {
      await lookup;
      check('Pending exact lookup leaves the source editor visible', await p.locator('body').getAttribute('data-view') === 'editor');
      await p.evaluate(() => window.__canvas.openView('outline'));
    } finally { waiting.resolve(); }
    await opening;
    check('A late exact lookup cannot open Tasks over a newer navigation', await p.locator('body').getAttribute('data-view') === 'outline' &&
      !await p.locator('#tk-brain-detail').isVisible());
    check('Task lookup used only the serving read route', requests.length === 1 && requests[0].startsWith('GET ' + ORIGIN + '/api/brain/tasks?'), requests);
  } finally { await p.close(); }
});
