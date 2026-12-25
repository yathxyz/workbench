import fs from 'node:fs';
import path from 'node:path';
import { dpage, H } from '../daemon.mts';
import { check, section } from '../shared.mts';

await section('Edwin grep and recent Store files without cards', async () => {
  const dir = fs.mkdtempSync(path.join(H.notesDir, 'finder-'));
  const file = `${path.basename(dir)}/collision.md`, last = 'z-finder-recent.md';
  const diskText = 'edwind file\n😀 EdwinFinder42, EdwinFinder42\n', storedText = 'saved only in Edwin\n→ EdwinFinder42 <img data-probe>\n';
  const diskPoint = diskText.lastIndexOf('EdwinFinder42'), storePoint = storedText.indexOf('EdwinFinder42');
  fs.writeFileSync(path.join(H.notesDir, file), diskText);
  fs.writeFileSync(path.join(dir, 'unopened.md'), 'EdwinFinder42 · unopened server file');
  let p: Awaited<ReturnType<typeof dpage>> | undefined;
  try {
    const page = p = await dpage(true, { isolated: true });
    await page.waitForFunction(() => window.__perf?.frame?.online);
    const { scratch, local, initialCards, nativeVisit } = await page.evaluate(async ({ file, last, storedText }) => {
      const { Ed, L } = window;
      // Real saves in the two different authorities; recentf records the visits.
      async function scratchFrame(id: string) {
        await window.__canvas.openView('editor-layout', { kind: 'scratch', id });
        const f = Ed.E.frames.find(f => f.root.closest('#v-editor-layout [role="tabpanel"]:not([hidden])'))!;
        f.focus(); return f;
      }
      const nativeKey = '/browser/finder-8251.md', browser = await scratchFrame('native browser file');
      browser.buffer.text = 'EdwinFinder42 outside this image’s Store';
      let refusal: unknown;
      try { await L.call('write-file', [nativeKey]); } catch (error) { refusal = error; }
      if (!(refusal instanceof Error) || !refusal.message.includes('Private buffers cannot write browser files')) {
        throw new Error(`Expected private write-file refusal, got: ${refusal instanceof Error ? refusal.message : String(refusal)}`);
      }
      if (browser.buffer.file !== null || Ed.Store.get(nativeKey) !== null) throw new Error('Refused write-file changed its destination');
      // Exercise the real Browser visitor on a Workbench-owned scratch.
      // Only this isolated test fixture opts out of privacy for its setup.
      const wasPrivate = window.EdHost.private;
      try { window.EdHost.private = false; await L.call('write-file', [nativeKey]); }
      finally { window.EdHost.private = wasPrivate; }
      const nativeVisit = browser.buffer.file === nativeKey && Ed.Store.get(nativeKey) === null;
      const frame = await scratchFrame('finder fixture'); frame.buffer.text = storedText;
      await L.call('wb-store-write-file', [nativeKey]);
      await L.call('wb-store-write-file', [file]); await L.call('wb-store-write-file', [last]);
      frame.buffer.text = 'local unsaved changes\nfind this EdwinFinder42';
      const local = frame.buffer.id;
      const other = await scratchFrame('finder other'); other.buffer.text = 'Another Store file';
      await L.call('wb-store-write-file', ['zz-visited-later.md']);
      const loose = await scratchFrame('finder loose leaf');
      loose.buffer.text = 'EdwinFinder42 loose leaf';
      // An ordinary-looking name doesn't make an internal non-file buffer a public scratch.
      const privateText = L.call('get-buffer-create', ['innocuous alias']) as EdwinBuffer;
      privateText.text = 'EdwinFinder42 private draft';
      await Ed.sync.open(file);
      return { scratch: loose.buffer.id, local, initialCards: Object.keys(window.__canvas.S.nodes).sort(), nativeVisit };
    }, { file, last, storedText });
    check('Native write-file explicitly visits Browser files without writing to the image Store', nativeVisit);
    const input = page.locator('#pal-in'), ask = page.locator('#ask-in'), rows = page.locator('#pal-list .pi');
    const command = async (name: string) => {
      await page.locator('#open-palette').click(); await input.fill('>' + name);
      await page.locator(`#pal-list [data-command="${name}"]`).click();
    };
    const grep = async (q = 'edwinfinder[0-9]+') => {
      await command('wb-consult-grep'); await ask.fill(q); await ask.press('Enter');
      await page.getByPlaceholder(/^Edwin grep/).waitFor();
    };
    const recent = async () => {
      await command('wb-consult-recent-file'); await page.getByPlaceholder(/^Recent files/).waitFor();
    };
    await grep();
    const diskRow = rows.filter({ hasText: 'edwind file' }).filter({ hasText: `${file}:2:19` });
    const storeRow = rows.filter({ hasText: 'Edwin Store' }).filter({ hasText: `${file}:2:3` });
    check('Grep distinguishes a live file from an identically spelled Store key and never scans unopened server files or arbitrary private buffers',
      await diskRow.isVisible() && await storeRow.isVisible() && !await rows.filter({ hasText: /private draft|unopened server file/ }).count());
    check('A native Browser file is not a Store visitor, even for an identically spelled Store key',
      await rows.filter({ hasText: 'Edwin Store' }).filter({ hasText: '/browser/finder-8251.md:2:3' }).isVisible() &&
      !await rows.filter({ hasText: 'outside this image’s Store' }).count());
    await input.press('Escape');
    await command('wb-store-write-file'); await ask.fill('stale-save-8251');
    const origin = await page.evaluateHandle(() => {
      const f = window.Ed.E.frame!, b = f.buffer;
      f.showBuffer(window.L.call('get-buffer', ['innocuous alias'])); return { f, b };
    });
    await ask.press('Enter');
    await page.locator('#toast').filter({ hasText: 'selected scratch changed' }).waitFor();
    check('Changing buffers during Store save cannot publish the newly selected private draft',
      await page.evaluate(() => window.Ed.Store.get('stale-save-8251') === null));
    await origin.evaluate(({ f, b }) => { f.showBuffer(b); f.focus(); });
    await grep();
    await input.press('ArrowDown'); await input.press('Escape');
    check('Choosing a row is required: cancellation leaves the loose scratch on screen',
      await page.evaluate(id => window.Ed.E.frames.some(f => f.buffer.id === id && !f.root.closest('[hidden], [inert]')), scratch));
    await grep(); await page.evaluate(() => window.__canvas.openView('canvas'));
    if (await storeRow.isVisible()) await storeRow.click();
    check('A picker left open by programmatic navigation cannot open its old destination',
      await page.locator('body').getAttribute('data-view') === 'canvas' && !await page.locator('dialog:modal').count());
    await grep(); await storeRow.click();
    const dialog = page.getByRole('dialog', { name: `Edwin Store: ${file}`, exact: true });
    check('A Store hit shows literal saved text at its UTF-16 point, not the existing edwind file',
      await dialog.locator('pre').textContent() === storedText && !await dialog.locator('img').count() &&
      await dialog.locator('mark').evaluate(m => m.previousSibling?.textContent?.length) === storePoint);
    await page.evaluate(() => window.__canvas.openView('outline'));
    check('Leaving the Store preview for Outline releases the modal and its saved text',
      !await dialog.isVisible() && !await page.locator('dialog:modal').count() && await page.locator('#v-outline').isVisible());
    if (await dialog.isVisible()) await dialog.getByRole('button', { name: 'Close' }).click();
    await grep(); await diskRow.click();
    await page.waitForFunction(({ file, diskPoint }) => window.Ed.E.frames.some(f => !f.root.closest('[hidden], [inert]') &&
      f.buffer.id === file && f.point() === diskPoint), { file, diskPoint });
    check('Selecting the second same-line match visits that exact file and point without a canvas card',
      JSON.stringify(await page.evaluate(() => Object.keys(window.__canvas.S.nodes).sort())) === JSON.stringify(initialCards));

    await recent();
    const saved = rows.filter({ hasText: file });
    check('Recent files retain Edwin’s visit order rather than sorting names; the saved-only file stays a Store choice',
      await rows.first().locator('.l').innerText() === 'zz-visited-later.md' && await rows.nth(1).locator('.l').innerText() === last &&
      await rows.nth(2).locator('.l').innerText() === file &&
      await saved.locator('.k').textContent() === 'Edwin Store');
    await rows.nth(1).click();
    await page.waitForFunction(local => window.Ed.E.frames.some(f => f.buffer.id === local && !f.root.closest('[hidden], [inert]') &&
      f.buffer.text.startsWith('local unsaved changes')), local);
    check('A visiting Store file opens the real local buffer, including its unsaved text',
      await page.locator('body').getAttribute('data-view') === 'image');
    await recent();
    check('An explicit local file visit moves it to the front of Edwin’s recent list', await rows.first().locator('.l').innerText() === last);
    await input.press('Escape');

    await grep();
    const stale = rows.filter({ hasText: 'loose leaf' });
    await page.evaluate(id => {
      const b = window.Ed.E.buffers.find(b => b.id === id)!;
      const name = b.name; window.L.call('kill-buffer', [b]);
      (window.L.call('get-buffer-create', [name]) as EdwinBuffer).text = 'replacement, not the choice';
    }, scratch);
    await stale.click();
    await page.locator('#toast').filter({ hasText: /closed or changed identity/ }).waitFor();
    check('A closed hit cannot visit a new buffer with its old display name', !await page.evaluate(() => window.Ed.E.frames.some(f =>
      !f.root.closest('[hidden], [inert]') && f.buffer.text === 'replacement, not the choice')));
    await recent(); await page.evaluate(key => window.Ed.Store.del(key), file);
    await saved.click(); await page.locator('#toast').filter({ hasText: /No longer in the Edwin Store/ }).waitFor();
    check('A vanished Store key does not fall back to the same-spelled server file',
      await page.locator('body').getAttribute('data-view') === 'image' && fs.readFileSync(path.join(H.notesDir, file), 'utf8') === diskText);
    await page.evaluate(() => {
      window.Ed.Store.set('cap-a', 'boundedProbe\n'.repeat(1001));
      window.Ed.Store.set('cap-b', 'boundedProbe\n'.repeat(1000));
    });
    await grep('boundedProbe'); await input.fill('cap-b:999:1');
    const boundary = await rows.locator('.l').textContent() === 'cap-b:999:1';
    await input.fill('cap-b:1000:1');
    check('The chooser keeps the first 2000 hits across files, not 2000 per file', boundary && !await rows.count() &&
      (await input.getAttribute('placeholder'))?.includes('first 2000'));
    await input.press('Escape');

    // Interpose at the old visit-id boundary, after the chooser's identity check.
    // If the visit is object-bound there is no second path lookup to race.
    const source = `${path.basename(dir)}/source.md`, moved = `${path.basename(dir)}/moved.md`, reuse = `${path.basename(dir)}/reuse.md`;
    fs.writeFileSync(path.join(H.notesDir, source), 'original\nexactIdentityProbe');
    fs.writeFileSync(path.join(H.notesDir, reuse), 'a replacement does not contain the match');
    const original = await page.evaluateHandle(async source => window.Ed.sync.open(source), source);
    await grep('exactIdentityProbe');
    await page.evaluate(({ source, moved, reuse }) => {
      const { sync } = window.Ed, call = sync.call;
      sync.call = async req => {
        if (req.cmd === 'visit-id' && req.args[0] === source) {
          sync.call = call;
          for (const [from, to] of [[source, moved], [reuse, source]]) {
            const r = await call({ cmd: 'rename-file', args: [from, to], ctx: {} });
            if (r.error) throw new Error(r.error.report);
          }
        }
        return call(req);
      };
    }, { source, moved, reuse });
    await rows.filter({ hasText: source }).click();
    await page.waitForFunction(source => window.Ed.E.frames.some(f => f.buffer.id === source && f.root.closest('.layout-text') && f.point() === 9), source);
    check('A live grep hit visits the selected replica, never the replacement at its old path',
      await original.evaluate(b => window.Ed.E.frames.some(f => f.buffer === b && f.point() === 9 && !f.root.closest('[hidden], [inert]'))));

    // Park, then discard the tab's runtime: a restored file address is not
    // proof that the file at that address still owns the stored match offset.
    await page.evaluate(() => window.__canvas.openView('outline'));
    await page.reload(); await page.waitForFunction(() => window.__perf?.frame?.online);
    if (!fs.existsSync(path.join(H.notesDir, moved))) {
      await page.evaluate(async ({ source, moved, reuse }) => {
        for (const [from, to] of [[source, moved], [reuse, source]]) {
          const r = await window.Ed.sync.call({ cmd: 'rename-file', args: [from, to], ctx: {} });
          if (r.error) throw new Error(r.error.report);
        }
      }, { source, moved, reuse });
    }
    await page.evaluate(() => window.__canvas.openView('editor-layout'));
    const restored = page.locator('#v-editor-layout [role=tabpanel]:not([hidden]) .edwin-frame');
    await restored.waitFor();
    check('Restoring a checked tab does not apply the old search point to the replacement file',
      await restored.evaluate(root => {
        const f = window.Ed.E.frames.find(f => f.root === root)!;
        return f.buffer.text === 'a replacement does not contain the match' && f.point() === 0;
      }));

    const changing = `${path.basename(dir)}/changing.md`, before = 'some prefix\nstaleVersionProbe';
    fs.writeFileSync(path.join(H.notesDir, changing), before);
    await page.evaluate(async changing => {
      await window.__canvas.openView('editor', { kind: 'scratch', id: 'alternate' });
      await window.Ed.sync.open(changing);
    }, changing);
    await grep('staleVersionProbe');
    await page.evaluate(changing => {
      const { Ed } = window, make = Ed.makeFrame;
      Ed.makeFrame = (...args) => {
        const f = make(...args);
        if (f.buffer.id === changing) {
          Ed.makeFrame = make;
          // A real edit between frame creation and delivery of its promise.
          queueMicrotask(() => { f.buffer.text = 'inserted before the match\n' + f.buffer.text; });
        }
        return f;
      };
    }, changing);
    await rows.filter({ hasText: changing }).click();
    await page.waitForFunction(({ changing, pos }) => /changed/i.test(document.querySelector('#ed-host .fr-off')?.textContent ?? '') ||
      window.Ed.E.frames.some(f => f.buffer.id === changing && f.point() === pos), { changing, pos: before.indexOf('staleVersionProbe') });
    check('An edit after attaching the Editor frame refuses the obsolete offset instead of setting point',
      await page.locator('#ed-host .fr-off').isVisible() && !await page.locator('#ed-host .edwin-frame').count());

    // The source window can be the last holder of the selected replica. Here
    // Edwin switched buffers inside the scratch presentation being retired.
    const sole = `${path.basename(dir)}/sole.md`;
    fs.writeFileSync(path.join(H.notesDir, sole), 'holder\npinHandoffProbe');
    const shown = await page.evaluateHandle(async sole => {
      await window.__canvas.openView('editor', { kind: 'scratch', id: 'alternate' });
      const b = await window.Ed.sync.open(sole), f = window.Ed.E.frames.find(f => f.root.closest('#ed-host'))!;
      window.L.call('set-window-buffer', [f.sel, b]); return b;
    }, sole);
    await grep('pinHandoffProbe'); await rows.filter({ hasText: sole }).click();
    await page.waitForFunction(sole => window.Ed.E.frames.some(f => f.root.closest('#ed-host') && f.buffer.id === sole && f.point() === 7), sole);
    check('Retiring the source Editor frame does not close and recreate the selected file replica',
      await shown.evaluate(b => window.Ed.E.frames.some(f => f.root.closest('#ed-host') && f.buffer === b && f.point() === 7)));
  } finally { try { await p?.close(); } finally { fs.rmSync(dir, { recursive: true, force: true }); } }
});
