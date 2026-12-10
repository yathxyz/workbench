import fs from 'node:fs';
import path from 'node:path';
import type { Page } from 'playwright-core';
import { dpage, H, ORIGIN, settled } from '../daemon.mts';
import { artifactContent, artifactFrame, check, section, state, until } from '../shared.mts';

const layout = '#v-editor-layout';
const groupSelector = `${layout} .layout-groups .layout-group`;
const groups = (p: Page) => p.locator(groupSelector);
const button = (p: Page, name: string) => p.locator(layout).getByRole('button', { name, exact: true });
const selected = (p: Page, group: number) => groups(p).nth(group).getByRole('tab', { selected: true });
const show = (p: Page) => p.evaluate(() => window.__canvas.openView('editor-layout'));
const open = (p: Page, file: string, line?: number) => p.evaluate(({ file, line }) =>
  window.__canvas.openView('editor-layout', { kind: 'file', path: file, ...(line === undefined ? {} : { line }) }), { file, line });
const chord = async (p: Page, key: string) => { await p.keyboard.press('Control+c'); await p.keyboard.press('l'); await p.keyboard.press(key); };
const options = { viewport: { width: 1500, height: 950 }, serviceWorkers: 'block' } as const;
const booted = (p: Page) => p.waitForFunction(() => window.__canvas?.BOOTED && window.__perf?.frame?.online);

const bounds = (p: Page) => groups(p).evaluateAll(els => els.map(el => {
  const { x, y, width, height, right, bottom } = el.getBoundingClientRect();
  return { x, y, width, height, right, bottom };
}));
const near = (a: number, b: number) => Math.abs(a - b) <= 2;
function share(boxes: Awaited<ReturnType<typeof bounds>>, first: number, second: number, axis: 'width' | 'height') {
  return boxes[first][axis] / (boxes[first][axis] + boxes[second][axis]);
}
const waitSize = (p: Page, first: number, second: number, axis: 'width' | 'height', ratio: number) =>
  until(async () => Math.abs(share(await bounds(p), first, second, axis) - ratio) < 0.02, 5000, 25);
async function resize(p: Page, key: 'PageDown' | 'PageUp') {
  const slider = p.getByRole('slider', { name: 'Split size', exact: true });
  await slider.press(key);
  return Number(await slider.inputValue()) / 100;
}
const focused = (p: Page, index: number) => groups(p).nth(index).evaluate(el =>
  el.getAttribute('data-active') === 'true' && document.activeElement?.closest('.edwin-frame')?.closest('.layout-group') === el);
async function waitFocus(p: Page, index: number) {
  await p.waitForFunction(({ index, groupSelector }) => {
    const group = document.querySelectorAll(groupSelector)[index];
    return group?.getAttribute('data-active') === 'true' && document.activeElement?.closest('.edwin-frame')?.closest('.layout-group') === group;
  }, { index, groupSelector });
}
async function waitFrame(p: Page, index: number, file: string, pos?: number, start?: number) {
  await p.waitForFunction(({ groupSelector, index, file, pos, start }) => {
    const group = document.querySelectorAll(groupSelector)[index];
    const frame = window.Ed?.E.frames.find(f => f.root.isConnected && f.root.closest('.layout-group') === group);
    return frame?.buffer.id === file && (pos === undefined || frame.point() === pos) &&
      (start === undefined || (frame.sel.start === start && frame.root.querySelector('.text .ln')?.getAttribute('data-o') === String(start)));
  }, { groupSelector, index, file, pos, start });
}

