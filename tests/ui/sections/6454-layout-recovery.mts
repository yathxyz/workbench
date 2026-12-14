import fs from 'node:fs';
import path from 'node:path';
import type { Page } from 'playwright-core';
import { H, newDaemonPage, ORIGIN, settled } from '../daemon.mts';
import { check, section, until } from '../shared.mts';

const layout = '#v-editor-layout';
const panel = `${layout} [role="tabpanel"]:not([hidden])`;
const ready = (p: Page) => p.waitForFunction(() => window.__canvas?.BOOTED && window.__perf?.frame?.online);
const button = (p: Page, name: string) => p.locator(layout).getByRole('button', { name, exact: true });
const original = 'Original text\n', draft = 'A pending change\n';
const scopeHeader = 'x-workbench-board-scope';

async function fileFixture(run: (fixture: {
  p: Page; file: string; drop: { edits: boolean }; messages: { t: string; buf: string }[];
}) => Promise<void>) {
  const p = await newDaemonPage({ isolated: true });
  p.setDefaultTimeout(6000);
  const dir = fs.mkdtempSync(path.join(H.notesDir, 'layout-recovery-'));
  const file = `${path.basename(dir)}/draft.md`;
  const drop = { edits: true }, messages: { t: string; buf: string }[] = [];
  try {
    fs.writeFileSync(path.join(H.notesDir, file), original);
    await p.routeWebSocket(/\/edit$/, ws => {
      const daemon = ws.connectToServer();
      ws.onMessage(wire => {
        const m = JSON.parse(String(wire));
        if (m.buf === file) {
          messages.push(m);
          if (m.t === 'edit' && drop.edits) return;
        }
        daemon.send(wire);
      });
    });
    await p.goto(ORIGIN + '/');
    await ready(p);
    await settled(p);
    await p.evaluate(file => window.__canvas.openView('editor-layout', { kind: 'file', path: file, line: 1 }), file);
    await p.locator(`${panel} .edwin-frame .ln`).filter({ hasText: 'Original text' }).waitFor();
    await p.evaluate(({ file, draft }) => {
      const Ed = window.Ed, b = Ed.sync.buffers.get(file)!;
      Ed.applyOps(b, [[0, '', draft]], 'local');
    }, { file, draft });
    if (!await until(() => messages.some(m => m.t === 'edit'), 3000)) throw new Error('No local edit to hold at the socket');
    await button(p, 'Close tab').click();
    check('Closing the file tab leaves the undelivered replica draining without a pending board save',
      await p.evaluate(({ file, text }) => {
        const b = window.Ed.sync.buffers.get(file);
        return b?.text === text && !!b.inflight && !window.__canvas.SAVE.pending &&
          !window.Ed.E.frames.some(f => f.buffer === b);
      }, { file, text: draft + original }));
    await run({ p, file, drop, messages });
  } finally { await p.close(); fs.rmSync(dir, { recursive: true, force: true }); }
}

await section('Layout file edits survive a reload after their tab closes', () => fileFixture(async ({ p, file, drop, messages }) => {
  drop.edits = false;
  messages.length = 0;
  await p.reload();
  await ready(p);
  const replayed = await until(() => p.evaluate(({ file, text }) => {
    const b = window.Ed.sync.buffers.get(file);
    return b?.text === text && !b.inflight && !b.queue?.length;
  }, { file, text: draft + original }), 2500);
  check('The undelivered edit is replayed and acknowledged without reopening the closed layout tab',
    replayed && messages.filter(m => m.t === 'edit').length === 1 &&
      await p.locator(layout).getByRole('tab', { name: file, exact: true }).count() === 0, messages);
}));

