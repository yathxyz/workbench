import type { Page } from 'playwright-core';
import { ORIGIN } from '../daemon.mts';
import { check, section, state, until } from '../shared.mts';

const timeout = 2500;
const seen = (p: Page, selector: string, text: string) => until(() => p.locator(selector).textContent({ timeout: 100 }).then(s => s === text), timeout, 25);
const at = (p: Page, address: string) => until(() => p.evaluate(addr => document.body.dataset.view === 'ranger' && document.querySelector('#rg-path')?.textContent?.startsWith(addr + '/'), address), timeout, 25);
const open = (p: Page, address: string) => p.evaluate(addr => window.__canvas.goAddr(addr), address);
const boot = (p: Page) => p.waitForFunction(() => window.__canvas?.BOOTED, null, { timeout });
function gate() {
  let release!: () => void;
  const held = new Promise<void>(r => { release = r; });
  return { held, release };
}

await section('Navigator listing states and retry', async () => {
  const p = await state.browser.newPage({ serviceWorkers: 'block' });
  const first = gate(), retry = gate();
  let attempts = 0;
  try {
    await p.clock.install();
    await p.route(u => u.pathname === '/api/ls', async r => {
      const path = new URL(r.request().url()).searchParams.get('path');
      if (path === '/waiting') {
        if (++attempts === 1) {
          await first.held;
          return r.fulfill({ status: 503, json: { error: 'temporarily unavailable' } });
        }
        await retry.held;
      }
      await r.fulfill({ json: { path, entries: [] } });
    });
    await p.goto(ORIGIN, { timeout }); await boot(p);
    await open(p, 'fs:/waiting');
    check('a pending listing says loading, not empty', await seen(p, '#rg-cur .rg-empty', 'loading…'));
    first.release();
    check('a failed listing offers a retry instead of saying empty', await seen(p, '#rg-cur button', 'Retry'));
    await p.clock.runFor(2500);
    check('an idle failed listing does not retry on its own', attempts === 1, attempts);
    await open(p, 'tag:');
    await open(p, 'fs:/waiting');
    check('revisiting a failed listing starts a new request', await until(() => attempts === 2, timeout, 25), attempts);
    check('retry is pending until it resolves', await seen(p, '#rg-cur .rg-empty', 'loading…'));
    retry.release();
    check('a successful empty listing says empty', await seen(p, '#rg-cur .rg-empty', 'empty'));
    await open(p, 'tag:');
    await open(p, 'fs:/waiting');
    check('revisiting a successful empty listing reuses it', await seen(p, '#rg-cur .rg-empty', 'empty') && attempts === 2, attempts);
  } finally { first.release(); retry.release(); await p.close(); }
});

await section('Navigator directory previews distinguish failures and retry from the keyboard', async () => {
  const p = await state.browser.newPage({ serviceWorkers: 'block' });
  const request = gate();
  let attempts = 0;
  try {
    await p.route(u => u.pathname === '/api/ls', async r => {
      const path = new URL(r.request().url()).searchParams.get('path');
      if (path === '/preview/child' && ++attempts === 1) {
        await request.held;
        return r.fulfill({ status: 503, json: { error: 'temporarily unavailable' } });
      }
      await r.fulfill({ json: { path, entries: path === '/preview' ? [{ name: 'child', dir: true }] : [] } });
    });
    await p.goto(ORIGIN, { timeout }); await boot(p);
    await open(p, 'fs:/preview');
    check('a pending directory preview says loading', await seen(p, '#rg-prev .rg-empty', 'loading…'));
    request.release();
    check('a failed directory preview offers a retry', await seen(p, '#rg-prev button', 'Retry'));
    const retry = p.locator('#rg-prev button', { hasText: 'Retry' });
    if (await retry.count()) await retry.press('Space', { timeout });
    check('the preview Retry button works from the keyboard', await seen(p, '#rg-prev .rg-empty', 'empty') && attempts === 2, attempts);
    await p.keyboard.press('Enter');
    check('Enter opens the retried directory using the successful listing', await seen(p, '#rg-cur .rg-empty', 'empty') && attempts === 2, attempts);
  } finally { request.release(); await p.close(); }
});

