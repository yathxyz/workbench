import fs from 'node:fs';
import path from 'node:path';
import { H, ORIGIN, settled } from '../daemon.mts';
import { check, section, state, until } from '../shared.mts';

const panel = '#v-editor-layout [role="tabpanel"]:not([hidden])';
const ms = 6000;

await section('Active layout page tabs keep their reading position across remote removal and undo', async () => {
  const context = await state.browser.newContext({ viewport: { width: 1500, height: 950 }, serviceWorkers: 'block' });
  const a = await context.newPage(), b = await context.newPage();
  const folder = fs.mkdtempSync(path.join(H.notesDir, 'layout-page-undo-'));
  const file = (name: string) => `${path.basename(folder)}/${name}.md`;
  const original = file('original'), replacement = file('replacement'), retargeted = file('retargeted');
  const id = 'layout-page-undo', name = 'Page for layout undo';
  const lines = Array.from({ length: 180 }, (_, i) => `Entry ${String(i + 1).padStart(3, '0')} in the reading fixture\n`);
  const card = (buf: string): PageNode => ({ id, kind: 'buffer', name, buf, snap: lines.slice(0, 12).join('').trimEnd(), x: 200, y: 120, w: 420, h: 300 });
  const boardWith = (buf?: string): Board => ({ v: 5, nodes: buf ? { [id]: card(buf) } : {}, edges: [], strokes: [], shapes: [], views: {}, cam: { x: 0, y: 0, z: 1 } });
  let board = boardWith(original), revision = 0;
  const etag = () => `"layout-page-undo-${revision}"`;
  const sync = () => b.evaluate(tag => window.__canvas.boardChanged(tag), etag());
  const command = (name: string, args: string[] = []) => a.evaluate(async ({ name, args }) => { await window.L.call(name, args); }, { name, args });
  const selectedTab = b.locator('#v-editor-layout').getByRole('tab', { selected: true });
  const toolbar = b.locator('#v-editor-layout .layout-tools').getByRole('button', { name: 'Files', exact: true });
  const textarea = b.locator(`${panel} .edwin-frame textarea`);
  const focusedToolbar = () => toolbar.evaluate(e => e === document.activeElement);
  const read = async (file: string, expected?: { pos: number; start: number }) => {
    const result = await b.waitForFunction(({ panel, file, expected }) => {
      const f = window.Ed.E.frames.find(frame => frame.root.closest(panel));
      if (!f || f.buffer.id !== file) return false;
      const pos = f.point(), start = f.sel.start, shown = f.root.querySelector('.text .ln')?.getAttribute('data-o');
      if (shown !== String(start) || (expected && (expected.pos !== pos || expected.start !== start))) return false;
      return { file, pos, start };
    }, { panel, file, expected });
    const reading = await result.jsonValue();
    if (!reading) throw new Error('The active page did not render');
    return reading;
  };
  const placeAtTop = async (file: string, line: number) => {
    const start = (line - 1) * lines[0].length, pos = start + 1;
    await textarea.focus();
    await b.evaluate(({ panel, pos }) => {
      const f = window.Ed.E.frames.find(frame => frame.root.closest(panel));
      if (!f) throw new Error('No layout frame to scroll');
      f.setPoint(pos);
      window.Ed.feedKey('<cmd:evil-scroll-line-to-top>');
    }, { panel, pos });
    const reading = await read(file, { pos, start });
    await toolbar.focus();
    return reading;
  };
  const missing = () => b.locator(`${panel} .layout-notice`).getByText(`Unknown page: ${id}`, { exact: true }).waitFor();
  const publish = async (buf?: string) => { board = boardWith(buf); revision++; await sync(); };
  try {
    for (const [target, label] of [[original, 'Entry'], [replacement, 'Other'], [retargeted, 'Third']]) {
      fs.writeFileSync(path.join(H.notesDir, target), lines.join('').replaceAll('Entry', label));
    }
    await context.route('**/api/board', route => {
      const get = route.request().method() === 'GET';
      if (!get) { board = route.request().postDataJSON(); revision++; }
      const headers = { etag: etag(), 'x-workbench-board-scope': 'layout-page-undo' };
      return get ? route.fulfill({ json: board, headers }) : route.fulfill({ status: 204, headers });
    });
    for (const p of [a, b]) p.setDefaultTimeout(ms);
    await Promise.all([a.goto(ORIGIN), b.goto(ORIGIN)]);
    await Promise.all([a, b].map(p => p.waitForFunction(() => window.__canvas?.BOOTED && window.__perf?.frame?.online,
      undefined, { timeout: 30000 })));
    await b.bringToFront();
    await b.evaluate(id => window.__canvas.openView('editor-layout', { kind: 'page', id }), id);
    await read(original);
    const before = await placeAtTop(original, 53);
    if (!await settled(b)) throw new Error('The layout tab has a pending board edit');

    const beforeRemove = revision;
    await command('wb-card-remove', [id]);
    if (!await until(() => revision > beforeRemove && !board.nodes[id], ms) || !await settled(a)) throw new Error('Remote removal was not saved');
    await sync();
    await missing();
    check('Adoption keeps the selected page tab and focus on the toolbar while the page is missing',
      await selectedTab.textContent() === id && await textarea.count() === 0 && await focusedToolbar());

    const beforeUndo = revision;
    await command('wb-selection-undo-remove');
    if (!await until(() => revision > beforeUndo && board.nodes[id]?.kind === 'buffer', ms)) throw new Error('Remote undo was not saved');
    await sync();
    const restored = await read(original);
    check('Remote undo restores the exact point and rendered viewport without taking focus',
      restored.pos === before.pos && restored.start === before.start && await selectedTab.textContent() === name && await focusedToolbar(),
      { before, restored });

    await placeAtTop(original, 79);
    await publish();
    await missing();
    await publish(replacement);
    const afterGap = await read(replacement);
    check('A page returning with a different canonical buffer starts fresh without taking focus',
      afterGap.pos === 0 && afterGap.start === 0 && await focusedToolbar(), afterGap);

    await placeAtTop(replacement, 102);
    await publish(retargeted);
    const direct = await read(retargeted);
    check('Retargeting a still-present page also starts the replacement buffer fresh without taking focus',
      direct.pos === 0 && direct.start === 0 && await focusedToolbar(), direct);
  } finally { await context.close(); fs.rmSync(folder, { recursive: true, force: true }); }
});
