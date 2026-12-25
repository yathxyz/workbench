import fs from 'node:fs';
import path from 'node:path';
import { H, ORIGIN, barOf, moveCard, settled, tidied, webRestart } from '../daemon.mts';
import { caddyMode } from '../caddy.mts';
import { ROOT, TMP, check, section, shot, state, until, watchErrors } from '../shared.mts';

// N113: an open page is told when the server has another version of the page.
await section('The server has a new version of the page', async () => {
  const config = path.join(path.dirname(H.apiTokenFiles.near), 'web.json'), before = fs.readFileSync(config, 'utf8');
  const build = fs.readFileSync(path.join(ROOT!, 'build.txt'), 'utf8').trim();
  // The same page under another build name, or as a server from before the notice serves it, without a name.
  const deploy = async (name: string | null) => {
    const dir = fs.mkdtempSync(path.join(TMP, 'web-'));
    for (const f of fs.readdirSync(ROOT!)) if (!/^(app\.js(\.gz)?|build\.txt)$/.test(f)) fs.symlinkSync(path.join(ROOT!, f), path.join(dir, f));
    fs.writeFileSync(path.join(dir, 'app.js'), fs.readFileSync(path.join(ROOT!, 'app.js'), 'utf8').replaceAll(build, name ?? '') + `\ndocument.documentElement.dataset.n113 = '${name}';\n`);
    if (name) fs.writeFileSync(path.join(dir, 'build.txt'), name + '\n');
    fs.writeFileSync(config, JSON.stringify({ ...JSON.parse(before), webRoot: dir }));
    await reconnected();
  };
  const context = await state.browser.newContext({ serviceWorkers: 'allow', viewport: { width: 1500, height: 950 } });
  const p = await context.newPage(); watchErrors(p);
  let asked = 0; p.on('dialog', d => { asked++; void d.dismiss(); });
  // Restarts the web server and waits for what it says on the new connection.
  const reconnected = async () => {
    await p.evaluate(() => { window.__canvas.NET.hub = null; });
    await webRestart();
    if (!await until(() => p.evaluate(() => !!window.__canvas.NET.hub), 30000)) throw new Error('the page did not connect again');
  };
  const ready = async () => {
    await p.waitForFunction(() => window.__canvas?.BOOTED && window.__perf?.frame?.ready && window.__canvas.NET.hub);
    await p.evaluate(() => { document.body.dataset.n113 = 'open'; });
  };
  const same = () => p.evaluate(() => document.body.dataset.n113 === 'open');
  const running = () => p.evaluate(() => document.documentElement.dataset.n113 ?? 'the first');
  const button = (name: string) => p.locator('#bar').getByRole('button', { name, exact: true });
  const reload = async () => { await button('Reload').click(); await until(async () => !await same(), 30000); await ready(); };
  try {
    await p.goto(ORIGIN + '/'); await ready();
    await p.waitForFunction(() => navigator.serviceWorker.controller?.state === 'activated');
    await until(() => p.evaluate(() => Object.values<BoardNode>(window.__canvas.S.nodes).every(n => n.kind !== 'buffer' || n.buf)), 30000); await settled(p);
    await reconnected();
    check('N113: the same version after a reconnection shows nothing', (await barOf(p)).hidden, await barOf(p));
    await deploy(null);
    check('N113: a server that does not name its version shows nothing', (await barOf(p)).hidden, await barOf(p));

    await deploy('n113-second');
    const told = await barOf(p);
    check('N113: another version is told of, and the page does not reload by itself',
      !told.hidden && told.key === 'version' && /new version/.test(told.text!) && await button('Reload').isVisible() && await same(), told);
    for (const colorScheme of ['light', 'dark'] as const) { await p.emulateMedia({ colorScheme }); await shot(p, 'new-version-' + colorScheme); }
    await button('Later').click();
    const later = await barOf(p); await reconnected();
    check('N113: put off, the notice does not come again for that version', later.hidden && (await barOf(p)).hidden, await barOf(p));

    await deploy('n113-third');
    const next = await barOf(p); let out: Awaited<ReturnType<typeof barOf>>;
    caddyMode('expired');
    try { await moveCard(p, 25); await until(async () => (await barOf(p)).key === 'auth'); out = await barOf(p); } finally { caddyMode('live'); }
    await p.evaluate(() => window.dispatchEvent(new Event('focus')));
    const again = await until(async () => { const b = await barOf(p); return b.key === 'version' && b; });
    check('N113: the version after that is told of, and a bar that matters more stands before it',
      !next.hidden && next.key === 'version' && out.key === 'auth' && !!again && !again.hidden, { next, out, again });

    await settled(p);
    // A save that has no answer yet: one that failed has a bar of its own, before this one.
    let saves = 0, release = () => {}; const released = new Promise<void>(r => { release = r; });
    await context.route('**/api/board', async r => { if (r.request().method() === 'PUT') { saves++; await released; } await r.continue(); });
    await moveCard(p, 30); await until(() => saves);
    await button('Reload').click(); await until(() => asked);
    check('N113: with a change that is not saved the browser asks first, and the page can stay',
      asked === 1 && await same() && (await running()) === 'the first', { asked, running: await running() });
    release(); await settled(p); await context.unroute('**/api/board');

    // The service worker answers from its cache when a file cannot be fetched, and has the old one.
    const app = new URL('app.js', ORIGIN + '/').href;
    await context.route(app, r => r.request().serviceWorker() ? r.abort('failed') : r.continue());
    await reload();
    const old = { running: await running(), bar: await barOf(p) };
    check('N113: when the reload ends with the old program from the cache, the page says so again', old.running === 'the first' && !old.bar.hidden && old.bar.key === 'version', old);
    await context.unroute(app); await reload();
    check('N113: after the reload the page is the new one, nothing was asked, and the notice is gone',
      await running() === 'n113-third' && (await barOf(p)).hidden && asked === 1, { asked, running: await running(), bar: await barOf(p) });
  } finally {
    await tidied(p);
    fs.writeFileSync(config, before); await webRestart();
    await context.close();
  }
});
