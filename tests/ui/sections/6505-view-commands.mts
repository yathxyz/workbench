import { dpage } from '../daemon.mts';
import { check, section } from '../shared.mts';

await section('Graph search, editor and outline controls use live Workbench commands', async () => {
  const p = await dpage(true, { isolated: true });
  p.setDefaultTimeout(5000);
  try {
    const graph = p.locator('#v-graph'), card = p.locator('#g-card'), query = p.locator('#g-q');
    const open = (view: string) => p.evaluate(view => window.__canvas.openView(view), view);
    await open('graph');
    const target = await p.evaluate(() => {
      const nodes = [...window.__canvas.G.N.values()] as { id: string; kind: string; label: string }[];
      const page = nodes.find(n => n.kind === 'buffer' && nodes.filter(other => other.label.toLowerCase().includes(n.label.toLowerCase())).length === 1)!;
      return { id: page.id, label: page.label };
    });
    const selected = () => p.waitForFunction(id => window.__canvas.G.sel === id, target.id);
    await query.fill(target.label); await query.press('Enter'); await selected();
    await p.evaluate(() => { window.L.evalText(`
      (define-key wb-graph-search-map "RET" 'wb-graph-clear-selection)
      (define-key wb-graph-search-map "C-RET" 'wb-graph-search-select)`); });
    await query.press('Enter'); await card.waitFor({ state: 'hidden' });
    await query.press('Control+Enter'); await selected();
    check('Scheme can move Graph search activation without changing the query', await query.inputValue() === target.label);
    await p.evaluate(() => window.L.evalText(`(define-key wb-graph-map "x" 'wb-graph-clear-selection)`));
    await p.waitForFunction(() => document.querySelector('.gc-hint .gc-key')?.textContent === 'x, ');
    await graph.focus(); await p.keyboard.press('x'); await card.waitFor({ state: 'hidden' });
    await query.press('Control+Enter'); await selected();
    check('The graph selection hint follows the same rebound command that cleared the selection', await card.isVisible());

    await graph.focus(); await p.keyboard.press('Enter');
    await p.locator('#v-editor').waitFor();
    const crumb = p.locator('#ed-crumb');
    check('Graph Return outside the search field opens the selected page', (await crumb.innerText()).endsWith(target.label));
    await p.locator('#ed-new').click(); await p.locator('#ask-in').waitFor();
    check('The Editor New page control opens the page name prompt', await p.locator('#ask-label').innerText() === 'New page name');
    await p.keyboard.press('Escape'); await p.locator('#ask').waitFor({ state: 'hidden' });
    await p.locator('#ed-canvas').click(); await p.locator('body[data-view=canvas]').waitFor();

    await open('outline');
    const row = p.locator('.ol-row').filter({ has: p.locator('.ol-name').filter({ hasText: target.label }) }).first();
    await row.getByRole('button', { name: 'edit', exact: true }).click(); await p.locator('#v-editor').waitFor();
    check('The outline alternate opens the page named by that row', (await crumb.innerText()).endsWith(target.label));

    await open('graph'); await query.press('Control+Enter'); await selected();
    await p.evaluate(() => { window.L.evalText(`
      (define-command (wb-graph-fit) "Clear the selection instead." (interactive) (wb-graph-clear-selection))`); });
    await p.locator('#g-fit').click();
    check('A Graph toolbar click uses the redefined Edwin command', await p.waitForFunction(() => window.__canvas.G.sel === null).then(() => true));
  } finally { await p.close(); }
});

await section('Agents grouping and ended filters share controls and commands', async () => {
  const p = await dpage(true, { isolated: true });
  p.setDefaultTimeout(5000);
  try {
    await p.evaluate(() => window.__canvas.openView('agents'));
    const byTask = p.locator('#mesh-by-task'), ended = p.locator('#mesh-ended');
    await byTask.check();
    await p.locator('#mesh-list').focus(); await p.keyboard.press('g');
    await p.waitForFunction(() => !document.querySelector<HTMLInputElement>('#mesh-by-task')!.checked);
    await ended.check();
    await p.evaluate(async () => { await window.L.evalText('(wb-agents-toggle-ended)'); });
    check('The Agents filter command and native checkbox change the same setting', !await ended.isChecked() && !await byTask.isChecked());
  } finally { await p.close(); }
});
