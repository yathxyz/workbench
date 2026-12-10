import { newDaemonPage, ORIGIN } from '../daemon.mts';
import { check, section } from '../shared.mts';
import type { Page } from 'playwright-core';

const fixture = { kind: 'buffer', text: 'fixture', x: 100, y: 120, w: 360, h: 220 };
async function board(p: Page, geometry = false) {
  const nodes = {
    first: { ...fixture, id: 'first', name: 'First fixture' },
    second: { ...fixture, id: 'second', name: 'Second fixture', x: 550 },
    ...(geometry && { sketch: { ...fixture, id: 'sketch', kind: 'sketch', name: 'Ink fixture', y: 440 } }),
  };
  const edges = geometry ? [{ id: 'test-edge', type: 'pipe', from: 'first', to: 'second' }] : [];
  const shapes = geometry ? [{ id: 'test-shape', type: 'rect', seed: 1, color: 'ink', x: 600, y: 480, w: 200, h: 90, text: 'Shape fixture' }] : [];
  const strokes = geometry ? [{ id: 'test-stroke', owner: 'sketch', color: 'ink', sim: true, size: 2, pts: [[23, 45, 0.6], [60, 53, 0.6], [90, 60, 0.6]] }] : [];
  const desks = geometry ? [{ slot: 1, name: 'Desk fixture', members: { first: null } }] : [];
  const headers = { etag: '"view-command-fixture"', 'x-workbench-board-scope': 'view-command-fixture' };
  await p.route('**/api/board', r => r.fulfill(r.request().method() === 'GET'
    ? { json: { v: 5, nodes, side: false, cam: { x: 0, y: 0, z: 1 }, views: {}, edges, strokes, shapes, desks }, headers }
    : { status: 204, headers }));
  await p.goto(ORIGIN + '/');
  await p.waitForFunction(() => window.__canvas?.BOOTED && window.L?.get('wb-ranger-map'));
}
const open = (p: Page, view: string) => p.evaluate(view => window.__canvas.openView(view), view);
const hasFirst = (p: Page) => p.evaluate(() => !!window.__canvas.S.nodes.first);
const nameCommand = async (p: Page, name: string) => {
  await p.keyboard.press('Control+k');
  const prompt = p.locator('#pal-in');
  await prompt.fill('>' + name);
  const selected = await p.locator('#pal-list .pi.sel').getAttribute('data-command');
  if (selected !== name) throw new Error(`The palette selected ${selected}, not ${name}`);
  await prompt.press('Enter');
  await prompt.waitFor({ state: 'hidden' });
};

await section('Holding D cannot request Navigator deletion', async () => {
  const p = await newDaemonPage({ isolated: true });
  p.setDefaultTimeout(5000);
  try {
    await board(p); await open(p, 'ranger');
    await p.locator('#rg-cur [data-key="first"]').click();
    await p.keyboard.down('Shift'); await p.keyboard.down('KeyD');
    await p.keyboard.down('KeyD'); await p.keyboard.down('KeyD');
    await p.keyboard.up('KeyD'); await p.keyboard.up('Shift');
    check('Auto-repeat does not remove a Navigator card or ask for approval', await hasFirst(p) && !await p.locator('dialog:modal').count());
    if (!await hasFirst(p)) return;
    await p.keyboard.press('Shift+D');
    check('Ignoring auto-repeat leaves the prefix intact for a separate press', await p.locator('dialog:modal').count() === 1 && await hasFirst(p));
  } finally { await p.close(); }
});

await section('Named Navigator commands cannot act on a hidden selection', async () => {
  const p = await newDaemonPage({ isolated: true });
  p.setDefaultTimeout(5000);
  try {
    await board(p); await open(p, 'ranger');
    await p.locator('#rg-cur [data-key="first"]').click(); await p.keyboard.press('Space');
    await open(p, 'graph');
    await nameCommand(p, 'wb-ranger-open');
    const graph = p.locator('#v-graph');
    check('A named Navigator row action cannot change views after departure', await graph.isVisible());
    if (!await graph.isVisible()) await open(p, 'graph');
    await nameCommand(p, 'wb-ranger-delete');
    check('Exact palette search cannot delete or request approval for a hidden Navigator mark', await hasFirst(p) && !await p.locator('dialog:modal').count());
    await nameCommand(p, 'wb-view-ranger');
    check('The explicit Navigator destination still works from Graph', await p.locator('#v-ranger').isVisible());
  } finally { await p.close(); }
});

