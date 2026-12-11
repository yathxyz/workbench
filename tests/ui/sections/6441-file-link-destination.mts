import fs from 'node:fs';
import path from 'node:path';
import type { Page } from 'playwright-core';
import { api, dpage, H, settled } from '../daemon.mts';
import { check, section, until } from '../shared.mts';

const dir = 'file-link-destination', source = `${dir}/source.md`, target = `${dir}/destination.md`;
const body = 'some context\nanother line\n## unique destination text ^route1\ncard:: basic\ndeck:: file-link-destination\nback:: example';
const third = body.indexOf('##');
const shown = (p: Page, view: string, file: string, pos?: number) => until(() => p.evaluate(({ view, file, pos }) => {
  const pane = document.querySelector<HTMLElement>('#v-' + view);
  return document.body.dataset.view === view && !!pane && !pane.hidden && window.Ed.E.frames.some(f => pane.contains(f.root) &&
    f.buffer.id === file && (pos === undefined || f.point() === pos)) && pane.textContent!.includes('unique destination text');
}, { view, file, pos }), 3000, 25);

await section('File links display contents without implicitly placing cards', async () => {
  const p = await dpage(true, { isolated: true }); p.setDefaultTimeout(5000);
  const folder = path.join(H.notesDir, dir), absolute = path.join(H.notesDir, target);
  let boardPage: string | undefined, ghost: string | undefined, placed: string | undefined;
  try {
    await p.bringToFront();
    fs.mkdirSync(folder);
    // Populate Review through the indexed note writer, not a race between
    // indexing a newly created directory and opening its first replica.
    const append = await api('/api/notes/append', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: target, text: body }) });
    if (!append.ok) throw new Error(`Writing Review fixture: ${append.status} ${await append.text()}`);
    const indexed = await until(async () => fs.existsSync(absolute) && (await (await api('/api/cards')).json()).cards?.some((c: { file: string; deck: string }) => c.file === target && c.deck === dir), 5000, 100);
    if (!indexed) throw new Error('Review fixture not published by the notes index');
    fs.writeFileSync(path.join(H.notesDir, source), '\uFEFF[read](./destination.md::3)');
    fs.writeFileSync(path.join(folder, 'import.org'), '[[file:./destination.md::3][Read the source]]');
    fs.writeFileSync(path.join(folder, 'invalid.md'), Buffer.from([0xff, 0x00]));
    const pdf = path.join(folder, 'not-placed.pdf');
    fs.writeFileSync(pdf, '%PDF-1.7\n');
    await p.waitForFunction(() => window.__perf?.frame?.online);
    const nodes = () => p.evaluate(() => JSON.stringify(Object.keys(window.__canvas.S.nodes).sort()));
    const before = await nodes();
    const open = (view: string, address?: Record<string, string>) => p.evaluate(([view, address]) => window.__canvas.openView(view, address), [view, address] as const);
    const selectFile = () => open('ranger', { kind: 'file', path: absolute });
    await selectFile();
    const selectionOnly = await p.evaluate(() => document.body.dataset.view === 'ranger' &&
      document.querySelector('#rg-cur .rg-row.on .nm')?.textContent === 'destination.md');
    await p.keyboard.press('Enter');
    check('Navigator selects file addresses, but its primary action opens the contents in Editor layout', selectionOnly &&
      await shown(p, 'editor-layout', target) && await nodes() === before);

    const note = (line: number) => p.evaluate(({ target, line }) => window.__canvas.noteOpen({ path: target, line }), { target, line });
    const lineInLayout = await note(3) && await shown(p, 'editor-layout', target, third);
    await open('editor', { kind: 'file', path: source });
    const followMarkdown = (selector: string) => p.evaluate(selector => {
      const frame = window.Ed.E.frames.find(f => f.root.closest(selector))!;
      frame.setPoint(2);
      frame.focus();
      window.Ed.feedKey('<cmd:wiki-follow>');
    }, selector);
    await followMarkdown('#v-editor');
    const retainedEditor = await shown(p, 'editor', target, third);
    const noteBackToFirst = await note(1);
    check('Indexed links keep Editor layout or the old Editor, and Markdown keeps its file link line', lineInLayout && retainedEditor &&
      noteBackToFirst && await shown(p, 'editor', target, 0) && await nodes() === before);

    await open('editor', { kind: 'file', path: `${dir}/import.org` });
    await p.evaluate(() => {
      const frame = window.__canvas.ED.frame!; frame.focus(); frame.setPoint(frame.buffer.text.indexOf('Read the source'));
    });
    await p.keyboard.press('Control+c'); await p.keyboard.press('Control+o');
    check('An Org file link in plain text opens the named file and line from its description',
      await shown(p, 'editor', target, third) && await nodes() === before);

    boardPage = await p.evaluate(async (source): Promise<string> => {
      const C = window.__canvas;
      await C.openView('canvas');
      const card = C.addNode({ kind: 'buffer', name: 'File link origin', buf: source, in: null, x: 60, y: 60, w: 420, h: 300 });
      C.jumpNode(card, 1, () => C.frFocus(card));
      return card.id;
    }, source);
    const selector = `.node[data-id="${boardPage}"]`;
    await p.waitForFunction(selector => window.Ed.E.frame?.focused && window.Ed.E.frame.root.closest(selector), selector);
    const withCard = await nodes();
    await followMarkdown(selector);
    check('A canvas Markdown link opens Editor layout without retargeting the card or creating another',
      await shown(p, 'editor-layout', target, third) && await nodes() === withCard &&
      await p.evaluate(({ id, source }) => window.__canvas.S.nodes[id].buf === source, { id: boardPage, source }));

    ghost = await p.evaluate(async (absolute): Promise<string> => {
      const C = window.__canvas; await C.openView('canvas');
      return C.addNode({ kind: 'ghost', ghost: true, name: 'destination.md', path: absolute, x: 500, y: 60, w: 220, h: 54 }).id;
    }, absolute);
    const withGhost = await nodes();
    const openedGhost = await p.evaluate(id => window.__canvas.ghostOpen(window.__canvas.S.nodes[id]), ghost);
    const refused = await p.evaluate(async file => {
      const opened = await window.__canvas.noteOpen({ path: file, line: 1 });
      return !opened && /not UTF-8/.test(document.querySelector('#toast')?.textContent || '');
    }, `${dir}/invalid.md`);
    check('Text ghosts stay in place and refused files create no board cards', openedGhost === true && refused && await nodes() === withGhost);

    // Edwin itself can edit Latin-1. Even an already-live, writable replica
    // reached by an absolute alias is not a UTF-8 Workbench page.
    const latin = `${dir}/latin.txt`, latinPath = path.join(H.notesDir, latin);
    fs.writeFileSync(latinPath, Buffer.from('caf\xe9\n', 'latin1'));
    const refusedLive = await p.evaluate(async ({ latin, latinPath }) => {
      const b = await window.Ed.sync.open(latin);
      try {
        const n = await window.__canvas.frFileOpen(latinPath, { x: 0, y: 0 });
        return n === null && b.shared && b.text === 'café\n' && /not UTF-8 text/.test(document.querySelector('#toast')?.textContent || '');
      } finally { window.Ed.sync.close(b); }
    }, { latin, latinPath });
    check('An explicitly placed file must be UTF-8, even when Edwin already visits it as Latin-1', refusedLive && await nodes() === withGhost);
    const refusedEditor = await p.evaluate(async file => {
      const opened = await window.__canvas.noteOpen({ path: file, line: 1 });
      return !opened && /not UTF-8 text/.test(document.querySelector('#toast')?.textContent || '') &&
        !window.Ed.E.frames.some(f => f.buffer.id === file);
    }, latin);
    check('Editor links also refuse writable non-UTF-8 files without mounting a frame', refusedEditor);

    await open('review');
    await p.locator('#rv-deck').selectOption(dir);
    await p.waitForFunction(target => document.querySelector('#rv-srcfile')?.textContent?.startsWith(target + ':') &&
      !document.querySelector<HTMLButtonElement>('#rv-open')?.disabled, target);
    await p.locator('#rv-open').press('Enter');
    check('Review opens the source block itself, not a Navigator selection or a canvas card',
      await shown(p, 'editor-layout', target, third) && await nodes() === withGhost);
    await open('review'); await p.locator('#v-review').focus(); await p.keyboard.press('o');
    check('Review o opens the same source block as the native button', await shown(p, 'editor-layout', target, third) && await nodes() === withGhost);

    await open('canvas');
    const specialId = 'name:*File link display*';
    const reply = await p.evaluate(() => window.Ed.sync.call({
      form: '(%show-special "*File link display*" "daemon diagnostic example")', ctx: {},
    }));
    const displayed = await until(() => p.evaluate(id => document.body.dataset.view === 'editor-layout' &&
      window.Ed.E.frames.some(f => f.root.closest('#v-editor-layout') && f.buffer.id === id && f.buffer.text === 'daemon diagnostic example'), specialId), 3000, 25);
    check('A daemon display request opens its replica in the editor rather than placing a board card',
      reply.value === JSON.stringify(specialId) && displayed && await nodes() === withGhost, reply);

    await open('ranger', { kind: 'file', path: pdf }); await p.keyboard.press('Enter');
    const pdfDialog = p.getByRole('dialog', { name: 'Open PDF' });
    await pdfDialog.waitFor({ state: 'visible' });
    check('An ordinary PDF link offers an explicit add action without placing a card', await nodes() === withGhost &&
      await pdfDialog.getByRole('button', { name: 'Add PDF to canvas' }).isVisible());
    await pdfDialog.getByRole('button', { name: 'Cancel' }).click();

    await selectFile(); await p.keyboard.press('o');
    placed = await until(() => p.evaluate(target => Object.values<BoardNode>(window.__canvas.S.nodes).find(n => n.kind === 'buffer' && n.buf === target)?.id, target), 3000, 25) || undefined;
    check('Navigator still places a text file on the canvas when explicitly requested', !!placed &&
      await p.evaluate(() => document.body.dataset.view === 'canvas'));
  } finally {
    try {
      await p.evaluate(ids => { for (const id of ids) if (id) window.__canvas.removeNode(id); }, [boardPage, ghost, placed]);
      await settled(p);
    } finally { await p.close(); fs.rmSync(folder, { recursive: true, force: true }); }
  }
});
