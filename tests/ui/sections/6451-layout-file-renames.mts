import fs from 'node:fs';
import path from 'node:path';
import type { Page } from 'playwright-core';
import { H, ORIGIN } from '../daemon.mts';
import { check, section, state, until } from '../shared.mts';

const layout = '#v-editor-layout';
const group = `${layout} .layout-group`;
const panel = '[role="tabpanel"]:not([hidden])';
const online = (p: Page) => p.waitForFunction(() => window.__canvas?.BOOTED && window.__perf?.frame?.online);
const frameId = (p: Page, groupIndex: number) => p.evaluate(({ group, groupIndex, panel }) => {
  const active = document.querySelectorAll(group)[groupIndex]?.querySelector(panel);
  return window.Ed.E.frames.find(frame => active?.contains(frame.root))?.buffer.id;
}, { group, groupIndex, panel });

await section('Editor layout distinguishes a moved file from a replacement at its former path', async () => {
  const p = await state.browser.newPage({ viewport: { width: 1500, height: 950 }, serviceWorkers: 'block' });
  p.setDefaultTimeout(5000);
  const folder = fs.mkdtempSync(path.join(H.notesDir, 'layout-file-move-'));
  const old = path.join(path.basename(folder), 'old.md'), moved = path.join(path.basename(folder), 'moved.md');
  const oldPath = path.join(H.notesDir, old), movedPath = path.join(H.notesDir, moved);
  const before = 'Original file body', replacement = 'Replacement file body', mark = ' edited replacement';
  const command = (name: string) => p.locator(layout).getByRole('button', { name, exact: true });
  const sidebarFile = p.locator(`${layout} .layout-sidebar`).getByRole('button', { name: 'old.md', exact: true });
  const left = p.locator(group).nth(0), right = p.locator(group).nth(1);
  const leftTabs = left.getByRole('tab');
  const liveLines = right.locator(`${panel} .edwin-frame .ln`);
  try {
    fs.writeFileSync(oldPath, before);
    await p.goto(ORIGIN);
    await online(p);
    await p.evaluate(async folder => {
      await window.__canvas.openView('ranger', { kind: 'address', addr: 'fs:' + folder });
      await window.__canvas.openView('editor-layout');
    }, folder);
    await sidebarFile.click();
    await left.locator(`${panel} .edwin-frame .ln`).filter({ hasText: before }).waitFor();
    check('Files opens the original with its canonical replica id', await frameId(p, 0) === old, await frameId(p, 0));
    const parkedIndex = await left.getByRole('tab', { selected: true }).evaluate(tab => Array.from(tab.parentElement!.children).indexOf(tab));
    const parked = leftTabs.nth(parkedIndex);
    await command('Split right').click();
    await liveLines.filter({ hasText: before }).waitFor();
    await command('New tab').click();
    await left.locator(`${panel} .edwin-frame textarea`).waitFor();
    if (await frameId(p, 0) === old) throw new Error('The original tab never parked');

    const result = await p.evaluate(([old, moved]) => window.Ed.sync.call({ cmd: 'rename-file', args: [old, moved], ctx: {} }), [old, moved]);
    if (result.error) throw new Error(`Could not rename fixture: ${JSON.stringify(result.error)}`);
    check('The live Edwin presentation follows the rename', await until(async () => await frameId(p, 1) === moved, 4000), await frameId(p, 1));
    const parkedLabel = await parked.textContent();
    check('The parked tab follows the live replica’s move notification', parkedLabel === moved, parkedLabel);

    fs.writeFileSync(oldPath, replacement);
    await command('Other group').click();
    await sidebarFile.click();
    await liveLines.waitFor();
    const reopened = { id: await frameId(p, 1), text: await liveLines.first().textContent() };
    check('Reopening the old name from Files visits the replacement, not the moved replica',
      reopened.id === old && reopened.text === replacement, JSON.stringify(reopened));
    await right.locator(`${panel} .edwin-frame textarea`).focus();
    await p.keyboard.press('Shift+G'); await p.keyboard.press('Shift+A');
    await p.keyboard.type(mark); await p.keyboard.press('Escape');
    await until(() => [oldPath, movedPath].some(file => fs.readFileSync(file, 'utf8').includes(mark)), 5000);
    const disk = [oldPath, movedPath].map(file => fs.readFileSync(file, 'utf8'));
    check('Edits to the replacement land only at the old name', disk[0] === replacement + mark && disk[1] === before, JSON.stringify(disk));

    await p.reload();
    await online(p);
    await p.evaluate(() => window.__canvas.openView('editor-layout'));
    await liveLines.waitFor();
    check('The selected replacement still opens at its own path after reload', await frameId(p, 1) === old, await frameId(p, 1));
    await parked.click();
    const restoredLines = left.locator(`${panel} .edwin-frame .ln`);
    await restoredLines.waitFor();
    const restored = { id: await frameId(p, 0), text: await restoredLines.first().textContent() };
    check('After reload the formerly parked tab opens the moved original, not the replacement',
      restored.id === moved && restored.text === before, JSON.stringify(restored));
  } finally { try { await p.close(); } finally { fs.rmSync(folder, { recursive: true, force: true }); } }
});

await section('Editor layout follows a directory move with no live file presentation', async () => {
  const p = await state.browser.newPage({ viewport: { width: 1500, height: 950 }, serviceWorkers: 'block' });
  p.setDefaultTimeout(5000);
  const root = fs.mkdtempSync(path.join(H.notesDir, 'layout-directory-move-'));
  const src = path.join(root, 'before'), dst = path.join(root, 'after');
  const oldPath = path.join(src, 'nested.md'), moved = path.join(path.basename(root), 'after', 'nested.md');
  const body = 'Original nested document';
  const lines = p.locator(`${group} ${panel} .edwin-frame .ln`);
  try {
    fs.mkdirSync(src);
    fs.writeFileSync(oldPath, body);
    await p.goto(ORIGIN);
    await online(p);
    await p.evaluate(path => window.__canvas.openView('editor-layout', { kind: 'file', path }), oldPath);
    await lines.filter({ hasText: body }).waitFor();
    await p.locator(layout).getByRole('button', { name: 'New tab', exact: true }).click();
    await p.reload();
    await online(p);
    await p.evaluate(() => window.__canvas.openView('editor-layout'));
    const parked = p.locator(group).getByRole('tab', { selected: false });
    await parked.waitFor();
    await p.evaluate(() => window.__canvas.openView('ranger'));
    // Reload before the hidden layout's debounced save can write the moved tab.
    const now = new Date();
    await p.clock.install({ time: now });
    await p.clock.pauseAt(new Date(+now + 1000));
    const result = await p.evaluate(([src, dst]) => window.__canvas.fsMv(null, src, dst), [src, dst]);
    if (!result.dir) throw new Error(`Could not move fixture directory: ${JSON.stringify(result)}`);
    fs.mkdirSync(src);
    fs.writeFileSync(oldPath, 'Replacement nested document');
    await p.reload();
    await p.clock.resume();
    await online(p);
    await p.evaluate(() => window.__canvas.openView('editor-layout'));
    await parked.click();
    await lines.waitFor();
    const restored = { id: await frameId(p, 0), text: await lines.first().textContent() };
    check('A hidden layout preserves its parked tab’s directory move through an immediate reload',
      restored.id === moved && restored.text === body, JSON.stringify({ result, restored }));
  } finally { try { await p.close(); } finally { fs.rmSync(root, { recursive: true, force: true }); } }
});
