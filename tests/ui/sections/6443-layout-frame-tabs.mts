import fs from 'node:fs';
import path from 'node:path';
import type { Page } from 'playwright-core';
import { H, ORIGIN, settled } from '../daemon.mts';
import { check, section, state } from '../shared.mts';

const panel = '#v-editor-layout .layout-group [role="tabpanel"]:not([hidden])';
const open = (p: Page, file: string, line: number) => p.evaluate(({ file, line }) =>
  window.__canvas.openView('editor-layout', { kind: 'file', path: file, line }), { file, line });

const read = (p: Page) => p.evaluate(panel => {
  const f = window.Ed.E.frames.find(frame => frame.root.closest(panel));
  return f && { file: f.buffer.id, pos: f.point(), start: f.sel.start,
    shown: Number(f.root.querySelector('.text .ln')?.getAttribute('data-o') ?? -1) };
}, panel);

async function waitState(p: Page, wanted: { file: string; pos: number; start: number }) {
  await p.waitForFunction(({ panel, wanted }) => {
    const f = window.Ed?.E.frames.find(frame => frame.root.closest(panel));
    return f?.buffer.id === wanted.file && f.point() === wanted.pos && f.sel.start === wanted.start &&
      f.root.querySelector('.text .ln')?.getAttribute('data-o') === String(wanted.start);
  }, { panel, wanted });
}

await section('Editor layout tabs restore their own Edwin buffer, point and viewport', async () => {
  const context = await state.browser.newContext({ viewport: { width: 1500, height: 950 }, serviceWorkers: 'block' });
  const p = await context.newPage();
  p.setDefaultTimeout(5000);
  const folder = fs.mkdtempSync(path.join(H.notesDir, 'layout-frame-tabs-'));
  const file = (name: string) => `${path.basename(folder)}/${name}.md`;
  const first = file('first'), second = file('second'), switched = file('switched'), renamed = file('renamed');
  const lines = Array.from({ length: 180 }, (_, i) => `Entry ${String(i + 1).padStart(3, '0')} for the frame tabs\n`);
  const body = lines.join('');
  const startOf = (line: number) => (line - 1) * lines[0].length;
  const group = p.locator('#v-editor-layout .layout-group');
  const text = p.locator(`${panel} .layout-text.edwin-frame`);
  const placeAtTop = async (file: string, line: number) => {
    const start = startOf(line), state = { file, pos: start + 1, start };
    await text.locator('textarea').focus();
    await p.evaluate(() => {
      window.Ed.feedKey('<cmd:forward-char>');
      window.Ed.feedKey('<cmd:evil-scroll-line-to-top>');
    });
    await waitState(p, state);
    return state;
  };
  try {
    for (const name of [first, second, switched]) fs.writeFileSync(path.join(H.notesDir, name), body);
    await p.goto(ORIGIN + '/');
    await p.waitForFunction(() => window.__canvas?.BOOTED && window.__perf?.frame?.online);
    await settled(p);
    const peer = await context.newPage();
    await peer.goto(ORIGIN + '/');
    await peer.waitForFunction(() => window.__canvas?.BOOTED && window.__perf?.frame?.online);
    await open(peer, first, 21);
    await peer.waitForFunction(panel => !!document.querySelector(`${panel} .text .ln`), panel);
    const peerState = await read(peer);
    await p.bringToFront();

    await open(p, first, 53);
    const firstState = await placeAtTop(first, 53);
    await open(p, second, 95);
    const secondState = await placeAtTop(second, 95);
    check('Workbench shows one tab list and one active Edwin presentation',
      await group.getByRole('tablist').count() === 1 && await group.getByRole('tab').count() === 2 && await text.count() === 1);
    await group.getByRole('tab', { name: first, exact: true }).click();
    await waitState(p, firstState);
    await group.getByRole('tab', { name: second, exact: true }).click();
    await waitState(p, secondState);
    check('The other window keeps its open tab, point and rendered viewport', !!peerState &&
      JSON.stringify(await read(peer)) === JSON.stringify(peerState) &&
      await peer.locator('#v-editor-layout').getByRole('tab', { selected: true }).textContent() === first);

    await text.locator('textarea').focus();
    await p.evaluate(async ({ switched, pos }) => {
      const Ed = window.Ed, buffer = await Ed.sync.open(switched);
      window.L.call('switch-to-buffer', [buffer]);
      window.L.call('goto-char', [pos + 1]);
      Ed.scheduleRender();
    }, { switched, pos: startOf(72) });
    const switchedState = await placeAtTop(switched, 72);
    await group.getByRole('tab', { name: switched, exact: true }).waitFor();
    await group.getByRole('tab', { name: first, exact: true }).click();
    await waitState(p, firstState);
    await group.getByRole('tab', { name: switched, exact: true }).click();
    await waitState(p, switchedState);

    const result = await p.evaluate(({ switched, renamed }) => window.Ed.sync.call({
      cmd: 'rename-file', args: [switched, renamed], ctx: {},
    }), { switched, renamed });
    check('Renaming the switched-in file succeeds', !result.error, result.error);
    const renamedState = { ...switchedState, file: renamed };
    await waitState(p, renamedState);
    await group.getByRole('tab', { name: renamed, exact: true }).waitFor();
    await p.reload();
    await p.waitForFunction(() => window.__canvas?.BOOTED);
    await p.evaluate(() => window.__canvas.openView('editor-layout'));
    await waitState(p, renamedState);
    check('The selected tab follows the canonical file after reload without taking editor focus',
      await group.getByRole('tab', { selected: true }).textContent() === renamed &&
      await text.locator('textarea').evaluate(input => input !== document.activeElement));
    await group.getByRole('tab', { name: first, exact: true }).click();
    await waitState(p, firstState);
    check('The inactive tab restores its own point and rendered viewport after reload',
      await group.getByRole('tab', { selected: true }).textContent() === first);
  } finally {
    await context.close(); fs.rmSync(folder, { recursive: true, force: true });
  }
});