await section('Navigator selects only the current cold target', async () => {
  const p = await state.browser.newPage({ serviceWorkers: 'block' });
  const older = gate(), newer = gate(), left = gate(), home = gate();
  try {
    await p.route(u => u.pathname === '/api/ls', async r => {
      const path = new URL(r.request().url()).searchParams.get('path')!;
      const hold = path === '/older' ? older : path === '/newer' ? newer : path === '/left' ? left : path === '~' ? home : undefined;
      if (hold) await hold.held;
      await r.fulfill({ json: { path: path === '~' ? '/home/test' : path, entries: hold ? ['first', 'second', 'third'].map(name => ({ name, dir: false })) : [] } });
    });
    await p.route(u => u.pathname === '/api/cat', r => r.fulfill({ json: { text: '' } }));
    await p.goto(ORIGIN, { timeout }); await boot(p);
    const go = (dir: string, file: string) => p.evaluate(([dir, file]) => {
      void window.__canvas.openView('ranger', { kind: 'address', addr: 'fs:' + dir, select: 'fs:' + dir + '/' + file }).catch(() => {});
    }, [dir, file]);
    const selected = (key: string) => until(() => p.locator('#rg-cur .rg-row.on').getAttribute('data-key', { timeout: 100 }).then(k => k === key), timeout, 25);
    const oldRequest = p.waitForRequest(u => new URL(u.url()).searchParams.get('path') === '/older', { timeout });
    await go('/older', 'third'); await oldRequest;
    await go('/newer', 'second');
    await go('/newer', 'third');
    newer.release();
    check('the latest target for a shared cold listing selects the requested row', await selected('fs:/newer/third'));
    const oldResponse = p.waitForResponse(r => new URL(r.url()).searchParams.get('path') === '/older', { timeout });
    older.release(); await (await oldResponse).finished();
    check('a stale cold address target does not take over a newer selection', await selected('fs:/newer/third'));
    await open(p, 'fs:/older');
    check('a stale cold address target did not change that directory’s selection either', await selected('fs:/older/first'));
    const leftRequest = p.waitForRequest(u => new URL(u.url()).searchParams.get('path') === '/left', { timeout });
    await go('/left', 'third'); await leftRequest;
    await p.evaluate(async () => {
      await window.__canvas.openView('canvas');
      await window.__canvas.openView('ranger');
    });
    left.release();
    check('leaving and reopening the navigator discards its pending selection', await selected('fs:/left/first'));
    const file = p.evaluate(() => window.__canvas.openView('ranger', { kind: 'file', path: '~/third' }).then(() => '', (e: Error) => e.message));
    await p.waitForFunction(() => document.querySelector('#rg-path')?.textContent === 'fs:~', null, { timeout });
    home.release();
    const error = await file;
    check('a cold file target selects its row after home is resolved to the real path', !error && await selected('fs:/home/test/third'), error);
  } finally { older.release(); newer.release(); left.release(); home.release(); await p.close(); }
});

await section('Inherited names are ordinary relative filesystem addresses', async () => {
  const p = await state.browser.newPage({ serviceWorkers: 'block' });
  const names = ['constructor', 'toString', '__proto__'];
  try {
    await p.clock.install();
    await p.route('**/api/board', r => r.fulfill(r.request().method() === 'GET'
      ? { json: { v: 5, side: true, nodes: {}, edges: [], strokes: [], shapes: [], views: {}, cam: { x: 0, y: 0, z: 1 } }, headers: { etag: '"navigator"' } }
      : { status: 204, headers: { etag: '"saved"' } }));
    await p.route(u => u.pathname === '/api/ls', r => {
      const path = new URL(r.request().url()).searchParams.get('path');
      return r.fulfill({ json: { path: '/test/' + path, entries: [{ name: 'listed', dir: false }] } });
    });
    await p.route(u => u.pathname === '/api/cat', r => r.fulfill({ json: { text: '' } }));
    await p.goto(ORIGIN + '/#fs:' + names[0], { timeout }); await boot(p);
    // Include delayed startup work: a restored dock must not take the navigator's keys.
    await p.clock.runFor(100);
    for (const [i, name] of names.entries()) {
      const error = i ? await open(p, 'fs:' + name).then(() => '', (e: Error) => e.message) : '';
      check(`relative fs:${name} is listed`, !error && await at(p, 'fs:' + name) && await seen(p, '#rg-cur .nm', 'listed'), error);
      await p.keyboard.press('ArrowLeft');
      check(`ArrowLeft leaves the single-component relative path fs:${name}`,
        await until(() => p.evaluate(() => document.querySelector('#rg-path')?.textContent?.startsWith('workspace › ')), timeout, 25));
    }
  } finally { await p.close(); }
});