await section('Navigator deletion needs independent approval of the still-current selection', async () => {
  const p = await newDaemonPage({ isolated: true });
  p.setDefaultTimeout(5000);
  const dialog = p.locator('dialog:modal'), approve = dialog.getByRole('button', { name: /delete/i });
  const askDelete = async () => { await p.keyboard.press('Shift+D'); await p.keyboard.press('Shift+D'); };
  try {
    await board(p); await open(p, 'ranger');
    const first = p.locator('#rg-cur [data-key="first"]');
    await first.click(); await askDelete();
    const native = await dialog.count() === 1;
    check('Separate D presses request a native confirmation without removing the card', native && await hasFirst(p));
    if (!native) return;
    check('The dialog names the intended card and initially focuses Cancel', await dialog.getByText('First fixture', { exact: false }).isVisible() &&
      await dialog.getByRole('button', { name: 'Cancel' }).evaluate(e => document.activeElement === e));
    await p.keyboard.press('Escape');
    check('Escape cancels without removing the card', await hasFirst(p) && !await dialog.count());
    await first.click(); await p.keyboard.press('Control+k');
    await p.locator('#pal-in').fill('>wb-ranger-delete');
    await p.keyboard.down('Enter'); await dialog.waitFor();
    await approve.focus(); await p.keyboard.down('Enter'); await p.keyboard.up('Enter');
    check('Held palette Return cannot activate the native affirmative button', await hasFirst(p) && await dialog.isVisible());
    await p.keyboard.press('Escape');
    await first.click(); await askDelete(); await dialog.waitFor();
    await open(p, 'graph'); await open(p, 'ranger');
    if (await approve.isVisible()) await approve.click();
    check('Leaving and returning invalidates pending Navigator approval', await hasFirst(p));
    await first.click(); await askDelete(); await dialog.waitFor();
    await p.evaluate(() => window.__canvas.rgGo('root', 'second'));
    if (await approve.isVisible()) await approve.click();
    check('Retargeting invalidates approval instead of removing either Navigator row', await hasFirst(p) && await p.locator('#rg-cur [data-key="second"]').isVisible());
    await first.click(); await askDelete(); await dialog.waitFor();
    await p.evaluate(() => {
      const C = window.__canvas, snapshot: Board = JSON.parse(C.serialize());
      snapshot.nodes.first = { ...snapshot.nodes.first, kind: 'ref', name: 'Replacement fixture', text: 'replacement' } as RefNode;
      C.boardAdopt(snapshot);
    });
    if (await approve.isVisible()) await approve.click();
    check('Approval of a card does not apply to a replacement with the same id', await first.getByText('Replacement fixture').isVisible());
    await first.click(); await askDelete(); await dialog.waitFor(); await approve.click();
    await first.waitFor({ state: 'detached' });
    check('Trusted approval deletes only the specified card', !await hasFirst(p) && await p.locator('#rg-cur [data-key="second"]').isVisible());
    const second = p.locator('#rg-cur [data-key="second"]');
    await second.click(); await askDelete(); await dialog.waitFor();
    await p.route('**/api/board', r => r.request().method() === 'GET'
      ? r.fulfill({ json: null, headers: { etag: '"empty"', 'x-workbench-board-scope': 'replacement-mailbox' } })
      : r.fallback());
    await p.evaluate(() => window.__canvas.boardChanged(null));
    await p.waitForFunction(() => window.__canvas.SAVE.paused === 'conflict' && window.__canvas.SAVE.theirs === null);
    if (await approve.isVisible()) await approve.click();
    check('An approval cannot remove a card after the served board mailbox changes', await second.isVisible());
  } finally { await p.close(); }
});

