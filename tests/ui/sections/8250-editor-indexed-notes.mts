import fs from 'node:fs';
import path from 'node:path';
import { check, section } from '../shared.mts';
import { dpage, H } from '../daemon.mts';

await section('Editor journal and indexed unlinked mentions', async () => {
  const p = await dpage(true, { isolated: true }); p.setDefaultTimeout(5000);
  const dir = fs.mkdtempSync(path.join(H.notesDir, 'indexed-editor-')), scope = path.basename(dir);
  const note = `${scope}/Meridian (field notes).md`, source = `${scope}/expedition.md`, gone = `${scope}/vanished.md`;
  const ignored = `${scope}/.private/unindexed.md`, title = `Meridian-${scope}`, alias = `Beacon-${scope}`;
  const org = `${scope}/expedition.org`;
  const lines = ['# Expedition', `Linked: [[${title}]]`, `Observed ${alias} <b>literally</b>.`];
  const visit = (file: string) => p.evaluate(path => window.__canvas.openView('editor', { kind: 'file', path }), file);
  const nodes = () => p.evaluate(() => JSON.stringify(Object.keys(window.__canvas.S.nodes).sort()));
  const mentions = p.getByRole('dialog', { name: 'Indexed unlinked mentions' });
  const button = p.getByRole('button', { name: 'Indexed mentions', exact: true });
  const created: string[] = [];
  try {
    await p.bringToFront(); await p.waitForFunction(() => window.__perf?.frame?.online);
    fs.mkdirSync(path.join(dir, '.private'));
    for (const [file, text] of [[note, `---\ntitle: ${title}\naliases: [${alias}, ${ignored}]\n---\n${title}`],
      [source, lines.join('\n')], [org, `* Unindexed\nReport: ${alias}`], [gone, `Report: ${title}`],
      [ignored, 'Not in the index.']]) fs.writeFileSync(path.join(H.notesDir, file), text);
    const indexed = await p.evaluate(() => window.Ed.sync.call({ cmd: 'notes-rebuild', args: [], ctx: {} }));
    if (indexed.error) throw new Error(indexed.error.report);
    const before = await nodes();
    await visit(path.join(H.notesDir, note));
    // Use the physical prefix inside the live Edwin frame, not the board's keymap.
    await p.evaluate(() => window.__canvas.ED.frame!.focus());
    await p.keyboard.press('Control+c'); await p.keyboard.press('w'); await p.keyboard.press('u');
    const hit = mentions.getByRole('button', { name: `${source}:3`, exact: true });
    await hit.waitFor();
    check('Indexed mentions include aliases outside the board, exclude links and self, and do not visit results',
      await mentions.locator('li').count() === 2 && await mentions.getByText(lines[2], { exact: true }).isVisible() &&
      await p.evaluate(({ note, source, gone }) => window.__canvas.ED.frame?.buffer.id === note &&
        !window.Ed.sync.buffers.has(source) && !window.Ed.sync.buffers.has(gone), { note, source, gone }) && await nodes() === before);
    await hit.click();
    await p.waitForFunction(file => window.__canvas.ED.frame?.buffer.id === file, source);
    check('Following an indexed mention opens the existing Markdown file on its reported line without placing a card',
      await p.evaluate(() => { const f = window.__canvas.ED.frame!; return f.point() === f.buffer.rope.lineStart(3); }) &&
      await p.locator('#ed-host').getByText(/Observed Beacon-/).first().isVisible() && await nodes() === before);

    await visit(org);
    check('Org is readable as text but is not offered as an indexed Markdown note', !await button.isVisible() &&
      await p.evaluate(org => window.__canvas.ED.frame?.buffer.id === org && window.__canvas.ED.frame.buffer.text.startsWith('* Unindexed'), org));
    await visit(ignored); await button.click();
    await mentions.getByText('This file is not in the notes index.').waitFor();
    check('An unindexed file is not replaced by a different note whose alias matches its path', !await mentions.locator('li').count());
    await mentions.getByRole('button', { name: 'Close' }).click();
    await visit(note); await button.click();
    const missing = mentions.getByRole('button', { name: `${gone}:1`, exact: true });
    await missing.waitFor(); fs.unlinkSync(path.join(H.notesDir, gone)); await missing.click();
    await mentions.getByRole('status').filter({ hasText: /file not found/i }).waitFor();
    check('A vanished indexed result is refused, not recreated', !fs.existsSync(path.join(H.notesDir, gone)) && await nodes() === before);

    await visit(note);
    const late = await p.evaluate(async ({ note, source }) => {
      const sync = window.Ed.sync, call = sync.call, received = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
      sync.call = async req => { const r = await call(req); if ('form' in req && req.buf === note) { received.resolve(); await finish.promise; } return r; };
      try {
        const showing = Promise.resolve(window.L.call('wb-editor-unlinked-mentions'));
        await Promise.race([received.promise, showing.then(() => { throw new Error('No mentions request'); })]);
        await window.__canvas.openView('editor', { kind: 'file', path: source }); finish.resolve(); await showing;
        return window.__canvas.ED.frame?.buffer.id === source && !document.querySelector('dialog[open][aria-label="Indexed unlinked mentions"]');
      } finally { finish.resolve(); sync.call = call; }
    }, { note, source });
    check('Leaving the originating file discards its pending notes index reply', late);

    // Exercise creation by the real notes service without touching the actual day's note.
    await p.clock.setFixedTime(new Date(2091, 3, 5, 12));
    const day = await p.evaluate(() => window.L.call('journal-day-string') as string);
    const journalFile = path.join(H.notesDir, 'journal', `${day}.md`); if (!fs.existsSync(journalFile)) created.push(journalFile);
    await p.getByRole('button', { name: 'Today', exact: true }).click();
    await p.waitForFunction(day => window.__canvas.ED.frame?.buffer.id === `journal/${day}.md`, day);
    const journal = await p.evaluate(() => window.__canvas.ED.frame!.buffer.id);
    check('Editor Today visits the canonical dated file, even when it has no card', fs.existsSync(path.join(H.notesDir, journal)) &&
      await p.locator('#ed-crumb').textContent() === journal && await nodes() === before);
  } finally { await p.close(); fs.rmSync(dir, { recursive: true, force: true }); for (const file of created) fs.rmSync(file, { force: true }); }
});

