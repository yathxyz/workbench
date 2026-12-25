// The local flake check supplies a fresh HOME, a private build sandbox and an overall deadline.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { on, once } from 'node:events';
import { existsSync, lstatSync, readFileSync, readdirSync, unlinkSync, watch } from 'node:fs';
import { request } from 'node:http';
import { createServer } from 'node:net';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { Page } from 'playwright-core';

const [launcher] = process.argv.slice(2);
const home = process.env.HOME!, state = join(home, '.local/state/workbench-local');
assert.equal(process.env.XDG_STATE_HOME, undefined);
assert.ok(!existsSync(state), 'test needs an unused default state directory');
for (const address of ['192.0.2.1', '0.0.0.0']) {
  const refused = spawnSync(launcher, ['--no-open', '--listen-address', address], { encoding: 'utf8', timeout: 10000 });
  assert.ifError(refused.error);
  assert.ok(refused.status !== null && refused.status > 0, `launcher must refuse ${address}`);
  assert.ok(/loopback|--listen-address/i.test(refused.stderr), 'identify the refused address option');
  assert.ok(!refused.stdout, 'must not announce a listening URL');
}

async function exercise(page: Page) {
  await page.locator('body[data-view="canvas"] #toggle-new').click();
  await page.getByRole('button', { name: 'Shell', exact: true }).click();
  const card = page.locator('.node.k-term.active'), choice = page.locator('#pal-list .pi.sel:visible');
  await card.or(choice).first().waitFor();
  if (await choice.isVisible()) await choice.click(); // When there is a shell picker, use its default.
  const rows = card.locator('.xterm-rows');
  await rows.filter({ hasText: /\S/ }).waitFor(); // The shell has printed its first prompt.
  await card.locator('.xterm-helper-textarea').focus();
  const filename = 'local-check.txt';
  await page.keyboard.type(`printf local-note > "$HOME/${filename}" && echo $$ > "$HOME/shell.pid" && echo local-pty-$((6*7))`);
  await page.keyboard.press('Enter');
  await rows.filter({ hasText: 'local-pty-42' }).waitFor(); // Cannot match the echoed command.

  const id = await card.getAttribute('data-id'), name = await card.locator('.hdr .name').innerText();
  assert.ok(id && name, 'identify the newly opened shell');
  async function view(id: string, title: string) {
    await page.locator('#view-name').click();
    await page.locator(`#pal-list [data-command="wb-view-${id}"]`).click();
    const region = page.getByRole('region', { name: title, exact: true });
    await region.waitFor();
    return region;
  }
  const ranger = await view('ranger', 'Navigator');
  await ranger.locator('#rg-cur').getByText('~ files', { exact: true }).click();
  await ranger.locator('#rg-prev').getByText(filename, { exact: true }).waitFor();
  const graph = await view('graph', 'Graph');
  await graph.locator('#g-q').fill(name);
  await graph.locator('#g-q').press('Enter');
  await graph.locator('#g-card pre').filter({ hasText: 'local-pty-42' }).waitFor();
  const outline = await view('outline', 'Outline');
  await outline.locator('.ol-row').filter({ hasText: name }).getByText('real shell', { exact: true }).waitFor();
  const layout = await view('editor-layout', 'Editor layout');
  const files = layout.getByRole('navigation', { name: 'Files' });
  await files.getByRole('button', { name: 'Places', exact: true }).click();
  await files.getByRole('button', { name: '~ files', exact: true }).click();
  await files.getByRole('button', { name: filename, exact: true }).click();
  const frame = layout.getByRole('tabpanel').locator('.edwin-frame');
  const line = frame.locator('.ln'), expected = 'local-note-edited';
  await line.filter({ hasText: 'local-note' }).waitFor();

  // Watch the directory, not the inode: Edwin saves by rename. Subscribe before typing so a
  // fast save can't race the waiter, and reload only once the real edit has reached disk.
  const watcher = watch(home), changes = on(watcher, 'change');
  try {
    await frame.locator('textarea').focus();
    await page.keyboard.press('Shift+A'); // Evil: append to the line.
    await page.keyboard.type('-edited');
    await page.keyboard.press('Escape');
    await line.filter({ hasText: expected }).waitFor();
    // Edwin autosaves notes, not an ordinary file in the user's home.
    await page.keyboard.press('Control+x');
    await page.keyboard.press('Control+s');
    for await (const [, name] of changes) {
      if (name === filename && readFileSync(join(home, filename), 'utf8').includes(expected)) break;
    }
  } finally { watcher.close(); }

  await page.reload();
  await layout.getByRole('tab', { name: new RegExp(`${filename.replace('.', '\\.')}$`), selected: true }).waitFor();
  await line.filter({ hasText: expected }).waitFor();
  return id;
}