await section('A named Review action cannot update the retained current card from Graph', async () => {
  const p = await newDaemonPage({ isolated: true });
  p.setDefaultTimeout(5000);
  const writes: ReviewLine[] = [];
  try {
    await p.route('**/api/cards', r => r.fulfill({ json: { cards: [{ id: 'review-fixture', deck: 'test', kind: 'basic', front: 'Review fixture', back: 'answer', file: 'fixture.md', src: 'Fixture' }], root: 'fixture' } }));
    await p.route('**/api/reviews', r => {
      if (r.request().method() === 'POST') writes.push(...r.request().postDataJSON().reviews);
      return r.fulfill({ json: { reviews: writes } });
    });
    await board(p); await open(p, 'review');
    await p.getByText('Review fixture', { exact: true }).waitFor();
    await open(p, 'graph');
    const run = (name: string) => p.evaluate(async name => {
      const L = window.L;
      try { await L.call('call-interactively', [L.intern(name)]); } catch { /* Scope may reject the command. */ }
    }, name);
    await run('wb-review-bury');
    check('Named invocation cannot append a bury record after leaving Review', writes.length === 0, writes);
    if (writes.length) return;
    await open(p, 'review'); await run('wb-review-bury');
    check('The same command buries the actual Review card while Review is live', writes.length === 1 && writes[0].g === -2 && writes[0].card === 'review-fixture', writes);
  } finally { await p.close(); }
});

await section('Graph and canvas actions cannot change hidden view state', async () => {
  const p = await newDaemonPage({ isolated: true });
  p.setDefaultTimeout(5000);
  try {
    await board(p); await open(p, 'graph'); await p.locator('#g-q').fill('First fixture');
    await open(p, 'canvas');
    await nameCommand(p, 'wb-graph-right');
    check('A named Graph direction cannot select a node while Graph is closed', await p.evaluate(() => window.__canvas.G.sel === null));
    await p.evaluate(() => window.__canvas.pickToggle('first', true));
    await open(p, 'graph');
    await nameCommand(p, 'wb-selection-remove');
    check('A named Canvas removal cannot act on the retained selection from Graph', await hasFirst(p) && !await p.locator('dialog:modal').count());
  } finally { await p.close(); }
});

await section('The Canvas remove command confirms deletion of a selected card', async () => {
  const p = await newDaemonPage({ isolated: true });
  p.setDefaultTimeout(5000);
  try {
    await board(p);
    await p.evaluate(() => window.__canvas.pickToggle('first', true));
    await p.locator('#viewport').focus(); await p.keyboard.press('Delete');
    const dialog = p.locator('dialog:modal'), native = await dialog.count() === 1;
    check('Ordinary Canvas cards are not undoable and require confirmation before selection removal', native && await hasFirst(p));
    if (!native) return;
    await p.keyboard.press('Escape');
    check('Cancelling selection removal preserves the card', await hasFirst(p));
    await nameCommand(p, 'wb-selection-remove');
    await dialog.getByRole('button', { name: /delete|remove/i }).last().click();
    check('Approving selection removal deletes the selected card', !await hasFirst(p));
  } finally { await p.close(); }
});

await section('A named Agents back action cannot dismiss a hidden session detail', async () => {
  const p = await newDaemonPage({ isolated: true });
  p.setDefaultTimeout(5000);
  try {
    const time = Date.now();
    const session: ObservedSession = {
      id: 'agent-fixture', key: 'pi/fixture', host: 'fixture', harness: 'pi', project: 'fixture', sessionId: 'fixture',
      title: 'Agent fixture', state: 'running', startedAt: time, lastAt: time, tail: [],
      parent: null, agentType: null, wbSession: null, attach: null, pid: null, transcriptPath: null,
      cwd: null, projectRoot: null, model: null, permissionMode: null, endedAt: null, endReason: null,
      tool: null, pending: null, lastPrompt: null, lastMessage: null,
      counts: { events: 0, prompts: 0, tools: 0, toolFailures: 0, subagents: 0 },
    };
    await p.routeWebSocket(/\/rpc$/, ws => ws.send(JSON.stringify({ t: 'observed', sessions: [session] })));
    await p.setViewportSize({ width: 650, height: 900 });
    await board(p);
    await open(p, 'agents');
    const row = p.locator('#mesh-list [data-id="agent-fixture"]'), back = p.locator('.mesh-back');
    await row.click(); await back.waitFor();
    await open(p, 'graph');
    await nameCommand(p, 'wb-agents-back');
    await open(p, 'agents');
    check('Leaving Agents and running its Back command elsewhere retains the open session detail', await back.isVisible());
    if (!await back.isVisible()) await row.click();
    await back.click();
    check('The live Agents Back control returns to the list', await row.isVisible());
  } finally { await p.close(); }
});

