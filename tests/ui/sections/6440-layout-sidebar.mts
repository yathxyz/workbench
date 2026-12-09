import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { Page } from 'playwright-core';
import { api, ORIGIN } from '../daemon.mts';
import { check, section, state, webFixtureHost } from '../shared.mts';

const timeout = 8000;
const sidebar = '#v-editor-layout .layout-sidebar';
const fileLines = '#v-editor-layout .layout-group .edwin-frame .ln';
const button = (p: Page, name: string) => p.locator(sidebar).getByRole('button', { name, exact: true });
const status = (p: Page) => p.locator(sidebar + ' .layout-sidebar-status');
const location = (p: Page) => p.locator(sidebar + ' .layout-sidebar-path').innerText();
const showLayout = (p: Page) => p.evaluate(() => window.__canvas.openView('editor-layout'));

async function homeFixture() {
  const res = await api('/api/ls?path=~', { signal: AbortSignal.timeout(timeout) });
  assert.ok(res.ok, 'the fixture has a configured Home directory');
  const { path: home } = await res.json() as { path: string };
  return { home, root: fs.mkdtempSync(path.join(home, 'layout-sidebar-')) };
}

async function boot(p: Page) {
  p.setDefaultTimeout(timeout);
  await p.goto(ORIGIN, { timeout });
  await p.waitForFunction(() => window.__canvas?.BOOTED && window.__perf?.frame?.online, null, { timeout });
}

await section('Editor layout browses real files without making cards', async () => {
  const { home, root } = await homeFixture();
  const p = await state.browser.newPage({ serviceWorkers: 'block' });
  const project = path.join(root, 'project'), slow = path.join(root, 'slow'), missing = path.join(root, 'vanished');
  const body = 'Opened through the real files sidebar';
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const isSlow = (url: URL) => url.pathname === '/api/ls' && url.searchParams.get('path') === slow;
  try {
    for (const dir of [project, slow, missing]) fs.mkdirSync(dir);
    fs.writeFileSync(path.join(project, 'notes.txt'), body + '\n');
    fs.writeFileSync(path.join(slow, 'stale.txt'), 'An older directory\n');
    await p.route(isSlow, async r => { await hold; await r.continue(); });
    await boot(p);
    const before = await p.evaluate(() => Object.keys(window.__canvas.S.nodes).sort());
    await showLayout(p);
    await button(p, path.basename(root)).press('Enter');
    await button(p, 'project').press('Space');
    await button(p, 'notes.txt').waitFor();
    await p.keyboard.press('Tab');
    check('the sidebar lands keyboard focus at the first entry after traversal', await button(p, 'notes.txt').evaluate(b => b === document.activeElement));
    await p.keyboard.press('Enter');
    await p.locator(fileLines).filter({ hasText: body }).waitFor();
    check('the selected file appears in the layout group without a new card', await p.evaluate(ids =>
      JSON.stringify(Object.keys(window.__canvas.S.nodes).sort()) === JSON.stringify(ids), before));

    await button(p, 'Parent directory').click();
    await Promise.all([p.waitForRequest(r => isSlow(new URL(r.url())), { timeout }), button(p, 'slow').click()]);
    await status(p).filter({ hasText: 'Loading files…' }).waitFor();
    await button(p, 'Parent directory').click();
    await button(p, 'project').click();
    await button(p, 'notes.txt').waitFor();
    release();
    await p.waitForFunction(slow => window.__canvas.rgFsList(slow).some((entry: RgEntry) => entry.name === 'stale.txt'), slow, { timeout });
    check('a slow directory response cannot replace a newer listing', await location(p) === project && await button(p, 'stale.txt').count() === 0);

    await button(p, 'Parent directory').click();
    fs.rmdirSync(missing);
    await button(p, 'vanished').click();
    await button(p, 'Retry').waitFor();
    check('a missing directory is shown as a listing failure', (await status(p).innerText()).includes('HTTP'));
    fs.mkdirSync(missing);
    await button(p, 'Retry').click();
    await status(p).filter({ hasText: 'This directory is empty.' }).waitFor();

    await p.reload({ timeout });
    await p.waitForFunction(() => window.__canvas?.BOOTED, null, { timeout });
    await showLayout(p);
    await status(p).filter({ hasText: 'This directory is empty.' }).waitFor();
    check('the sidebar restores its last directory on this device', await location(p) === missing);

    await button(p, 'Places').click();
    await button(p, '~ files').click();
    await button(p, path.basename(root)).waitFor();
    check('Places exposes the configured Home instead of a fixed machine path', await location(p) === home);
    await p.evaluate(project => window.__canvas.openView('ranger', { kind: 'address', addr: 'fs:' + project }), project);
    await showLayout(p);
    await button(p, 'notes.txt').waitFor();
    check('the sidebar starts at the Navigator place being left', await location(p) === project);
  } finally { release(); try { await p.close(); } finally { fs.rmSync(root, { recursive: true, force: true }); } }
});

await section('Editor layout never opens a remote entry as a local file', async () => {
  const { root } = await homeFixture();
  const p = await state.browser.newPage({ serviceWorkers: 'block' });
  const same = 'same-name.txt', remote = new URL(ORIGIN);
  remote.hostname = webFixtureHost;
  try {
    fs.writeFileSync(path.join(root, same), 'An unrelated local file\n');
    await boot(p);
    await p.evaluate(({ remote, root, same }) => {
      const original = window.fetch;
      window.fetch = (input, init) => {
        const u = new URL(input instanceof Request ? input.url : input, window.location.href);
        if (u.origin !== remote || u.pathname !== '/api/ls') return original(input, init);
        return Promise.resolve(Response.json({ path: root, entries: [{ name: same, dir: false }] }));
      };
      window.__canvas.HOSTLIST.push({ name: 'layout-remote', url: remote, token: '' });
    }, { remote: remote.origin, root, same });
    await showLayout(p);
    await button(p, 'Places').click();
    await button(p, '@layout-remote files').click();
    await button(p, same).waitFor();
    check('a remote file is unavailable even when the path exists locally', await location(p) === `@layout-remote ${root}` &&
      await button(p, same).isDisabled() && (await status(p).innerText()).includes('cannot be opened'));
  } finally { try { await p.close(); } finally { fs.rmSync(root, { recursive: true, force: true }); } }
});
