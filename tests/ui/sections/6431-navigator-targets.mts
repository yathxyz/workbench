import type { Page } from 'playwright-core';
import { ORIGIN } from '../daemon.mts';
import { check, section, state, until } from '../shared.mts';

const timeout = 2500;
const target = (p: Page, t: { kind: 'address'; addr: string; select: string } | { kind: 'file'; path: string }) =>
  p.evaluate(t => window.__canvas.openView('ranger', t).then(() => null, (e: Error) => e.message), t);
const selected = (p: Page, key: string) => until(() => p.evaluate(key => document.querySelector<HTMLElement>('#rg-cur .rg-row.on')?.dataset.key === key, key), timeout, 25);

await section('Navigator address targets validate their requested row', async () => {
  const p = await state.browser.newPage({ serviceWorkers: 'block' });
  let release!: () => void;
  const home = new Promise<void>(r => { release = r; });
  try {
    await p.route(u => u.pathname === '/api/ls', async r => {
      const path = new URL(r.request().url()).searchParams.get('path');
      if (path === '/unavailable') return r.fulfill({ status: 503 });
      if (path === '~') await home;
      await r.fulfill({ json: { path: path === '~' ? '/home/review' : path, entries: path === '~' ? [
        { name: 'first.txt', dir: false }, { name: 'second.txt', dir: false },
      ] : [] } });
    });
    await p.route(u => u.pathname === '/api/cat', r => r.fulfill({ json: { text: '' } }));
    await p.goto(ORIGIN, { timeout }); await p.waitForFunction(() => window.__canvas?.BOOTED, null, { timeout });
    const address = (addr: string, select: string) => target(p, { kind: 'address', addr, select });
    const homeRequest = p.waitForRequest(u => new URL(u.url()).searchParams.get('path') === '~', { timeout });
    const homeTarget = address('fs:~', 'fs:/home/review/second.txt');
    await homeRequest;
    await p.waitForFunction(() => document.querySelector('#rg-cur .rg-empty')?.textContent === 'loading…', null, { timeout });
    release();
    const homeError = await homeTarget;
    check('a cold address target chooses its row by the canonical key', homeError === null && await selected(p, 'fs:/home/review/second.txt'), homeError);

    const missing = await address('fs:~', 'fs:/home/review/missing.txt');
    check('a missing row rejects even after the home alias is resolved', !!missing?.includes('missing.txt') && await selected(p, 'fs:/home/review/second.txt'), missing);
    const board = await address('board:/', 'missing-board-row');
    check('a missing row also rejects for an in-memory address', !!board?.includes('missing-board-row'), board);
    const failed = await address('fs:/unavailable', 'fs:/unavailable/second.txt');
    const file = await target(p, { kind: 'file', path: '/unavailable/second.txt' });
    check('a failed address listing and a failed file listing report the same error', !!file?.includes('HTTP 503') && failed === file, { failed, file });
  } finally { release(); await p.close(); }
});

await section('A superseded address listing failure does not surface', async () => {
  const p = await state.browser.newPage({ serviceWorkers: 'block' });
  let release!: () => void;
  const home = new Promise<void>(r => { release = r; });
  try {
    await p.route(u => u.pathname === '/api/ls', async r => {
      const path = new URL(r.request().url()).searchParams.get('path');
      if (path === '~') {
        await home;
        return r.fulfill({ status: 503, json: { error: 'Old listing failed' } });
      }
      await r.fulfill({ json: { path, entries: [{ name: 'first.txt', dir: false }, { name: 'second.txt', dir: false }] } });
    });
    await p.route(u => u.pathname === '/api/cat', r => r.fulfill({ json: { text: '' } }));
    await p.goto(ORIGIN, { timeout }); await p.waitForFunction(() => window.__canvas?.BOOTED, null, { timeout });
    const homeRequest = p.waitForRequest(u => new URL(u.url()).searchParams.get('path') === '~', { timeout });
    const older = target(p, { kind: 'address', addr: 'fs:~', select: 'fs:/home/review/first.txt' });
    await homeRequest;
    const newer = await target(p, { kind: 'address', addr: 'fs:/home/review', select: 'fs:/home/review/second.txt' });
    release();
    const stale = await older;
    check('the stale alias failure neither rejects nor changes the current selection', newer === null && stale === null && await selected(p, 'fs:/home/review/second.txt'), { newer, stale });
  } finally { release(); await p.close(); }
});