// Send an actual HTTP/1.1 handshake. On a 101, close without sending any frames.
function status(base: URL, path: string, headers: Record<string, string> = {}, host = '127.0.0.1') {
  return new Promise<number>((resolve, reject) => {
    const req = request({ host, port: base.port, path, headers: { Host: base.host, ...headers }, agent: false });
    req.setTimeout(5000, () => req.destroy(new Error('local HTTP request timed out')));
    req.on('error', reject);
    req.on('response', res => { res.resume(); resolve(res.statusCode!); });
    req.on('upgrade', (res, socket) => { socket.destroy(); resolve(res.statusCode!); });
    req.end();
  });
}

function upgrade(base: URL, headers: Record<string, string> = {}) {
  return status(base, '/pty', {
    Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13',
    'Sec-WebSocket-Key': randomBytes(16).toString('base64'), ...headers,
  });
}

// Include children born on daemon worker threads, not just children of the main threads.
function descendants(root: number) {
  const pids = new Set([root]);
  for (const pid of pids) {
    const tasks = `/proc/${pid}/task`;
    try {
      for (const tid of readdirSync(tasks)) {
        const children = readFileSync(`${tasks}/${tid}/children`, 'utf8');
        for (const child of children.match(/\d+/g) ?? []) pids.add(Number(child));
      }
    } catch (error) { if (error.code !== 'ENOENT') throw error; } // A transient child has exited.
  }
  pids.delete(root);
  return pids;
}

// Its name, unless it has ended. The opener of the browser has, but the launcher does not collect it: its entry
// stays until the first process of the system does.
function running(pid: number) {
  try {
    const [, name, state] = /\((.*)\) (.)/s.exec(readFileSync(`/proc/${pid}/stat`, 'utf8'))!;
    return state === 'Z' || state === 'X' ? null : name;
  } catch (error) { if (['ENOENT', 'ESRCH'].includes(error.code)) return null; throw error; }
}

interface Launch { url: URL }
const credentials = new Set<string>();

async function launch<T>(options: string[], run: (app: Launch, pid: number) => Promise<T>) {
  const child = spawn(launcher, options, { stdio: ['ignore', 'pipe', 'pipe'] });
  let diagnostics = '', output = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { diagnostics += chunk; });
  child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
  const done = once(child, 'close');
  let app: Launch | undefined;
  let pids = new Set<number>();
  try {
    const [line] = await Promise.race([
      once(createInterface({ input: child.stdout }), 'line'),
      done.then(([code, signal]) => { throw Error(`launcher exited before announcing a URL (${signal ?? code})`); }),
    ]);
    assert.ok(/^http:\/\/wb-[a-f0-9]{32}\.localhost:[1-9]\d{0,4}\/\.workbench\/login\?key=[a-f0-9]{64}$/.test(line),
      'expected one launch-specific loopback login URL');
    const url = new URL(line);
    assert.notEqual(url.port, '8090', 'the old default port is occupied');
    const stat = lstatSync(join(state, 'local-secret'));
    assert.ok(stat.isFile() && stat.uid === process.getuid!() && (stat.mode & 0o777) === 0o600 && stat.size === 0,
      'the private credential file must be consumed before announcement');
    credentials.add(url.searchParams.get('key')!);
    app = { url };
    const result = await run(app, child.pid!);
    pids = descendants(child.pid!);
    assert.ok(pids.size, 'running launcher must own its daemons');
    return result;
  } finally {
    child.kill('SIGTERM');
    const [code, signal] = await done;
    if (app) {
      const { url } = app;
      assert.equal(signal, null);
      assert.equal(code, 0, 'launcher must exit successfully after SIGTERM');
      assert.ok(output.trimEnd() === url.href, 'stdout is only the one-time launch announcement');
      assert.ok(![...credentials].some(s => diagnostics.includes(s)), 'credential in launcher/daemon logs');
      assert.deepEqual([...pids].map(running).filter(name => name !== null), [], 'a launcher descendant survived shutdown');
      await assert.rejects(() => status(url, '/'), { code: 'ECONNREFUSED' });
    }
  }
}

