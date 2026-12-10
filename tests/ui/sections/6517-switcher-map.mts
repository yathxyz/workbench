import type { WebSocketRoute } from 'playwright-core';
import { dpage, newDaemonPage, ORIGIN, settled } from '../daemon.mts';
import { check, section, until } from '../shared.mts';

await section('The view switcher uses the live Edwin destination map', async () => {
  const page = await dpage(true, { isolated: true }); page.setDefaultTimeout(5000);
  try {
    await page.evaluate(() => {
      const L = window.L;
      L.call('define-key', [L.get('wb-views-map'), '3', false]);
      L.call('define-key', [L.get('wb-views-map'), 'x', L.intern('wb-view-outline')]);
      L.call('define-key', [L.get('wb-outline-map'), 'x', L.intern('wb-open-view')]);
    });
    await page.locator('#view-name').click();
    const labels = page.locator('#pal-list .pi .l');
    check('Removing graph from the destination map removes it from the switcher; two Outline keys give one choice',
      await labels.filter({ hasText: /^Graph$/ }).count() === 0 && await labels.filter({ hasText: /^Outline$/ }).count() === 1);
    await labels.filter({ hasText: /^Outline$/ }).click();
    check('The selected map entry opens its view', await page.locator('body').getAttribute('data-view') === 'outline');
    await page.evaluate(() => window.__canvas.openView('canvas'));
    await page.keyboard.press('Control+h'); await page.keyboard.press('k');
    await page.keyboard.press('Control+Space'); await page.keyboard.press('Shift+V'); await page.keyboard.press('x');
    check('Describe-key resolves the rebound prefix without executing it', (await page.locator('#toast').innerText()).includes('wb-view-outline') && await page.locator('body').getAttribute('data-view') === 'canvas');
    await page.keyboard.press('Control+Space'); await page.keyboard.press('Shift+V'); await page.keyboard.press('x');
    check('The rebound key completes the destination prefix', await page.locator('#which-key').isHidden() && await page.locator('body').getAttribute('data-view') === 'outline');
    await page.keyboard.press('x'); await page.locator('#ask-in').fill('graph');
    await page.keyboard.press('Escape');
    check('Cancelling an interactive command on a frame-free pane leaves the view alone', await page.locator('#ask').isHidden() && await page.locator('body').getAttribute('data-view') === 'outline');
    await page.locator('#open-palette').click(); await page.locator('#pal-in').fill('>wb-open-view');
    await page.locator('#pal-list .pi[data-command="wb-open-view"]').click();
    const input = page.locator('#ask-in');
    check('Completing-read in the palette includes a registered view even without a switcher key',
      await input.evaluate(el => !!(el as HTMLInputElement).list?.querySelector('option[value="graph"]')));
    await input.fill('ed'); await input.press('Enter');
    check('Ambiguous completion leaves the prompt open', await input.isVisible() && await page.locator('body').getAttribute('data-view') === 'outline');
    await input.fill('gra'); await input.press('Enter');
    await page.locator('body[data-view=graph]').waitFor();
    check('A unique prefix completes to Graph', await page.locator('#ask').isHidden());

    const id = await page.evaluate(async () => {
      const C = window.__canvas, name = 'Switcher map fixture';
      await C.AGENT_TOOLS.find((t: AgentTool) => t.name === 'publish_artifact').run({ name, html: '<p>Switcher fixture</p>', capabilities: {}, asView: true });
      return Object.values<ArtifactNode>(C.S.nodes).find(n => n.kind === 'artifact' && n.name === name)!.id;
    });
    const lookup = () => page.evaluate(id => {
      const { L } = window; L.resetOps(); L.set('test-view-id', 'artifact:' + id);
      return L.evalText('(let ((entry (assoc test-view-id (wb-views)))) (and entry (cdr entry)))');
    }, id);
    check('wb-views exposes the live artifact id and title as a Scheme pair', await lookup() === 'Switcher map fixture');
    try {
      await page.evaluate(() => window.__canvas.openView('canvas'));
      await page.locator('#view-name').click(); await labels.filter({ hasText: /^Switcher map fixture$/ }).click();
      check('An agent-created artifact immediately has a switcher command', await page.locator('body').getAttribute('data-view') === 'artifact:' + id);
    } finally { await page.evaluate(id => window.__canvas.removeNode(id), id); await settled(page); }
    check('A removed artifact no longer appears in wb-views', await lookup() === false);
    await page.locator('#view-name').click();
    check('Removing the artifact retires both its command and its switcher row', !await page.evaluate(id => window.L.isCommand(window.L.intern('wb-view-artifact:' + id)), id) &&
      await labels.filter({ hasText: /^Switcher map fixture$/ }).count() === 0);
  } finally { await page.close(); }
});

