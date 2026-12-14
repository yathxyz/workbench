import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Page } from 'playwright-core';
import { settled } from '../daemon.mts';
import { forwardCaddy } from '../forwarder.mts';
import { check, HARNESS, ROOT, section, state, until } from '../shared.mts';

const ready = (p: Page) => p.waitForFunction(() => window.__canvas?.BOOTED && !!window.L?.get('wb-open-view'));
async function switchByKey(p: Page, key: string, view: string): Promise<void> {
  await p.keyboard.press(key);
  await p.waitForFunction(view => window.__canvas.S.view === view, view);
}

interface ColdHarness {
  p: Page;
  origin: string;
  stateDir: string;
  control(line: string): Promise<string>;
}
async function withHarness(edit: boolean, hostRuntime: boolean, run: (f: ColdHarness) => Promise<void>): Promise<void> {
  const env = { ...process.env };
  if (!hostRuntime) delete env.WB_EDWIN_WEB_ROOT;
  const child = spawn('python3', ['-I', HARNESS, '--forwarder', '--web-root', ROOT!, ...(edit ? [] : ['--no-edit'])], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  const done = once(child, 'close');
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  const p = await state.browser.newPage({ serviceWorkers: 'block', viewport: { width: 1500, height: 950 } });
  p.setDefaultTimeout(10000);
  let closeForwarder: (() => void) | undefined;
  try {
    const { info, fwd, lines } = await forwardCaddy<{ caddy: string; caddySocket: string; stateDir: string }>(child, () => stderr);
    closeForwarder = () => fwd.close();
    await run({ p, origin: info.caddy, stateDir: info.stateDir, async control(line) {
      const event = once(lines, 'line', { signal: AbortSignal.timeout(10000) });
      child.stdin.write(line + '\n');
      const reply: unknown = JSON.parse((await event)[0]);
      if (!reply || typeof reply !== 'object' || !('event' in reply) || typeof reply.event !== 'string') throw Error('Invalid harness reply');
      return reply.event;
    } });
  } finally { await p.close(); closeForwarder?.(); child.stdin.end(); await done; }
}

for (const edit of [false, true]) await section(`Local Edwin without /edwin/ (edit configured: ${edit})`,
  () => withHarness(edit, false, async ({ p, origin }) => {
    const http = (await p.request.get(origin + '/edwin/manifest.json')).status();
    let editSockets = 0;
    p.on('websocket', ws => { if (new URL(ws.url()).pathname === '/edit') editSockets++; });
    await p.goto(origin); await ready(p);
    await switchByKey(p, 'Alt+Digit2', 'ranger');
    await switchByKey(p, 'Alt+Digit1', 'canvas');
    await p.evaluate(() => {
      const L = window.L;
      L.call('define-key', [L.get('wb-global-map'), 'M-2', L.intern('wb-view-graph')]);
    });
    await switchByKey(p, 'Alt+Digit2', 'graph');
    const runtime = await p.evaluate(() => {
      const { FR } = window.__canvas;
      return { edit: FR.on, ready: FR.ready, online: FR.online, failed: !!FR.failed, same: FR.Ed === window.Ed && FR.L === window.L };
    });
    check('Native Edwin navigation and Scheme rebinding work without editing assets or transport', http === 404 && editSockets === 0
      && runtime.edit === edit && runtime.failed === edit && !runtime.ready && !runtime.online && runtime.same
      && await p.locator('.edwin-frame').count() === 0, { http, editSockets, runtime });
    if (edit) return;
    // This fixture has board-write permission, but no editor service. Those are independent.
    const saved = await p.evaluate(async () => {
      const C = window.__canvas, at = { x: 900, y: 1200, w: 300, h: 220 };
      await C.openView('canvas');
      window.L.call('wb-view-save', ['No daemon']);
      const inline = C.addNode({ ...at, kind: 'buffer', name: 'Inline', text: 'first' });
      const file = C.addNode({ ...at, kind: 'buffer', name: 'File snapshot', buf: 'notes/file.md', snap: 'snapshot' });
      const folders = Object.values<BoardNode>(C.S.nodes).filter(n => n.kind === 'frame').length;
      window.L.call('wb-new-folder');
      return { inline: inline.id, file: file.id, edited: await C.pageSetText(inline, 'second'), fileEdited: await C.pageSetText(file, 'second'), folders };
    });
    await p.keyboard.press('Escape');
    await settled(p);
    const stored = await (await p.request.get(origin + '/api/board')).json();
    check('Without edwind, board writes and inline text edits persist but a file snapshot is not editable',
      !!stored.views['No daemon'] && Object.values<BoardNode>(stored.nodes).filter(n => n.kind === 'frame').length === saved.folders + 1 &&
      saved.edited && stored.nodes[saved.inline]?.text === 'second' && !saved.fileEdited && stored.nodes[saved.file]?.snap === 'snapshot', saved);
    await p.evaluate(() => {
      const C = window.__canvas;
      C.addNode({ kind: 'frame', mode: 'free', name: 'Runtime test host', x: 2500, y: 1200, w: 240, h: 160, host: { name: 'runtime-test-host', url: location.origin, token: '' } });
      C.statusRender();
    });

    const status = p.locator('#st-host');
    await status.getByRole('button', { name: / hosts$/ }).click();
    const hosts = await until(() => p.evaluate(() => window.__canvas.S.view === 'ranger' && window.__canvas.RG.dir === 'root'));
    await status.getByRole('button', { name: /^✦ / }).click();
    const agents = await until(() => p.evaluate(() => window.__canvas.S.view === 'canvas' && window.__canvas.TAG_FILTER === 'agent'));
    await status.getByRole('button', { name: /^! / }).click({ modifiers: ['Shift'] });
    const attention = await until(() => p.evaluate(() => window.__canvas.S.view === 'ranger' && window.__canvas.RG.dir === 'attn:'));
    check('The host, agent and Shift-Attention controls navigate under the local command runtime', hosts && agents && attention, { hosts, agents, attention });
    await p.evaluate(() => { window.L.set('wb-show-hosts', window.L.get('wb-view-graph')); });
    await status.getByRole('button', { name: / hosts$/ }).click();
    check('Clicking Hosts resolves the current Edwin command instead of the original callback',
      await until(() => p.evaluate(() => window.__canvas.S.view === 'graph')));

    const retry = p.locator('#bar').getByRole('button', { name: 'Retry', exact: true });
    let denied = true;
    await p.route('**/api/info', r => denied ? r.fulfill({ status: 403 }) : r.continue());
    await p.evaluate(() => window.__canvas.netKick());
    await retry.waitFor();
    denied = false;
    await retry.click();
    await settled(p);
    await p.waitForFunction(() => window.__canvas.NET.state === 'up' && document.querySelector<HTMLElement>('#bar')!.hidden);
    let boardGets = 0;
    await p.route('**/api/board', r => r.request().method() === 'GET' && ++boardGets === 1 ? r.fulfill({ status: 503 }) : r.continue());
    await p.evaluate(() => window.__canvas.boardChanged(null));
    await p.getByText('Could not verify the current board.', { exact: false }).waitFor();
    await retry.click();
    await p.waitForFunction(() => !window.__canvas.SAVE.paused && document.querySelector<HTMLElement>('#bar')!.hidden);
    check('Connection Retry and board Recheck recover a live board through the local commands', boardGets === 2, { boardGets });
  }));

await section('Local commands precede the editable socket and daemon init rebinds the same Edwin',
  () => withHarness(true, true, async ({ p, origin, stateDir, control }) => {
    const init = path.resolve(stateDir, '../../config/edwin/init.scm');
    let packageRuntime = false;
    p.on('request', r => { if (new URL(r.url()).pathname.startsWith('/vendor/edwin/')) packageRuntime = true; });
    if (await control('stop edit') !== 'stopped') throw Error('Could not stop edwind');
    const board = path.join(stateDir, 'cold-board.json');
    const art = { id: 'cold-boot', kind: 'artifact', name: 'Cold boot artifact', html: '<p>Cold boot</p>',
      x: 40, y: 80, w: 240, h: 160, capabilities: {}, db: { docs: {} } };
    await writeFile(board, JSON.stringify({ v: 5, nodes: { [art.id]: art }, cam: { x: 0, y: 0, z: 1 }, edges: [] }));
    if (await control('board ' + board) !== 'board') throw Error('Could not install board fixture');
    await writeFile(init, `(when (and (bound? 'wb-global-map) (bound? 'wb-open-view)
           (bound? 'wb-views) (assoc "artifact:cold-boot" (wb-views)))
  (define-command (my-artifact-in-graph)
    "Show the cold-boot fixture in Graph." (interactive)
    (wb-open-view "graph" '((kind . "node") (id . "cold-boot"))))
  (define-key wb-global-map "M-2" 'my-artifact-in-graph))\n`);
    await p.addInitScript(() => {
      window.WebSocket = new Proxy(window.WebSocket, { construct(socket, args, subtype) {
        if (new URL(args[0], location.href).pathname === '/edit' && !Reflect.has(window, '__commandsBeforeEdit')) {
          Reflect.set(window, '__commandsBeforeEdit', !!window.L?.get('wb-view-ranger') && !!window.L.get('wb-global-map'));
        }
        return Reflect.construct(socket, args, subtype);
      } });
    });
    await p.goto(origin); await ready(p);
    await p.waitForFunction(() => window.__canvas.FR.ready && window.__canvas.FR.tried && !window.__canvas.FR.online);
    await switchByKey(p, 'Alt+Digit2', 'ranger');
    const original = await p.evaluateHandle(() => window.Ed);
    if (await control('start edit') !== 'started') throw Error('Could not start edwind');
    await p.waitForFunction(() => {
      const { L } = window, global = L.get('wb-global-map') as EdwinKeymap;
      return window.__canvas.FR.online && global.map.get('M-2') === L.intern('my-artifact-in-graph');
    });
    await switchByKey(p, 'Alt+Digit1', 'canvas');
    await switchByKey(p, 'Alt+Digit2', 'graph');
    await p.getByText('Cold boot artifact', { exact: true }).and(p.locator('#g-card .gc-head b')).waitFor();
    check('The original host runtime handles the shipped key offline, then the daemon init changes it in place', !packageRuntime
      && await p.evaluate(ed => Reflect.get(window, '__commandsBeforeEdit') === true && ed === window.Ed && ed === window.__canvas.FR.Ed, original));
  }));