await section('Editor layout splits keep independent tabs, positions and geometry', async () => {
  const context = await state.browser.newContext(options);
  const folder = fs.mkdtempSync(path.join(H.notesDir, 'layout-splits-'));
  try {
    const p = await context.newPage(); p.setDefaultTimeout(6000);
    const file = (name: string) => path.join(path.basename(folder), name + '.md');
    const shared = file('shared'), spare = file('spare'), sidebar = file('sidebar'), linked = file('linked');
    const lines = ['[read](./linked.md::3)\n', ...Array.from({ length: 180 }, (_, i) => `Entry ${i + 2}\n`)];
    for (const id of [shared, spare, sidebar, linked]) fs.writeFileSync(path.join(H.notesDir, id), lines.join(''));
    const startOf = (line: number) => lines.slice(0, line - 1).join('').length;
    await p.goto(ORIGIN + '/'); await booted(p); await p.bringToFront();
    await open(p, spare); await open(p, shared);
    await waitFocus(p, 0);
    await chord(p, '3'); await waitFrame(p, 1, shared);
    const row = await bounds(p);
    check('C-c l 3 puts a second group on the right, cloning just the selected tab without moving focus',
      row.length === 2 && row[1].x >= row[0].right - 1 && near(row[0].y, row[1].y) && near(row[0].height, row[1].height) &&
      await focused(p, 0) && await groups(p).nth(0).getByRole('tab').count() === 2 &&
      await groups(p).nth(1).getByRole('tab').count() === 1 && await selected(p, 1).innerText() === shared, row);
    const setPoint = async (index: number, line: number) => {
      await open(p, shared, line); await waitFocus(p, index);
      await p.evaluate(() => {
        window.Ed.feedKey('<cmd:forward-char>');
        window.Ed.feedKey('<cmd:evil-scroll-line-to-top>');
      });
      const start = startOf(line), pos = start + 1;
      await waitFrame(p, index, shared, pos, start);
      return { pos, start };
    };
    await chord(p, 'o'); await waitFocus(p, 1);
    const rightPoint = await setPoint(1, 96);
    await chord(p, 'o'); await waitFocus(p, 0);
    const leftPoint = await setPoint(0, 41);
    await waitFrame(p, 1, shared, rightPoint.pos, rightPoint.start);
    const wide = await resize(p, 'PageUp');
    check('The Split size slider changes the width of the first child',
      wide > share(row, 0, 1, 'width') && await waitSize(p, 0, 1, 'width', wide));

    await p.reload(); await booted(p); await show(p);
    await waitFrame(p, 0, shared, leftPoint.pos, leftPoint.start);
    await waitFrame(p, 1, shared, rightPoint.pos, rightPoint.start);
    const restored = await p.evaluate(selector => {
      const frames = window.Ed.E.frames.filter(f => f.root.isConnected && f.root.closest(selector));
      return frames.length === 2 && frames[0] !== frames[1] && frames[0].buffer.shared && frames[0].buffer === frames[1].buffer &&
        !document.activeElement?.closest('.layout-group .edwin-frame');
    }, groupSelector);
    check('Reload restores one selected tab per visible group and two unfocused Edwin frames with independent points in the same buffer',
      restored && await selected(p, 0).innerText() === shared && await selected(p, 1).innerText() === shared);
    check('The resized split is restored on the same device', await waitSize(p, 0, 1, 'width', wide));
    await selected(p, 0).click(); await waitFocus(p, 0);
    await chord(p, 'o'); await waitFocus(p, 1);
    await waitFrame(p, 0, shared, leftPoint.pos, leftPoint.start);
    await waitFrame(p, 1, shared, rightPoint.pos, rightPoint.start);

    const peer = await context.newPage(); peer.setDefaultTimeout(6000);
    await peer.goto(ORIGIN + '/'); await booted(peer); await show(peer);
    await waitFrame(peer, 0, shared, leftPoint.pos, leftPoint.start);
    await waitFrame(peer, 1, shared, rightPoint.pos, rightPoint.start);
    await p.bringToFront();
    await p.evaluate(folder => window.__canvas.openView('ranger', { kind: 'address', addr: 'fs:' + folder }), folder);
    await show(p);
    await selected(p, 1).click(); await waitFocus(p, 1);
    await p.locator(`${layout} .layout-sidebar`).getByRole('button', { name: 'sidebar.md', exact: true }).click();
    await waitFrame(p, 1, sidebar); await waitFocus(p, 1);
    check('A sidebar click opens a tab in the group that was active, leaving the other selection alone',
      await selected(p, 0).innerText() === shared && await selected(p, 1).filter({ hasText: /sidebar\.md$/ }).count() === 1 &&
      await groups(p).nth(0).getByRole('tab', { name: /sidebar\.md$/ }).count() === 0);
    await selected(p, 0).click(); await waitFocus(p, 0);
    await p.evaluate(() => {
      window.Ed.E.frame!.setPoint(2);
      window.Ed.feedKey('<cmd:wiki-follow>');
    });
    await waitFrame(p, 0, linked, startOf(3)); await waitFocus(p, 0);
    check('An Edwin file link opens at its line in the originating group, not the sidebar’s last destination',
      await selected(p, 0).filter({ hasText: /linked\.md$/ }).count() === 1 &&
      await selected(p, 1).filter({ hasText: /sidebar\.md$/ }).count() === 1 && await groups(p).nth(1).getByRole('tab', { name: /linked\.md$/ }).count() === 0);

    const beforeNested = await bounds(p);
    await chord(p, '2'); await waitFrame(p, 1, linked);
    const nested = await bounds(p);
    check('C-c l 2 splits just the active group below and leaves its right-hand neighbour full-height',
      nested.length === 3 && nested[1].y >= nested[0].bottom - 1 && near(nested[0].x, nested[1].x) &&
      near(nested[0].width, nested[1].width) && near(nested[2].y, nested[0].y) && near(nested[2].bottom, nested[1].bottom) &&
      near(nested[2].x, beforeNested[1].x) && near(nested[2].width, beforeNested[1].width) && await focused(p, 0), nested);
    const short = await resize(p, 'PageDown');
    check('Split size acts on the nearest split, not an outer split', short < share(nested, 0, 1, 'height') &&
      await waitSize(p, 0, 1, 'height', short) && await waitSize(p, 0, 2, 'width', wide));
    await waitFrame(peer, 0, shared, leftPoint.pos, leftPoint.start);
    await waitFrame(peer, 1, shared, rightPoint.pos, rightPoint.start);
    check('Another window starts from the saved layout but does not follow live tab or split changes',
      await groups(peer).count() === 2 && await selected(peer, 0).innerText() === shared && await selected(peer, 1).innerText() === shared &&
      await waitSize(peer, 0, 1, 'width', wide));
    // Move from the upper-left frame to the lower-left and right frames, then wrap to the top.
    await selected(p, 0).click(); await waitFocus(p, 0);
    for (const index of [1, 2, 0, 1]) { await chord(p, 'o'); await waitFocus(p, index); }
    await chord(p, '0');
    await groups(p).nth(2).waitFor({ state: 'detached' });
    await waitFrame(p, 0, linked, startOf(3)); await waitFrame(p, 1, sidebar);
    await waitFocus(p, 0);
    const closed = await bounds(p);
    check('C-c l 0 removes the active group and its sibling expands without losing its selected tab or other tabs',
      closed.length === 2 && near(closed[0].height, closed[1].height) && await groups(p).nth(0).getByRole('tab').count() === 3 &&
      await selected(p, 0).filter({ hasText: /linked\.md$/ }).count() === 1 && await selected(p, 1).filter({ hasText: /sidebar\.md$/ }).count() === 1, closed);
    await peer.close();

    const device = await state.browser.newPage(options); device.setDefaultTimeout(6000);
    try {
      await device.goto(ORIGIN + '/'); await booted(device); await show(device);
      check('A different device starts without the other device’s splits or tabs',
        await groups(device).count() === 1 && await groups(device).getByRole('tab', { name: shared, exact: true }).count() === 0);
      await button(device, 'Split right').click(); await groups(device).nth(1).waitFor();
      check('A different device uses its own split size', await waitSize(device, 0, 1, 'width', share(row, 0, 1, 'width')));
    } finally { await device.close(); }
  } finally { await context.close(); fs.rmSync(folder, { recursive: true, force: true }); }
});