function hashFixtures(p: Page) {
  return Promise.all([
    p.route(u => u.pathname === '/api/ls', r => {
      const path = new URL(r.request().url()).searchParams.get('path');
      return r.fulfill({ json: { path, entries: [{ name: 'listed', dir: false }] } });
    }),
    p.route(u => u.pathname === '/api/cat', r => r.fulfill({ json: { text: '' } })),
  ]);
}

await section('Navigator URL fragments round-trip through reload and history', async () => {
  const p = await state.browser.newPage({ serviceWorkers: 'block' });
  const addresses = ['fs:/percent% path', 'fs:/number#sign', 'fs:/literal%23'];
  try {
    await hashFixtures(p);
    await p.goto(ORIGIN, { timeout }); await boot(p);
    for (const addr of addresses) {
      await open(p, addr);
      check(`the fragment for ${addr} decodes exactly once`, await p.evaluate(addr => {
        try { return decodeURIComponent(location.hash.slice(1)) === addr && !location.hash.slice(1).includes('#'); }
        catch { return false; }
      }, addr), p.url());
    }
    await p.reload({ timeout }); await boot(p);
    check('reload restores a path with a literal percent escape in its name', await at(p, addresses[2]), p.url());
    for (const addr of addresses.slice(0, -1).reverse()) {
      await p.goBack({ timeout });
      check(`Back restores ${addr}`, await at(p, addr), p.url());
    }
    for (const addr of addresses.slice(1)) {
      await p.goForward({ timeout });
      check(`Forward restores ${addr}`, await at(p, addr), p.url());
    }
  } finally { await p.close(); }
});

await section('Navigator accepts older links and ignores malformed fragments', async () => {
  const p = await state.browser.newPage({ serviceWorkers: 'block' });
  const faults: string[] = [];
  p.on('pageerror', e => faults.push(e.message));
  try {
    await hashFixtures(p);
    await p.goto(ORIGIN + '/#fs:/invalid%Q', { timeout }); await boot(p);
    const setHash = (hash: string) => p.evaluate(hash => new Promise<void>((resolve, reject) => {
      const changed = () => { clearTimeout(timer); resolve(); };
      const timer = setTimeout(() => { removeEventListener('hashchange', changed); reject(new Error('No hashchange')); }, 1500);
      addEventListener('hashchange', changed, { once: true });
      location.hash = hash;
    }), hash);
    await setHash('fs:/after%20boot');
    check('a malformed fragment leaves the hash listener available after boot', await at(p, 'fs:/after boot') && !faults.length, [...faults]);
    await p.goto(ORIGIN + '/?legacy=1#fs:/old%20path#section', { timeout }); await boot(p);
    faults.length = 0; // Isolate errors reported by the hashchange listener.
    check('a legacy readable fragment restores its spaces and literal hash', await at(p, 'fs:/old path#section'));
    await setHash('fs:/invalid%E0%A4');
    check('a malformed hashchange neither moves the navigator nor throws', p.url().endsWith('%E0%A4') && await at(p, 'fs:/old path#section') && !faults.length, [...faults]);
    await setHash(encodeURIComponent('fs:/earlier encoded path'));
    check('a fully encoded legacy fragment still works after a malformed one', await at(p, 'fs:/earlier encoded path'));
  } finally { await p.close(); }
});