await section('Editor layout rejects a named argument command outside the layout', async () => {
  const p = await newDaemonPage({ isolated: true });
  p.setDefaultTimeout(5000);
  try {
    await board(p);
    await p.evaluate(async () => {
      for (const id of ['scope first tab', 'scope second tab']) await window.__canvas.openView('editor-layout', { kind: 'scratch', id });
    });
    await p.getByRole('tab', { name: 'scope second tab', selected: true }).waitFor();
    await open(p, 'graph');
    await nameCommand(p, 'wb-layout-select-tab');
    const prompt = p.locator('#ask-in');
    check('A named layout action cannot open a layout argument prompt from Graph', await prompt.isHidden());
    if (await prompt.isVisible()) await p.keyboard.press('Escape');
    await open(p, 'editor-layout');
    check('A hidden layout action leaves the selected tab unchanged', await p.getByRole('tab', { name: 'scope second tab', selected: true }).isVisible());
  } finally { await p.close(); }
});

await section('Tasks Save belongs to its open form even when Brain goes offline', async () => {
  const p = await newDaemonPage({ isolated: true });
  p.setDefaultTimeout(5000);
  let online = true, writes = 0;
  try {
    await p.route('**/api/brain/**', r => {
      if (r.request().url().endsWith('/changes')) return r.fulfill({ status: 204 });
      if (r.request().method() !== 'GET') writes++;
      return online ? r.fulfill({ json: { tasks: [] } }) : r.fulfill({ status: 503, json: { error: 'brain_unavailable' } });
    });
    await board(p); await open(p, 'tasks');
    const editor = p.locator('#tk-brain-editor');
    await p.locator('#tk-brain-new').click();
    await editor.getByLabel('Title').fill('Draft while offline');
    online = false;
    await p.evaluate(() => window.L.evalText('(wb-tasks-refresh)'));
    await p.getByText('brain is unavailable.', { exact: false }).first().waitFor({ state: 'attached' });
    await editor.getByRole('button', { name: 'Save' }).click();
    check('Native Save reports offline without losing or submitting the draft',
      await editor.getByText('brain is unavailable. Nothing was sent.').isVisible() && await editor.getByLabel('Title').inputValue() === 'Draft while offline' && !writes);
  } finally { await p.close(); }
});

await section('Unrecoverable Canvas geometry deletions need separate approval', async () => {
  const p = await newDaemonPage({ isolated: true });
  p.setDefaultTimeout(5000);
  const dialog = p.locator('dialog:modal');
  try {
    await board(p, true);
    for (const [command, target, list, removed] of [
      ['wb-shape-remove', 'test-shape', 'shapes', 'test-shape'],
      ['wb-edge-delete', 'test-edge', 'edges', 'test-edge'],
      ['wb-sketch-clear', 'sketch', 'strokes', 'test-stroke'],
    ] as const) {
      const request = () => p.evaluate(async ({ command, target }) => { await window.L.call(command, [target]); }, { command, target });
      const exists = () => p.evaluate(({ list, removed }) => (window.__canvas.S as Board)[list].some(e => e.id === removed), { list, removed });
      await request();
      const native = await dialog.isVisible();
      check(`${command} requests a native confirmation before removing anything`, native && await exists());
      if (!native) continue;
      await p.keyboard.press('Escape');
      check(`Cancelling ${command} leaves its target intact`, await exists());
      if (command === 'wb-shape-remove') {
        await p.locator('.shape[data-id="test-shape"]').click();
        await p.locator('#viewport').focus(); await p.keyboard.press('Delete');
        check('Delete on a singly selected shape uses the same approval boundary', await dialog.isVisible() && await exists());
      } else await request();
      await dialog.getByRole('button', { name: /delete|clear/i }).click();
      check(`Approving ${command} removes the indicated target`, !await exists());
    }
    await p.locator('#st-desk [data-slot="1"]').click();
    await nameCommand(p, 'wb-desk-delete');
    const desk = p.locator('#st-desk [data-slot="1"]');
    const native = await dialog.isVisible();
    check('Deleting a desk confirms loss of its arrangement without removing its cards', native && await desk.isVisible() && await hasFirst(p));
    if (native) {
      await dialog.getByRole('button', { name: /delete desk/i }).click();
      check('Approved desk deletion retains its cards on the Board', !await desk.count() && await hasFirst(p));
    }
  } finally { await p.close(); }
});
