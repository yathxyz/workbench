import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { startBrain } from '../brain.mts';
import { H, ORIGIN, api, dpage, harnessCtl, tidied } from '../daemon.mts';
import { TMP, check, section } from '../shared.mts';

await section('Linked task captures and source visits', async () => {
  const token = randomBytes(32).toString('hex'), tokenFile = path.join(TMP, 'brain-capture-token');
  const brain = await startBrain(token, new URL(ORIGIN).hostname);
  const dir = fs.mkdtempSync(path.join(H.notesDir, 'task-capture-'));
  const file = `${path.basename(dir)}/plan café #1.md`, pageFile = `${path.basename(dir)}/board notes.md`;
  const fileSelection = '  Gather <img data-capture-probe src=x> café\n\n# Retain punctuation and spaces  \n';
  const fileText = 'File source preamble\n' + fileSelection;
  const pageSelection = 'Record the delivery pickup\nfor the north gate.';
  const pageText = 'Board source preamble\n' + pageSelection + '\nClosing notes';
  let p: Awaited<ReturnType<typeof dpage>> | undefined, pageId: string | undefined, enableAttempted = false;
  try {
    fs.writeFileSync(tokenFile, token + '\n', { mode: 0o400, flag: 'wx' });
    fs.writeFileSync(path.join(H.notesDir, file), fileText);
    fs.writeFileSync(path.join(H.notesDir, pageFile), pageText);
    enableAttempted = true;
    const on = await harnessCtl('brain ' + JSON.stringify({ url: brain.url, tokenFile }));
    if (on?.event !== 'restarted' || on.what !== 'brain') throw new Error('harness did not enable brain');
    const tab = p = await dpage(true, { isolated: true });
    await tab.waitForFunction(() => window.__perf?.frame?.online);
    const open = (view: string, target?: Record<string, string | number>) =>
      tab.evaluate(([id, address]) => window.__canvas.openView(id, address), [view, target] as const);
    const editor = tab.locator('#tk-brain-editor'), detail = tab.locator('#tk-brain-detail');
    const title = editor.getByLabel('Title', { exact: true }), body = editor.getByLabel('Body', { exact: true });
    const tags = editor.getByLabel('Tags', { exact: true });
    const save = () => editor.getByRole('button', { name: 'Save', exact: true }).click();
    const source = (dialog = editor) => dialog.getByRole('button', { name: /^Open source: / });
    const caption = (dialog = editor) => dialog.locator('.tk-source button bdi').textContent();
    const row = (name: string) => tab.locator('#tk-brain .tk-card').getByText(name, { exact: true });
    const message = (text: string) => editor.locator('.tk-form-message').filter({ hasText: text });
    const write = async (id?: string) => {
      const [response] = await Promise.all([
        tab.waitForResponse(r => r.url() === ORIGIN + '/api/brain/tasks' + (id ? '/' + id : '') && r.request().method() === (id ? 'PATCH' : 'POST')),
        save(),
      ]);
      return response;
    };
    const at = (buffer: string, pos: number, text: string) => tab.waitForFunction(({ buffer, pos, text }) => {
      const panel = '#v-editor-layout:not([hidden]) [role="tabpanel"]:not([hidden])';
      return window.Ed.E.frames.some(f => f.root.closest(panel) && f.buffer.id === buffer && f.point() === pos && f.buffer.text.includes(text));
    }, { buffer, pos, text });
    await open('canvas');
    pageId = await tab.evaluate(({ buf, snap }) => window.__canvas.addNode({
      kind: 'buffer', name: 'Board delivery notes', buf, snap, x: 4000, y: 1200, w: 400, h: 270, in: null,
    }).id, { buf: pageFile, snap: pageText });
    if (!pageId) throw new Error('test page has no id');
    const fileSource = { path: file, pos: fileText.indexOf(fileSelection) };
    const pageSource = { page: pageId, pos: pageText.indexOf(pageSelection) };
    const board = (await api('/api/board')).headers.get('X-Workbench-Board-Scope');
    if (!board) throw new Error('test board has no source identity');

    const fileTitle = 'Capture the file selection';
    await open('editor', { kind: 'file', ...fileSource });
    await tab.evaluate(({ text, path, pos }) => {
      const { Ed, L } = window;
      Ed.withFrame(window.__canvas.ED.frame!, () => {
        L.resetOps();
        const fields = { kind: 'task-capture', text, path, pos, tags: L.listOf(['Freight', 'café']) };
        L.call('wb-open-view', ['tasks', L.listOf(Object.entries(fields).map(([k, v]) => L.cons(L.intern(k), v)))]);
      });
    }, { text: fileSelection, ...fileSource });
    await editor.waitFor();
    check('Scheme capture opens the untouched selection, initial tags and source without saving', await body.inputValue() === fileSelection &&
      await title.inputValue() === '' && await tags.inputValue() === 'Freight café' &&
      (await caption())?.includes(file) && (await caption())?.endsWith(`position ${fileSource.pos}`) && !brain.writes.length);
    await title.fill(fileTitle);
    await tags.fill('source-roundtrip');
    await source().click();
    await at(file, fileSource.pos, fileSelection);
    const blocked = await open('tasks', { kind: 'task-capture', text: pageSelection, ...pageSource }).then(
      () => false, (e: Error) => e.message.includes('Save or close the task editor first.'),
    );
    check('A targeted open cannot replace the parked capture or leave its source view', blocked &&
      await tab.evaluate(() => document.body.dataset.view === 'editor-layout'));
    await open('tasks');
    check('A source click reaches the file point and reopening Tasks resumes the unsaved form', await title.inputValue() === fileTitle &&
      await title.evaluate(e => e === document.activeElement) && await body.inputValue() === fileSelection &&
      await tags.inputValue() === 'source-roundtrip' && !brain.writes.length);
    const fileReply = await write(), fileTask = await fileReply.json();
    await editor.waitFor({ state: 'hidden' });
    check('File capture saves only the edited tags and the original source', fileReply.status() === 201 &&
      JSON.stringify(fileTask.tags) === '["source-roundtrip"]' &&
      fileTask.body === fileSelection + '\n\nWorkbench source: ' + JSON.stringify({ ...fileSource, board }));
    await open('editor-layout', { kind: 'file', path: file, pos: 0 });
    await at(file, 0, fileSelection);
    await open('tasks', { kind: 'brain', id: fileTask.id });
    check('Reopened file capture renders prose literally and offers its saved source', await detail.locator('.tk-body').textContent() === fileSelection &&
      !await detail.locator('[data-capture-probe]').count() && (await caption(detail))?.includes(file));
    await source(detail).click();
    await at(file, fileSource.pos, fileSelection);

    const pageTitle = 'Capture from the board page';
    await open('tasks', { kind: 'task-capture', text: pageSelection, ...pageSource });
    check('Opening the next capture does not reuse tag defaults', await tags.inputValue() === '');
    await title.fill(pageTitle);
    await editor.getByLabel('Scheduled', { exact: true }).fill('not a date');
    const refused = await write();
    await message('invalid task date').waitFor();
    check('Refused page capture keeps the selection and exact source in the draft', refused.status() === 400 &&
      await title.inputValue() === pageTitle && await body.inputValue() === pageSelection && (await caption())?.includes(pageId));
    await source().click();
    await at(pageFile, pageSource.pos, pageSelection);
    await open('tasks');
    await message('invalid task date').waitFor();
    check('Returning from a board page restores a refused draft rather than retrying or dropping it', brain.writes.length === 2 &&
      await editor.getByLabel('Scheduled', { exact: true }).inputValue() === 'not a date' && await body.inputValue() === pageSelection);
    await editor.getByLabel('Scheduled', { exact: true }).fill(brain.today);
    const pageReply = await write(), pageTask = await pageReply.json();
    await editor.waitFor({ state: 'hidden' });
    check('Corrected page capture preserves its original source on save', pageReply.status() === 201 &&
      pageTask.body === pageSelection + '\n\nWorkbench source: ' + JSON.stringify({ ...pageSource, board }));
    await open('tasks', { kind: 'brain', id: pageTask.id });
    check('A saved page capture reopens with its source and original selection', await detail.locator('.tk-body').textContent() === pageSelection &&
      (await caption(detail))?.includes(pageId));
    await detail.getByRole('button', { name: 'Close', exact: true }).click();

    const authoritative = 'New page task title from Brain', localBody = 'Uncommitted edits to the page task.';
    const agenda = '**/api/brain/agenda?*';
    await open('tasks', { kind: 'agenda', arrangement: 'week', from: brain.today });
    await row(pageTitle).dblclick();
    await detail.getByRole('button', { name: 'Edit…', exact: true }).click();
    await body.fill(localBody);
    const releaseAgenda = Promise.withResolvers<void>();
    // Hold only the racing read. A second failed PATCH needs its own reread;
    // tearing down an interceptor during that request can strand the form inert.
    await tab.route(agenda, async route => { await releaseAgenda.promise; await route.continue(); }, { times: 1 });
    try {
      const refreshing = tab.waitForRequest(agenda);
      brain.external(pageTask.id, authoritative);
      await open('tasks'); // Make the refresh deterministic even before the change stream is ready.
      await refreshing;
      const conflict = await write(pageTask.id);
      const error = `${brain.CONFLICT} ${pageTask.revision + 1}`;
      releaseAgenda.resolve();
      await row(authoritative).waitFor();
      await message(error).waitFor();
      check('An agenda refresh racing a stale PATCH preserves the original revision, local text, and source', conflict.status() === 409 &&
        brain.writes.at(-1)?.body.expect_revision === pageTask.revision && await title.inputValue() === pageTitle &&
        await body.inputValue() === localBody && (await caption())?.includes(pageId));
      await source().click();
      await at(pageFile, pageSource.pos, pageSelection);
      await open('tasks');
      await row(authoritative).waitFor();
      const again = await write(pageTask.id);
      check('Visiting the source from a conflicted edit does not silently rebase its next save', again.status() === 409 &&
        brain.writes.at(-1)?.body.expect_revision === pageTask.revision && brain.tasks.get(pageTask.id)?.title === authoritative);
    } finally { releaseAgenda.resolve(); }
    await message(`${brain.CONFLICT} ${pageTask.revision + 1}`).waitFor();
    await editor.locator('form:not([inert])').waitFor();
    await editor.getByRole('button', { name: 'Cancel', exact: true }).click();

    const imported = await api('/api/brain/tasks', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Imported task from another board',
        body: pageSelection + '\n\nWorkbench source: ' + JSON.stringify({ ...pageSource, board: 'foreign-' + board }) }) });
    if (imported.status !== 201) throw new Error('Could not seed a foreign source: ' + await imported.text());
    await open('tasks', { kind: 'brain', id: (await imported.json()).id });
    check('A saved source from another board stays literal, even if its page ID exists here', !await source(detail).isVisible() &&
      await detail.getByText('unavailable on this board', { exact: false }).isVisible() &&
      await detail.locator('.tk-body').textContent() === pageSelection);
    await detail.getByRole('button', { name: 'Close', exact: true }).click();

    for (const refuseOld of [false, true]) {
      const createRoute = '**/api/brain/tasks', releaseCreate = Promise.withResolvers<void>();
      await tab.route(createRoute, async route => { await releaseCreate.promise; await route.continue(); });
      try {
        await open('tasks', { kind: 'task-capture', text: fileSelection, ...fileSource });
        await title.fill(refuseOld ? 'Capture that will be refused' : 'Capture submitted before leaving');
        await editor.getByLabel('Scheduled', { exact: true }).fill(refuseOld ? 'not a date' : brain.today);
        const request = tab.waitForRequest(r => r.url() === ORIGIN + '/api/brain/tasks' && r.method() === 'POST');
        // Use the same command as the Save button so the test can await its deferred completion.
        const completed = tab.evaluate(async () => {
          window.L.resetOps();
          await window.L.apply(window.L.intern('wb-tasks-save'), []);
        });
        await Promise.race([request, completed.then(() => { throw new Error('Save completed before the delayed request'); })]);
        await open('editor-layout');
        await open('tasks');
        await editor.waitFor();
        await tab.keyboard.press('Escape'); await editor.waitFor({ state: 'hidden' });
        await tab.getByRole('button', { name: 'New…', exact: true }).click();
        await title.fill('Newer draft');
        await body.fill('Not submitted yet.');
        releaseCreate.resolve();
        await completed;
        check(`${refuseOld ? 'Refusal' : 'Success'} of an older capture cannot close, alter, or refocus a newer draft`,
          await editor.isVisible() && await title.inputValue() === 'Newer draft' && await body.inputValue() === 'Not submitted yet.' &&
          await body.evaluate(e => e === document.activeElement) && !await editor.locator('.tk-form-message').isVisible());
        await editor.getByRole('button', { name: 'Cancel', exact: true }).click();
      } finally { releaseCreate.resolve(); await tab.unroute(createRoute); }
    }
  } finally {
    try {
      if (p) {
        try {
          await p.evaluate(async id => { await window.__canvas.openView('canvas'); if (id) window.__canvas.removeNode(id); }, pageId);
          await tidied(p);
        } finally { await p.close(); }
      }
    } finally {
      try { if (enableAttempted) await harnessCtl('brain off'); }
      finally { await brain.close(); fs.rmSync(tokenFile, { force: true }); fs.rmSync(dir, { recursive: true, force: true }); }
    }
  }
});