async function openedFile({ url }: Launch) {
  const capture = join(home, '.opened-url'), watcher = watch(home);
  const changes = on(watcher, 'change', { signal: AbortSignal.timeout(5000) });
  try {
    if (!existsSync(capture)) for await (const [, name] of changes) if (name === '.opened-url') break;
    const opened = readFileSync(capture, 'utf8').trimEnd();
    unlinkSync(capture);
    assert.ok(opened.startsWith('file:///') && !opened.includes(url.searchParams.get('key')!),
      'system opener must receive a private file URL, not a credential');
    return opened;
  } finally { watcher.close(); }
}

async function login(page: Page, { url }: Launch, navigate: string) {
  // Follow the real navigation chain (including the system opener's file URL), not a manually installed cookie.
  // Do not surface Playwright's navigation URL on failure: it may contain the bootstrap credential.
  const [exchange, shell] = await Promise.all([
    page.waitForResponse(r => r.url() === url.href),
    page.waitForResponse(r => r.request().isNavigationRequest() && r.url() === url.origin + '/'),
    page.goto(navigate, { waitUntil: 'commit' }),
  ]).catch(() => { throw Error('browser could not complete the local login'); });
  const set = await exchange.headerValue('set-cookie');
  assert.ok(set && !/(?:^|;)\s*domain=/i.test(set), 'session cookie must be host-only');
  for (const response of [exchange, shell]) {
    const cache = await response.headerValue('cache-control');
    assert.ok(cache?.split(',').some(s => s.trim().toLowerCase() === 'no-store'), 'local responses must not be cached');
  }
  assert.ok(await exchange.headerValue('referrer-policy') === 'no-referrer', 'do not forward the bootstrap URL');
  const cookie = (await page.context().cookies(url.origin)).find(c => c.name === 'wb-local');
  assert.ok(cookie && /^[a-f0-9]{64}$/.test(cookie.value) && cookie.value !== url.searchParams.get('key') &&
    cookie.path === '/' && cookie.domain === url.hostname && cookie.httpOnly && cookie.sameSite === 'Strict',
    'browser must receive a distinct private, host-only session cookie');
  credentials.add(cookie.value);
  assert.equal(shell.status(), 200, 'authenticated shell must load after the exchange');
  await page.waitForURL(u => u.href === url.origin + '/').catch(() => { throw Error('browser did not reach the clean shell URL'); });
  assert.equal(await status(url, url.pathname + url.search), 401, 'one-time bootstrap cannot be replayed');
  return cookie.value;
}

