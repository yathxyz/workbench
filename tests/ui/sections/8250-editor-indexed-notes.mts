import fs from 'node:fs';
import path from 'node:path';
import { check, section } from '../shared.mts';
import { dpage, H } from '../daemon.mts';

await section('Editor journal and indexed unlinked mentions', async () => {
  const p = await dpage(true, { isolated: true }); p.setDefaultTimeout(5000);
  const dir = fs.mkdtempSync(path.join(H.notesDir, 'indexed-editor-')), scope = path.basename(dir);
  const note = `${scope}/Meridian (field notes).md`, source = `${scope}/expedition.org`, gone = `${scope}/vanished.md`;
  const ignored = `${scope}/.private/unindexed.md`, title = `Meridian-${scope}`, alias = `Beacon-${scope}`;
  const lines = ['#+title: Expedition', `Linked: [[${title}]]`, `Observed ${alias} <b>literally</b>.`];
  const visit = (file: string) => p.evaluate(path => window.__canvas.openView('editor', { kind: 'file', path }), file);
  const nodes = () => p.evaluate(() => JSON.stringify(Object.keys(window.__canvas.S.nodes).sort()));
  const mentions = p.getByRole('dialog', { name: 'Indexed unlinked mentions' });
  const button = p.getByRole('button', { name: 'Indexed mentions', exact: true });
  const created: string[] = [];
  try {
    await p.bringToFront(); await p.waitForFunction(() => window.__perf?.frame?.online);
    fs.mkdirSync(path.join(dir, '.private'));
    for (const [file, text] of [[note, `---\ntitle: ${title}\naliases: [${alias}, ${ignored}]\n---\n${title}`],
      [source, lines.join('\n')], [gone, `Report: ${title}`], [ignored, 'Not in the index.']]) fs.writeFileSync(path.join(H.notesDir, file), text);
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
    check('Following an indexed mention opens the existing Org file on its reported line without placing a card',
      await p.evaluate(() => { const f = window.__canvas.ED.frame!; return f.point() === f.buffer.rope.lineStart(3); }) &&
      await p.locator('#ed-host').getByText(/Observed Beacon-/).first().isVisible() && await nodes() === before);

    await visit(ignored); await button.click();
    await mentions.getByText('This file is not in the notes index.').waitFor();
    check('An unindexed file is not replaced by a different note whose alias matches its path', !await mentions.locator('li').count());
    await mentions.getByRole('button', { name: 'Close' }).click();
    await visit(note); await button.click();
    const missing = mentions.getByRole('button', { name: `${gone}:1`, exact: true });
    await missing.waitFor(); fs.unlinkSync(path.join(H.notesDir, gone)); await missing.click();
    await p.locator('#ed-host .fr-off', { hasText: /file not found/i }).waitFor();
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
    for (const ext of ['org', 'md']) {
      const f = path.join(H.notesDir, 'journal', `${day}.${ext}`); if (!fs.existsSync(f)) created.push(f);
    }
    await p.getByRole('button', { name: 'Today', exact: true }).click();
    await p.waitForFunction(day => { const id = window.__canvas.ED.frame?.buffer.id; return id === `journal/${day}.md` || id === `journal/${day}.org`; }, day);
    const journal = await p.evaluate(() => window.__canvas.ED.frame!.buffer.id);
    check('Editor Today visits the canonical dated file, even when it has no card', fs.existsSync(path.join(H.notesDir, journal)) &&
      await p.locator('#ed-crumb').textContent() === journal && await nodes() === before);
  } finally { await p.close(); fs.rmSync(dir, { recursive: true, force: true }); for (const file of created) fs.rmSync(file, { force: true }); }
});
