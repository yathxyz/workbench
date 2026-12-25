import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { unlink } from 'node:fs/promises';
import type { Route, WebSocketRoute } from 'playwright-core';
import { barOf, moveCard, ORIGIN } from '../daemon.mts';
import { forwardCaddy } from '../forwarder.mts';
import { check, HARNESS, ROOT, section, state, until } from '../shared.mts';

const scopeHeader = 'x-workbench-board-scope';
const overwriteLabel = 'Overwrite with this tab';
const deferred = () => { let release!: () => void; const ready = new Promise<void>(r => { release = r; }); return { ready, release }; };
const headers = (etag: string, scope?: string) => ({ etag, ...(scope ? { [scopeHeader]: scope } : {}) });

await section('Independent clients share a seed through the first-save race and reset', async () => {
  const child = spawn('python3', ['-I', HARNESS, '--forwarder', '--no-edit', '--web-root', ROOT!], { stdio: ['pipe', 'pipe', 'pipe'] });
  const done = once(child, 'close');
  let log = '', closeForwarder: (() => void) | undefined;
  child.stderr.on('data', data => { log += data; });
  const contexts = await Promise.all([0, 1].map(() => state.browser.newContext({ serviceWorkers: 'block' })));
  const gate = deferred();
  try {
    const { info, fwd, lines } = await forwardCaddy<{ caddy: string; caddySocket: string; boardFile: string }>(child, () => log);
    closeForwarder = () => fwd.close();
    const pages = await Promise.all(contexts.map(ctx => ctx.newPage()));
    const url = info.caddy + '/api/board';
    const get = () => fetch(url);
    const keys = () => Promise.all(pages.map(page => page.evaluate(() => window.__canvas.viewKey())));
    const boot = () => Promise.all(pages.map(page => page.waitForFunction(() => window.__canvas?.BOOTED)));
    for (const page of pages) {
      await page.clock.install();
      await page.routeWebSocket('**/rpc', () => {}); // exercise the losing PUT without a preceding /rpc notice
      await page.route('**/api/board', async r => {
        if (r.request().method() === 'GET') return r.continue();
        await gate.ready;
        await r.continue();
      });
    }
    await Promise.all(pages.map(page => page.goto(info.caddy))); await boot();
    const first = await get(), before = await keys();
    const restarted = once(lines, 'line', { signal: AbortSignal.timeout(20000) });
    child.stdin.write('brain off\n');
    await restarted;
    await pages[0].reload(); await boot();
    const reloaded = await keys(), afterRestart = await get();
    check('One authoritative empty-board identity is shared by independent browser contexts and survives a reload and web restart',
      first.headers.get('etag') === '"empty"' && await first.json() === null
      && !!first.headers.get(scopeHeader) && first.headers.get(scopeHeader) === afterRestart.headers.get(scopeHeader)
      && [...before, ...reloaded].every(key => key === before[0]), { before, reloaded });
    await Promise.all(pages.map((page, i) => moveCard(page, 25 + i * 10)));
    const firstWrites = pages.map(page => page.waitForResponse(r => r.url() === url && r.request().method() === 'PUT'));
    gate.release();
    await Promise.all(pages.map(page => page.clock.fastForward(750)));
    const writes = await Promise.all(firstWrites), codes = writes.map(r => r.status());
    const loser = pages[codes.indexOf(412)] ?? pages[0];
    let saved = await get();
    check('The losing first PUT sees a same-board conflict, not a second board identity',
      codes.includes(204) && codes.includes(412) && !!saved.headers.get(scopeHeader) && saved.headers.get(scopeHeader) === first.headers.get(scopeHeader)
      && !!await until(() => loser.getByRole('button', { name: overwriteLabel }).isVisible(), 1000), codes);
    let reset!: Response;
    // The page that won may save again in between: the reset then reads the board again.
    await until(async () => {
      reset = await fetch(url, { method: 'PUT', headers: { Origin: info.caddy, 'Content-Type': 'application/json', 'If-Match': saved.headers.get('etag')! }, body: '{"v":0}' });
      if (reset.status === 412) saved = await get();
      return reset.status !== 412;
    });
    const resetBoard = await get();
    await Promise.all(pages.map(page => page.reload())); await boot();
    const resetKeys = await keys();
    check('Reset issues one new board identity for all clients rather than reusing the first seed',
      reset.status === 204 && resetBoard.headers.get('etag') !== '"empty"' && (await resetBoard.json()).v === 0
      && !!resetBoard.headers.get(scopeHeader) && resetBoard.headers.get(scopeHeader) !== first.headers.get(scopeHeader)
      && resetKeys[0] === resetKeys[1] && resetKeys[0] !== before[0], { status: reset.status, resetKeys, before });
    await Promise.all(pages.map(page => page.close()));
    await unlink(info.boardFile);
    const recreated = await get();
    const oldScope = first.headers.get(scopeHeader) ?? 'missing';
    const stale = await fetch(url, {
      method: 'PUT',
      headers: { Origin: info.caddy, 'Content-Type': 'application/json', 'If-Match': '"empty"', [scopeHeader]: oldScope },
      body: '{"v":5,"nodes":{}}',
    });
    const stillEmpty = await get();
    check('Deleting and recreating an empty board changes its scope, even though its public ETag is still "empty"',
      !!recreated.headers.get(scopeHeader) && recreated.headers.get(scopeHeader) !== oldScope
      && recreated.headers.get(scopeHeader) !== resetBoard.headers.get(scopeHeader) && stale.status === 412
      && stillEmpty.headers.get(scopeHeader) === recreated.headers.get(scopeHeader) && stillEmpty.headers.get('etag') === '"empty"'
      && await stillEmpty.json() === null);
  } finally { gate.release(); await Promise.all(contexts.map(ctx => ctx.close())); closeForwarder?.(); child.stdin.end(); await done; }
});