const busy = createServer(socket => socket.destroy());
busy.listen(8090, '127.0.0.1');
await once(busy, 'listening');
try {
  const { chromium } = await import(process.env.WB_PLAYWRIGHT!) as typeof import('playwright-core');
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({ viewport: { width: 2560, height: 1080 }, reducedMotion: 'reduce' });
    context.setDefaultTimeout(15000);
    let pageErrors = 0;
    context.on('page', p => p.on('pageerror', () => { pageErrors++; }));
    const first = await launch([], async (app, pid) => {
      for (const path of ['/', '/style.css', '/api/info']) assert.equal(await status(app.url, path), 401, `anonymous GET ${path}`);
      assert.equal(await upgrade(app.url, { Origin: app.url.origin }), 401, 'anonymous WS with valid Origin');
      assert.equal(await upgrade(app.url), 401, 'anonymous WS without Origin');
      assert.equal(await upgrade(app.url, { Origin: 'http://fixture.invalid' }), 401, 'anonymous WS with foreign Origin');
      const page = await context.newPage();
      const session = await login(page, app, await openedFile(app));
      const Cookie = `wb-local=${session}`;
      const other = createServer();
      const ipv6 = await new Promise<boolean>((resolve, reject) => {
        other.once('error', (error: NodeJS.ErrnoException) =>
          ['EAFNOSUPPORT', 'EPROTONOSUPPORT'].includes(error.code ?? '') ? resolve(false) : reject(error));
        other.listen(0, '::1', () => other.close(() => resolve(true)));
      });
      if (ipv6) {
        assert.equal(await status(app.url, '/api/info', {}, '::1'), 401, 'IPv6 also requires a cookie');
        assert.equal(await status(app.url, '/api/info', { Cookie }, '::1'), 200, 'the same cookie works over IPv6');
        assert.equal(await status(app.url, app.url.pathname + app.url.search, {}, '::1'), 401,
          'redeeming over IPv4 or IPv6 spends the same sign-in key');
      }
      assert.equal(await status(app.url, '/sw.js', { Cookie, 'Service-Worker': 'script' }), 404, 'no offline shell for a local launch');
      assert.equal(await upgrade(app.url, { Cookie }), 403, 'authenticated WS without Origin');
      assert.equal(await upgrade(app.url, { Cookie, Origin: 'http://fixture.invalid' }), 403, 'authenticated WS with foreign Origin');
      const shell = await exercise(page);
      assert.ok(page.url() === app.url.origin + '/', 'reload must not restore the bootstrap URL');
      await page.close();
      const shellPid = Number(readFileSync(join(home, 'shell.pid'), 'utf8'));
      assert.ok(descendants(pid).has(shellPid), 'test shell belongs to this launcher');
      return { ...app, shell, session };
    });
    const board = JSON.parse(readFileSync(join(state, 'boards', hostname() + '.json'), 'utf8'));
    assert.equal(board.nodes[first.shell]?.backend, 'pty', 'real shell card persisted under default state');

    await launch(['--no-open', '--port', first.url.port], async app => {
      assert.equal(app.url.port, first.url.port, 'explicit fixed port must be reused');
      assert.notEqual(app.url.hostname, first.url.hostname, 'new launch must not reuse the previous browser host');
      assert.equal(await status(app.url, '/api/info', { Cookie: `wb-local=${first.session}` }), 401, 'stale session at new host');
      assert.ok(!(await context.cookies(app.url.origin)).some(c => c.name === 'wb-local'), 'old browser cookie is not sent to new app');
      const page = await context.newPage();
      const session = await login(page, app, app.url.href);
      assert.ok(session !== first.session, 'session must rotate across launches');
      assert.equal(await status(app.url, '/api/info', { Host: first.url.host, Cookie: `wb-local=${session}` }), 403,
        'old host rejected even with a current cookie at the same port');
      const stale = await page.goto(first.url.origin + '/');
      assert.equal(stale?.status(), 403, 'the previous origin remains locked out after the new login');
      await page.close();
    });
    await launch(['--no-open', '--port', '0'], async app => {
      const page = await context.newPage();
      const session = await login(page, app, app.url.href);
      assert.equal(await status(app.url, '/api/info', { Cookie: `wb-local=${session}` }), 200, 'explicit port zero while 8090 is busy');
      await page.close();
    });
    assert.ok(!existsSync(join(home, '.opened-url')), '--no-open must not invoke the desktop opener');
    assert.equal(pageErrors, 0, 'uncaught browser error(s) in local Workbench');
  } finally { await browser.close(); }
} finally { busy.close(); }