await section('Frame-free view completion follows board adoption while the prompt is open', async () => {
  const page = await newDaemonPage({ isolated: true });
  page.setDefaultTimeout(5000);
  const id = 'completion-fixture', view = 'artifact:' + id, prefix = 'artifact:completion-';
  const artifact: ArtifactNode = { id, kind: 'artifact', name: 'Completion fixture', x: 0, y: 0, w: 200, h: 150,
    head: 'a'.repeat(64), capabilities: {}, db: { docs: {} } };
  const board: Board = { v: 5, nodes: {}, edges: [], strokes: [], shapes: [], views: {}, cam: { x: 0, y: 0, z: 1 } };
  let revision = 0, socket: WebSocketRoute | undefined;
  const etag = () => `"completion-${revision}"`;
  const adopt = async (present: boolean) => {
    if (present) board.nodes[id] = artifact; else delete board.nodes[id];
    revision++;
    socket!.send(JSON.stringify({ t: 'board', etag: etag() }));
    await page.waitForFunction(({ id, present }) => !!window.__canvas.S.nodes[id] === present, { id, present });
  };
  const input = page.locator('#ask-in'), body = page.locator('body');
  const listed = () => input.evaluate((el: HTMLInputElement, id) => Array.from(el.list?.options ?? []).some(option => option.value === id), view);
  const openPrompt = async () => {
    await page.locator('#open-palette').click(); await page.locator('#pal-in').fill('>wb-open-view');
    await page.locator('#pal-list .pi[data-command="wb-open-view"]').click();
    await input.waitFor();
  };
  try {
    await page.routeWebSocket('**/rpc', ws => { socket = ws; });
    await page.route('**/api/board', r => r.fulfill({ json: board, headers: { etag: etag(), 'x-workbench-board-scope': 'view-completion' } }));
    await page.route(`**/api/artifact/${id}`, r => r.fulfill({ json: {
      meta: { head: artifact.head }, content: { kind: 'page', html: '<p>Completion fixture</p>' },
    } }));
    await page.route(`**/api/db/${id}`, r => r.fulfill({ json: { docs: {} } }));
    await page.goto(ORIGIN);
    await page.waitForFunction(() => window.__canvas?.BOOTED && window.__perf?.frame?.ready, undefined, { timeout: 30000 });
    if (!await until(() => socket, 5000)) throw new Error('board socket did not connect');
    await page.evaluate(() => window.__canvas.openView('outline'));
    await openPrompt();
    await input.fill(prefix);
    await adopt(true);
    await page.evaluate(() => window.L.call('define-key', [window.L.get('wb-views-map'), 'a', false]));
    check('An adopted artifact appears in the open native datalist without disturbing the typed prefix',
      await input.isVisible() && await input.inputValue() === prefix && await listed());
    await input.press('Enter');
    check('A unique prefix submits to the newly registered view even without its switcher key',
      await body.getAttribute('data-view') === view && await input.isHidden());
    if (await input.isVisible()) await input.press('Escape');

    await page.evaluate(() => window.__canvas.openView('outline'));
    await openPrompt();
    await input.fill(view);
    await adopt(false);
    check('Removing an artifact removes its option from the open native datalist', await input.isVisible() && !await listed());
    await input.press('Enter');
    check('An exact but removed artifact ID is rejected without closing the prompt',
      await input.isVisible() && await body.getAttribute('data-view') === 'outline');
    await page.keyboard.press('Escape');
    await adopt(true);
    check('Registry changes after closing the prompt do not repopulate its datalist',
      await input.isHidden() && !await input.evaluate((el: HTMLInputElement) => el.list || document.querySelector('#ask-options option')));
  } finally { await page.close(); }
});