const initial = {
  v: 5, boardId: 'customer-board', nodes: { note: { id: 'note', kind: 'buffer', name: 'Customer notes', x: 100, y: 100, w: 240, h: 160 } },
  edges: [], strokes: [], shapes: [], views: {}, cam: { x: 0, y: 0, z: 1 },
};

for (const scenario of ['rpc', 'same board 412', 'reset 412', 'unknown format 412', 'unidentified legacy 412', 'click after replacement', 'late board GET'] as const) {
  await section('Keep local edits when the current board is uncertain or different: ' + scenario, async () => {
    const p = await state.browser.newPage({ serviceWorkers: 'block' });
    let socket: WebSocketRoute | undefined;
    let current: { board: unknown; tag: string; scope?: string } = { board: initial, tag: '"loaded"', scope: 'store-a-generation-1' };
    const changed = { ...current, board: { ...initial, nodes: { note: { ...initial.nodes.note, name: 'Notes from another device' } } }, tag: '"changed"' };
    const replacement = { ...changed, tag: '"replacement"', scope: 'store-b-generation-1' };
    const captured = deferred(), releaseOld = deferred();
    let puts = 0, hold = false;
    let overwritten: { tag?: string; scope?: string; x?: number } | undefined;
    try {
      await p.clock.install();
      await p.routeWebSocket('**/rpc', ws => { socket = ws; });
      await p.route('**/api/info', async r => { const response = await r.fetch(); await r.fulfill({ json: { ...await response.json(), edit: false } }); });
      const answer = (r: Route, board = current) => r.fulfill({ json: board.board, headers: headers(board.tag, board.scope) });
      await p.route('**/api/board', async r => {
        if (r.request().method() === 'PUT') {
          puts++;
          if (scenario === 'same board 412' && puts === 2) {
            const request = r.request(), requestHeaders = request.headers();
            overwritten = { tag: requestHeaders['if-match'], scope: requestHeaders[scopeHeader], x: request.postDataJSON().nodes.note.x };
            return r.fulfill({ status: 204, headers: headers('"saved"', current.scope) });
          }
          return r.fulfill({ status: 412, json: { error: 'board changed elsewhere', etag: current.tag }, headers: headers(current.tag, current.scope) });
        }
        if (!hold) return answer(r);
        hold = false;
        const old = current; captured.release(); await releaseOld.ready; await answer(r, old);
      });
      await p.goto(ORIGIN); await p.waitForFunction(() => window.__canvas?.BOOTED);
      const overwrite = p.getByRole('button', { name: overwriteLabel });
      const notice = async () => { if (!await until(() => socket, 1000)) throw new Error('board socket did not connect'); socket!.send(JSON.stringify({ t: 'board', etag: current.tag })); };
      const local = scenario === 'late board GET' ? initial.nodes.note.x : (await moveCard(p, 21)).x;
      if (scenario === 'rpc') { current = replacement; await notice(); }
      if (scenario.endsWith('412')) {
        current = scenario === 'same board 412' ? changed
          : scenario === 'reset 412' ? { ...replacement, board: { v: 0 } }
          : scenario === 'unknown format 412' ? { ...changed, board: { ...initial, v: 6 } }
          : { ...replacement, board: { ...initial, boardId: undefined }, scope: undefined };
        await p.clock.fastForward(700);
      }
      if (scenario === 'same board 412') {
        await overwrite.click();
        check('A normal stale PUT can overwrite the verified same board with the latest If-Match, scope and pending edit',
          await until(async () => overwritten && (await barOf(p)).hidden, 1000)
          && overwritten?.tag === current.tag && overwritten?.scope === current.scope && overwritten?.x === local, overwritten);
        return;
      }
      if (scenario === 'click after replacement') {
        current = changed; await notice();
        await overwrite.click({ trial: true });
        current = replacement; await overwrite.click();
      }
      if (scenario === 'late board GET') {
        current = changed; hold = true;
        const request = p.waitForRequest(r => r.url().endsWith('/api/board') && r.method() === 'GET');
        const old = p.evaluate(tag => window.__canvas.boardChanged(tag), current.tag);
        await request;
        await captured.ready;
        current = replacement; await notice();
        await until(async () => (await barOf(p)).key === 'conflict', 1000);
        releaseOld.release(); await old;
      }
      await until(async () => (await barOf(p)).key === 'conflict', 1000);
      // Let the save debounce run; neither stale approval nor a late response may send a replacement PUT.
      await p.clock.fastForward(1000);
      const b = await barOf(p), snapshot = await p.evaluate(() => ({ x: window.__canvas.S.nodes.note?.x, name: window.__canvas.S.nodes.note?.name, etag: window.__canvas.BOARD_ETAG }));
      check(scenario + ': no overwrite offered or sent, no local data discarded', !b.hidden && b.key === 'conflict' && !await overwrite.count()
        && puts === (scenario.endsWith('412') ? 1 : 0) && snapshot.etag === '"loaded"' && snapshot.x === local && snapshot.name === initial.nodes.note.name,
      { b, puts, snapshot });
    } finally { releaseOld.release(); await p.close(); }
  });
}