await section('Indexed mention selection and wire limits', async () => {
  const p = await dpage(true, { isolated: true }); p.setDefaultTimeout(5000);
  const dir = fs.mkdtempSync(path.join(H.notesDir, 'mention-bounds-')), scope = path.basename(dir);
  const note = `${scope}/beacon.md`, source = `${scope}/log.md`, title = `Beacon-${scope}`;
  const line = `${'a'.repeat(800)} ${title} ${'z'.repeat(800)}`, lines = Array.from({ length: 85 }, (_, i) => `${line} ${i}`);
  lines[1] = `Observed ${title}.`; lines[2] = `Also ${title}.`;
  const dialog = p.getByRole('dialog', { name: 'Indexed unlinked mentions' });
  try {
    fs.writeFileSync(path.join(dir, 'beacon.md'), `---\ntitle: ${title}\n---\n`);
    fs.writeFileSync(path.join(dir, 'log.md'), lines.join('\n'));
    await p.waitForFunction(() => window.__perf?.frame?.online);
    await p.evaluate(async note => {
      const r = await window.Ed.sync.call({ cmd: 'notes-rebuild', args: [], ctx: {} });
      if (r.error) throw new Error(r.error.report);
      await window.__canvas.openView('editor', { kind: 'file', path: note });
    }, note);
    const wire = await p.evaluate(async note => {
      const sync = window.Ed.sync, call = sync.call;
      let bytes = 0, hits = 0;
      sync.call = async req => {
        const reply = await call(req);
        if ('form' in req && req.buf === note) {
          bytes += new TextEncoder().encode(reply.value).length;
          hits += window.L.call('read', [reply.value])[1].length;
        }
        return reply;
      };
      try { await window.L.call('wb-editor-unlinked-mentions'); return { bytes, hits }; }
      finally { sync.call = call; }
    }, note);
    const choice = dialog.getByRole('button', { name: `${source}:2`, exact: true }); await choice.waitFor();
    const rows = dialog.locator('li'), example = (await rows.first().textContent())!, notice = await dialog.getByRole('status').textContent();
    check('The serialized mention reply bounds the row count and excerpt size, shows the match and reports truncation',
      wire.hits === 50 && wire.bytes > 0 && wire.bytes < 45_000 && await rows.count() === 50 && example.includes(title) && example.length < 450 &&
      /first 50|limited to 50/i.test(notice!) && await rows.first().getByRole('button').isDisabled(),
      { wire, exampleLength: example.length, notice });

    // The title still matches, in the same column, but this is no longer the selected line.
    const replacement = path.join(dir, 'replacement');
    lines[1] = lines[1].slice(0, -1) + '!'; fs.writeFileSync(replacement, lines.join('\n'));
    fs.renameSync(replacement, path.join(dir, 'log.md'));
    const before = await p.evaluate(() => JSON.stringify(Object.keys(window.__canvas.S.nodes).sort()));
    await choice.click();
    await p.waitForFunction(source => window.__canvas.ED.frame?.buffer.id === source ||
      /changed|stale/i.test(document.querySelector('dialog[open] [role=status]')?.textContent ?? ''), source);
    const refused = await p.evaluate(() => ({ selected: window.__canvas.ED.frame?.buffer.id,
      notice: document.querySelector('dialog[open] [role=status]')?.textContent,
      nodes: JSON.stringify(Object.keys(window.__canvas.S.nodes).sort()) }));
    check('A same-path replacement whose selected line changed is refused without placing a card',
      refused.selected === note && /changed|stale/i.test(refused.notice ?? '') && refused.nodes === before, refused);

    await p.evaluate(async note => {
      await window.__canvas.openView('editor', { kind: 'file', path: note });
      await window.L.call('wb-editor-unlinked-mentions');
    }, note);
    // Commit a real edit at frame delivery, after any preflight that read the shared replica.
    // Restoring makeFrame inside the probe makes this a one-shot, scoped to this file.
    await p.evaluate(source => {
      const Ed = window.Ed, make = Ed.makeFrame;
      Ed.makeFrame = (host, opts) => {
        const f = make(host, opts);
        if (opts.buffer.id === source) {
          Ed.makeFrame = make;
          Ed.applyOps(opts.buffer, [[0, '', 'New line at handoff\n']], 'local');
        }
        return f;
      };
    }, source);
    await dialog.getByRole('button', { name: `${source}:3`, exact: true }).click();
    await p.waitForFunction(source => window.__canvas.ED.frame?.buffer.id === source ||
      /changed/i.test(document.querySelector('#ed-host .fr-off')?.textContent ?? ''), source);
    check('Editing the verified replica during frame delivery cannot apply the obsolete mention position',
      await p.evaluate(source => window.__canvas.ED.frame?.buffer.id !== source &&
        /changed/i.test(document.querySelector('#ed-host .fr-off')?.textContent ?? ''), source));
  } finally { await p.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});
