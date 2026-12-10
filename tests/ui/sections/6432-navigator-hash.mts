import fs from 'node:fs';
import path from 'node:path';
import { ORIGIN } from '../daemon.mts';
import { check, section, state, TMP, until } from '../shared.mts';

const timeout = 2500;

await section('Navigator preserves spaces in filesystem addresses', async () => {
  const p = await state.browser.newPage({ serviceWorkers: 'block' });
  const root = fs.mkdtempSync(path.join(TMP, 'navigator-hash-'));
  const restored = path.join(root, ' leading and trailing '), entered = path.join(root, 'entered path  ');
  try {
    for (const [dir, name] of [[restored.trimEnd(), 'wrong.txt'], [restored, 'restored.txt'], [entered, 'entered.txt']]) {
      fs.mkdirSync(dir); fs.writeFileSync(path.join(dir, name), 'Sample content');
    }
    const selected = (key: string) => until(() => p.evaluate(key => document.querySelector<HTMLElement>('#rg-cur .rg-row.on')?.dataset.key === key, key), timeout, 25);
    await p.goto(ORIGIN + '/#' + encodeURI('fs:' + restored), { timeout });
    await p.waitForFunction(() => window.__canvas?.BOOTED, null, { timeout });
    await p.reload({ timeout });
    await p.waitForFunction(() => window.__canvas?.BOOTED, null, { timeout });
    check('reload restores a real directory with leading and trailing spaces in its name', await selected('fs:' + restored + '/restored.txt'), p.url());

    await p.locator('#v-ranger').focus({ timeout });
    await p.keyboard.press('g'); await p.keyboard.press('a');
    await p.locator('#ask-in').fill('  fs:' + entered, { timeout });
    await p.keyboard.press('Enter');
    check('the address prompt accepts padding before the relation but keeps spaces in the path',
      await selected('fs:' + entered + '/entered.txt') && await p.evaluate(addr => decodeURIComponent(location.hash.slice(1)) === addr, 'fs:' + entered), p.url());
  } finally { await p.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

await section('A superseded hash event cannot take over the Navigator', async () => {
  const p = await state.browser.newPage({ serviceWorkers: 'block' });
  try {
    await p.route(u => u.origin + u.pathname === ORIGIN + '/api/ls', r => r.fulfill({ json: {
      path: new URL(r.request().url()).searchParams.get('path'), entries: [{ name: 'first.txt', dir: false }, { name: 'kept.txt', dir: false }],
    } }));
    await p.route(u => u.origin + u.pathname === ORIGIN + '/api/cat', r => r.fulfill({ json: { text: '' } }));
    await p.goto(ORIGIN + '/#fs:/current', { timeout });
    await p.waitForFunction(() => window.__canvas?.BOOTED, null, { timeout });
    for (const replace of [true, false]) {
      const result = await p.evaluate(async replace => {
        window.__canvas.goAddr('fs:/current');
        await window.__canvas.openView('ranger', { kind: 'address', addr: 'fs:/current', select: 'fs:/current/kept.txt' });
        const current = location.href;
        const delivered = new Promise<string>((resolve, reject) => {
          const changed = (e: HashChangeEvent) => { clearTimeout(timer); resolve(e.newURL); };
          const timer = setTimeout(() => { removeEventListener('hashchange', changed); reject(new Error('No hashchange')); }, 1500);
          addEventListener('hashchange', changed, { once: true });
        });
        location.hash = 'fs:/stale';
        if (replace) history.replaceState(null, '', current);
        else window.__canvas.goAddr('fs:/current');
        const event = await delivered;
        return { event, href: location.href, selected: document.querySelector<HTMLElement>('#rg-cur .rg-row.on')?.dataset.key };
      }, replace);
      check(`a queued event superseded by ${replace ? 'replaceState' : 'explicit navigation'} cannot take over`,
        result.event.endsWith('#fs:/stale') && result.href.endsWith('#fs:/current') && result.selected === 'fs:/current/kept.txt', result);
    }
  } finally { await p.close(); }
});