await section('A pre-0.9 checkpoint becomes a local draft, never a new writer’s edit', () => fileFixture(async ({ p, file, drop, messages }) => {
  const key = await p.evaluate(() => window.__canvas.viewKey().replace(/view$/, 'edit-pending'));
  // Model the previous release's board-scoped queue with no writer proof.
  await p.addInitScript(key => {
    if (window !== window.top) return;
    const raw = sessionStorage.getItem(key);
    if (raw) sessionStorage.setItem(key, JSON.stringify(JSON.parse(raw).buffers));
  }, key);
  drop.edits = false;
  messages.length = 0;
  await p.reload(); await ready(p);
  const recovered = await until(() => p.evaluate(({ file, draft, original }) => {
    const b = window.Ed.sync.buffers.get(file);
    return b?.sver !== undefined && b.sver >= 0 && b.text === original &&
      window.Ed.E.buffers.some(b => !b.shared && b.modified && b.text === draft + original);
  }, { file, draft, original }));
  check('The legacy queue preserves the draft without replaying it or changing the file', recovered &&
    !messages.some(m => m.t === 'edit') && fs.readFileSync(path.join(H.notesDir, file), 'utf8') === original);
}));

await section('Layout recovery never sends another board’s edits to Edwin', () => fileFixture(async ({ p, file, drop, messages }) => {
  const scope = await p.evaluate(() => window.__canvas.viewKey());
  // Model a board replacement at the same origin, keeping both the actual board payload and the real daemon.
  // Sending a recovery open to the replacement's daemon is already a leak, even if a later edit is rejected.
  let replaced = true;
  await p.route('**/api/board', async route => {
    if (!replaced || route.request().method() !== 'GET') return route.continue();
    const response = await route.fetch();
    const headers = { ...response.headers(), [scopeHeader]: 'layout-recovery-replacement-board' };
    await route.fulfill({ response, headers });
  });
  // A real export from an older frontend: the id exists here, but the record has no board identity.
  await p.evaluate(() => sessionStorage.setItem('wb-edit-pending', JSON.stringify(window.Ed.sync.exportPending())));
  messages.length = 0;
  await p.reload();
  await ready(p);
  await p.evaluate(() => window.Ed.sync.call({ cmd: 'buffer-list', args: [], ctx: {} }));
  check('The replacement board neither opens nor sends the former board’s scoped or legacy recovery',
    await p.evaluate(scope => window.__canvas.viewKey() !== scope, scope) && !messages.length, messages);
  replaced = false;
  drop.edits = false;
  messages.length = 0;
  await p.reload();
  await ready(p);
  const returned = await until(() => p.evaluate(({ file, text }) => {
    const b = window.Ed.sync.buffers.get(file);
    return b?.text === text && !b.inflight && !b.queue?.length;
  }, { file, text: draft + original }), 2500);
  check('The original board can still drain its own edit after returning in the same browser tab',
    returned && await p.evaluate(scope => window.__canvas.viewKey() === scope, scope), messages);
}));

await section('Unrecoverable scratch text warns on reload', async () => {
  const p = await newDaemonPage({ isolated: true });
  p.setDefaultTimeout(6000);
  try {
    await p.goto(ORIGIN + '/');
    await ready(p);
    await settled(p);
    await p.evaluate(() => window.__canvas.openView('editor-layout', { kind: 'scratch', id: 'unload-scratch' }));
    await p.locator(`${panel} .edwin-frame textarea`).focus();
    await p.evaluate(draft => window.L.call('insert', [draft]), 'Unrecoverable local draft');
    await p.locator(`${panel} .edwin-frame .ln`).filter({ hasText: 'Unrecoverable local draft' }).waitFor();
    await button(p, 'Close tab').click(); // Also provides trusted user activation for Chromium's beforeunload dialog.
    const outcome = Promise.race([
      p.waitForEvent('dialog').then(async d => { await d.dismiss(); return d.type(); }),
      p.waitForEvent('framenavigated', f => f === p.mainFrame()).then(() => 'navigated'),
    ]);
    // A canceled navigation has no load event; wait for its dialog or its actual navigation.
    await p.evaluate(() => { setTimeout(() => location.reload()); });
    const warning = await outcome === 'beforeunload';
    check('A closed dirty scratch still triggers a real beforeunload warning and can be kept', warning && await p.evaluate(() => {
      const draft = window.Ed.E.buffers.find(b => b.name.includes('unload-scratch'));
      return draft?.modified && draft.text === 'Unrecoverable local draft' && !window.__canvas.SAVE.pending;
    }));
  } finally { await p.close(); }
});
