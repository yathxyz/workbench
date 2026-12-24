import { check, section, state, until } from '../shared.mts';
import { ORIGIN } from '../daemon.mts';

// N102: the first load after an update, with one of its files not coming through.
await section('One missing file on the first load after an update', async () => {
  const context = await state.browser.newContext({ serviceWorkers: 'allow' });
  try {
    const p = await context.newPage(); await p.goto(ORIGIN + '/icon.svg');
    await p.evaluate(() => { void navigator.serviceWorker.register('sw.js'); });
    await p.waitForFunction(() => !!navigator.serviceWorker.controller);
    // The new version: each part says so. The worker itself has not changed, as after most updates.
    let broken = true; const served: string[] = [];
    await context.route(u => [ORIGIN + '/', ORIGIN + '/app.js', ORIGIN + '/style.css'].includes(u.href), async r => {
      if (!r.request().serviceWorker()) return r.continue();
      const name = new URL(r.request().url()).pathname.split('/').pop() || 'page';
      if (name === 'app.js' && broken) { served.push(name + ' failed'); return r.abort('connectionreset'); }
      const answer = await r.fetch(), text = await answer.text(); served.push(name);
      await r.fulfill({ response: answer, body: name === 'page' ? text.replace('</head>', '<meta name="new-version"></head>') : name === 'app.js' ? text + '\n;window.__newVersion = true;' : text + '\n:root { --new-version: 1; }' });
    });
    const parts = () => p.evaluate(() => ({ page: !!document.querySelector('meta[name="new-version"]'), script: !!(window as Window & { __newVersion?: boolean }).__newVersion, style: getComputedStyle(document.documentElement).getPropertyValue('--new-version').trim() === '1' }));
    await p.goto(ORIGIN + '/'); const booted = await until(() => p.evaluate(() => window.__canvas?.BOOTED)), mixed = await parts();
    check('N102: the page, its style and its program are of one version', new Set(Object.values(mixed)).size === 1, JSON.stringify({ booted, mixed, served }));
    broken = false; await p.reload(); await until(() => p.evaluate(() => window.__canvas?.BOOTED)); const next = await parts();
    check('N102: the next good load has the new version whole', Object.values(next).every(Boolean), JSON.stringify(next));
  } finally { await context.close(); }
});
