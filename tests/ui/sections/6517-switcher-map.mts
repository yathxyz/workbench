import { dpage, settled } from '../daemon.mts';
import { check, section } from '../shared.mts';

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