await section('Editor layout splits do not reload a live artifact iframe', async () => {
  const p = await dpage(true, { isolated: true }); p.setDefaultTimeout(6000);
  let id: string | undefined;
  try {
    await p.bringToFront();
    id = await p.evaluate(() => window.__canvas.addNode({
      kind: 'artifact', name: 'Live split source', x: 60, y: 120, w: 340, h: 270, capabilities: {},
      html: '<input aria-label="Source state"><script>document.querySelector("input").value = "At startup"</script>',
    }).id);
    await show(p);
    await button(p, 'Open artifact…').click();
    await p.locator('#pal-list .pi').filter({ hasText: 'Live split source' }).click();
    const probe = (index: number) => artifactContent(groups(p).nth(index).locator('iframe')).getByRole('textbox', { name: 'Source state' });
    await probe(0).fill('State typed into the original');
    const original = await artifactFrame(groups(p).nth(0).locator('iframe'));
    await button(p, 'Split below').click(); await probe(1).waitFor();
    check('Splitting a live artifact starts an independent copy without re-executing the original source',
      original && !original.isDetached() && await probe(0).inputValue() === 'State typed into the original' &&
      await probe(1).inputValue() === 'At startup');
    await selected(p, 1).click();
    await button(p, 'Close group').click(); await groups(p).nth(1).waitFor({ state: 'detached' });
    check('Closing the copy keeps the original live iframe and its typed state',
      original && !original.isDetached() && await probe(0).inputValue() === 'State typed into the original');
  } finally {
    try {
      if (id) await p.evaluate(id => window.__canvas.removeNode(id), id);
      await settled(p);
    } finally { await p.close(); }
  }
});
