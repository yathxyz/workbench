import fs from 'node:fs';
import path from 'node:path';
import { H, newDaemonPage, ORIGIN, settled } from '../daemon.mts';
import { check, section, until } from '../shared.mts';

await section('Undo of a file-backed page only reopens existing files', async () => {
  const p = await newDaemonPage({ isolated: true });
  p.setDefaultTimeout(6000);
  const root = fs.mkdtempSync(path.join(H.notesDir, 'page-undo-'));
  const file = `${path.basename(root)}/folder/draft.md`, disk = path.join(H.notesDir, file), parent = path.dirname(disk);
  const id = 'page-undo', original = 'Original page text', recreated = 'The user recreated the file';
  const card = p.locator(`.node[data-id="${id}"]`), warning = card.locator('.fr-off');
  let board = { v: 5, nodes: { [id]: { id, kind: 'buffer', name: id, x: 200, y: 120, w: 420, h: 300, buf: file, snap: original } },
    edges: [], strokes: [], shapes: [], views: {}, cam: { x: 0, y: 0, z: 1 } } as Board;
  const traffic: { t: string; buf?: string; create?: boolean; cmd?: string }[] = [];
  let holdAck = false, releaseAck: (() => void) | undefined;
  const command = (name: string, args: string[] = []) => p.evaluate(({ name, args }) => { window.L.call(name, args); }, { name, args });
  const erase = async () => {
    fs.unlinkSync(disk); fs.rmdirSync(parent);
    // Drop the daemon's clean copy too; a retained replica is still valid independently of disk.
    const r = await p.evaluate(file => window.Ed.sync.call({ cmd: 'kill-buffer', args: [file], ctx: {} }), file);
    if (r.error) throw new Error(`Could not release the fixture buffer: ${r.error.report}`);
  };
  const line = (text: string) => card.locator('.fr-host .ln').filter({ hasText: text });
  const ready = async () => {
    await p.waitForFunction(() => window.__canvas?.BOOTED && window.__perf?.frame?.online, undefined, { timeout: 30000 });
    await p.evaluate(() => window.__canvas.frUpdate());
  };
  const finishOpen = () => p.waitForFunction(id => {
    const L = window.__canvas.live[id];
    return L && !L.open && (!L.off?.hidden || L.el?.classList.contains('fr-error') || (L.frame?.buffer.sver ?? -1) >= 0);
  }, id);
  const stillMissing = async (label: string) => {
    await finishOpen();
    const notice = await warning.textContent();
    const requests = traffic.filter(m => m.buf === file && m.t === 'open');
    const writes = traffic.filter(m => m.cmd === 'notes-append' || m.cmd === 'notes-fill');
    const state = { fileExists: fs.existsSync(disk), parentExists: fs.existsSync(parent), notice, requests, writes };
    const missing = !state.fileExists && !state.parentExists && await warning.isVisible() && /file not found/i.test(notice ?? '') &&
      requests.length > 0 && requests.every(m => !m.create) && !writes.length;
    check(label, missing, state);
    traffic.length = 0;
    return missing;
  };
  try {
    fs.mkdirSync(parent);
    fs.writeFileSync(disk, original);
    const headers = { etag: '"page-undo"', 'x-workbench-board-scope': 'page-undo' };
    await p.route('**/api/board', route => {
      if (route.request().method() === 'GET') return route.fulfill({ json: board, headers });
      board = route.request().postDataJSON();
      return route.fulfill({ status: 204, headers });
    });
    await p.routeWebSocket(/\/edit$/, client => {
      const daemon = client.connectToServer();
      client.onMessage(raw => { traffic.push(JSON.parse(String(raw))); daemon.send(raw); });
      daemon.onMessage(raw => {
        const m = JSON.parse(String(raw));
        if (holdAck && m.t === 'ack' && m.buf === file) releaseAck = () => client.send(raw); else client.send(raw);
      });
    });
    await p.goto(ORIGIN + '/');
    await ready();
    try { await finishOpen(); await line(original).waitFor(); }
    catch (e) { throw new Error(`Initial page did not render: ${JSON.stringify({ text: await card.textContent(), traffic })}`, { cause: e }); }
    await card.locator('[data-command="wb-card-remove"]').click();
    await card.waitFor({ state: 'detached' });
    await p.waitForFunction(file => !window.Ed.sync.buffers.has(file), file);
    // External deletion, including the empty parent, after the last local presentation closes.
    await erase();
    traffic.length = 0;
    await command('wb-selection-undo-remove');
    const onUndo = await stillMissing('Visible undo shows a missing-file notice without recreating the file or parent');
    await settled(p);
    await p.reload();
    await ready();
    const onReload = await stillMissing('Reload of the restored card still opens existing-only');
    if (!onUndo || !onReload) return;

    fs.mkdirSync(parent);
    fs.writeFileSync(disk, recreated);
    await command('wb-card-enter', [id]);
    await line(recreated).waitFor();
    check('Entering the card after explicit recreation displays the new disk text and clears the notice',
      fs.readFileSync(disk, 'utf8') === recreated && !await warning.isVisible());

    // Keep a local edit ahead of its acknowledgement across the second removal.
    const draft = 'A pending edit';
    holdAck = true;
    await p.evaluate(({ file, draft }) => {
      const Ed = window.Ed, b = Ed.sync.buffers.get(file)!;
      Ed.applyOps(b, [[b.text.length, '', '\n' + draft]], 'local');
    }, { file, draft });
    const ack = await until(() => releaseAck, 4000);
    if (!ack) throw new Error('Could not hold the fixture edit acknowledgement');
    await card.locator('[data-command="wb-card-remove"]').click();
    await card.waitFor({ state: 'detached' });
    traffic.length = 0;
    await command('wb-selection-undo-remove');
    await line(draft).waitFor();
    check('Undo keeps the pending edit from the retained replica without reopening it',
      await p.evaluate(file => !!window.Ed.sync.buffers.get(file)?.inflight, file) &&
      !traffic.some(m => m.t === 'open' && m.buf === file), traffic);
    holdAck = false; ack();
    await p.waitForFunction(file => !window.Ed.sync.buffers.get(file)?.inflight, file);
    await settled(p);

    // Reload unfocused, then age the off-screen replica past the lazy close timeout.
    await p.reload();
    await ready();
    await line(recreated).waitFor();
    await p.evaluate(id => {
      const C = window.__canvas;
      C.S.cam.x = 100000; C.applyCam(); C.frUpdate();
      C.FR.offAt.set(id, performance.now() - 301000); C.frUpdate();
    }, id);
    await p.waitForFunction(file => !window.Ed.sync.buffers.has(file), file);
    await erase();
    traffic.length = 0;
    await p.evaluate(() => { const C = window.__canvas; C.S.cam.x = 0; C.applyCam(); });
    await stillMissing('Returning to a restored card after replica eviction does not recreate its backing file');
  } finally { await p.close(); fs.rmSync(root, { recursive: true, force: true }); }
});
