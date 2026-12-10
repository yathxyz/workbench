import assert from 'node:assert/strict';
import type { Page } from 'playwright-core';
import { dpage } from '../daemon.mts';
import { check, section } from '../shared.mts';

const layout = '#v-editor-layout', maxStateLength = 2 * 1024 * 1024;
const openLayout = (p: Page) => p.evaluate(() => window.__canvas.openView('editor-layout'));
const openCanvas = (p: Page) => p.evaluate(async () => {
  try { await window.__canvas.openView('canvas'); } catch (e) { return String(e); }
});
const layoutKey = (p: Page) => p.evaluate(() => `${window.__canvas.viewKey()}:v1:editor-layout`);
const seed = (p: Page, key: string, raw: string) => p.evaluate(({ key, raw }) => localStorage.setItem(key, raw), { key, raw });

await section('Editor layout rejects oversized raw state without parsing it', async () => {
  const p = await dpage(true, { isolated: true });
  try {
    const key = await layoutKey(p);
    const parsedLength = await p.evaluate(async ({ key, maxStateLength }) => {
      const raw = '{"sidebarOpen":false,"sidebar":{"extra":' + '['.repeat(20000) + '0' + ']'.repeat(20000) + '}}' +
        ' '.repeat(maxStateLength);
      // Supply an oversized existing record even on browsers whose storage quota is smaller.
      const get = Storage.prototype.getItem, parse = JSON.parse;
      let parsedLength = 0;
      Storage.prototype.getItem = function (k) { return this === localStorage && k === key ? raw : get.call(this, k); };
      JSON.parse = (...args) => { if (args[0] === raw) parsedLength = raw.length; return parse(...args); };
      try { await window.__canvas.openView('editor-layout'); } finally { Storage.prototype.getItem = get; JSON.parse = parse; }
      return parsedLength;
    }, { key, maxStateLength });
    check('The oversized deeply nested record never reaches JSON.parse', parsedLength === 0, { parsedLength });
    check('The layout falls back to the default open sidebar', await p.locator(layout).getByRole('button', { name: 'Files', exact: true })
      .getAttribute('aria-expanded') === 'true');
  } finally { await p.close(); }
});

await section('Closed Files sidebar storage retains only its location', async () => {
  const p = await dpage(true, { isolated: true });
  const sidebar = { origin: 'fs:~', directory: 'root' };
  try {
    const key = await layoutKey(p);
    await seed(p, key, JSON.stringify({ sidebarOpen: false, sidebar: { ...sidebar, extra: { deep: ['not a location'] } } }));
    await openLayout(p);
    const files = p.locator(layout).getByRole('button', { name: 'Files', exact: true });
    check('The sidebar stays closed on first restore', await files.getAttribute('aria-expanded') === 'false');
    const error = await openCanvas(p);
    const saved = await p.evaluate(key => JSON.parse(localStorage.getItem(key)!).sidebar, key);
    check('Saving a small closed sidebar record drops extraneous fields without losing its location',
      !error && Object.keys(saved).length === 2 && saved.origin === sidebar.origin && saved.directory === sidebar.directory, { saved, error });
    await p.reload();
    await p.waitForFunction(() => window.__canvas?.BOOTED);
    await openLayout(p);
    await files.click();
    check('The retained location can be used after reloading and reopening Files',
      await p.locator(layout + ' .layout-sidebar-path').innerText() === 'Places');
  } finally { await p.close(); }
});

await section('A compact but deeply nested closed sidebar cannot block a view switch', async () => {
  const p = await dpage(true, { isolated: true });
  try {
    const key = await layoutKey(p);
    await seed(p, key, '{"sidebarOpen":false,"sidebar":{"origin":"fs:~","directory":"root","extra":' +
      '['.repeat(20000) + '0' + ']'.repeat(20000) + '}}');
    await openLayout(p);
    const error = await openCanvas(p);
    check('Switching to Canvas succeeds and hides the layout', !error && await p.locator(layout).isHidden(), { error });
  } finally { await p.close(); }
});

await section('A large supported layout restores; an un-restorable update does not replace it', async () => {
  const p = await dpage(true, { isolated: true });
  try {
    const groups = Array.from({ length: 5 }, (_, g) => ({ group: { selected: 0,
      tabs: Array.from({ length: 52 }, (_, t) => ({ target: { kind: 'scratch', id: `Group ${g + 1} Tab ${t + 1}` } })) } }));
    type Tree = typeof groups[number] | { axis: string; fraction: number; first: Tree; second: Tree };
    const tree = groups.slice(1).reduce<Tree>((first, second) => ({ axis: 'row', fraction: 50, first, second }), groups[0]);
    const value = { sidebar: { origin: 'fs:~', directory: 'root' }, sidebarOpen: false, sidebarWidth: 224,
      splits: { tree, active: 0 }, panel: { open: false, height: 220, selected: -1, tabs: [] } };
    let padding = maxStateLength - 2048 - JSON.stringify(value).length;
    for (const { group } of groups) for (const { target } of group.tabs.slice(1)) {
      const n = Math.min(padding, 8192 - target.id.length);
      target.id += 'x'.repeat(n); padding -= n;
    }
    assert.equal(padding, 0);
    const key = await layoutKey(p);
    await seed(p, key, JSON.stringify(value));
    await openLayout(p);
    const panes = p.locator(layout + ' .layout-group');
    check('A large valid record restores every group and tab',
      await panes.count() === 5 && await panes.getByRole('tab').count() === 260);
    // Hide flushes the restorable layout, including positions captured by frames
    // that finished opening. That snapshot, not the original seed, must survive.
    assert.equal(await openCanvas(p), undefined);
    const update = await p.evaluate(async ({ key, maxStateLength }) => {
      const before = localStorage.getItem(key)!, id = 'a'.repeat(8192);
      await window.__canvas.openView('editor-layout', { kind: 'artifact', id });
      const selected = document.querySelector('#v-editor-layout [role=tab][aria-selected=true]')?.textContent;
      await window.__canvas.openView('canvas');
      return { nearLimit: before.length <= maxStateLength && before.length + id.length > maxStateLength,
        added: selected === id, unchanged: localStorage.getItem(key) === before };
    }, { key, maxStateLength });
    check('An update above the restore limit leaves the last restorable snapshot in place',
      update.nearLimit && update.added && update.unchanged, update);
  } finally { await p.close(); }
});
