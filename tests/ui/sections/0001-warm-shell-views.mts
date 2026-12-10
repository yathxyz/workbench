import { ORIGIN, settled } from '../daemon.mts';
import { check, section, state, watchErrors } from '../shared.mts';

await section('Warm shell and view transitions', async () => {
  const ctx = await state.browser.newContext({ serviceWorkers: 'allow', viewport: { width: 1500, height: 950 } });
  try {
    const p = await ctx.newPage(); watchErrors(p);
    const root = ORIGIN + '/', app = new URL('app.js', root).href;
    const cold = await p.goto(root);
    await p.waitForFunction(() => navigator.serviceWorker.controller?.state === 'activated');
    check('The initial navigation uses the network and the app installs its own controlling worker',
      cold?.ok() && !cold.fromServiceWorker() && await p.evaluate(() => navigator.serviceWorker.controller?.scriptURL === new URL('sw.js', location.href).href));

    // The worker is network-first. Fail only its document and app.js fetches, not the
    // browser's navigation or the board API. A response merely being from a worker is
    // insufficient: in the normal online case the worker forwards a network response.
    const sources = new Map<string, string | undefined>(), cdp = await ctx.newCDPSession(p);
    cdp.on('Network.responseReceived', ({ response }) => {
      if (response.url === root || response.url === app) sources.set(response.url, response.serviceWorkerResponseSource);
    });
    await cdp.send('Network.enable');
    await ctx.route(u => u.href === root || u.href === app, r => r.request().serviceWorker() ? r.abort('failed') : r.continue());
    const [board, warm] = await Promise.all([p.waitForResponse(r => r.url() === ORIGIN + '/api/board' && r.request().method() === 'GET'), p.reload()]);
    await p.waitForFunction(() => window.__canvas?.BOOTED && window.__perf?.frame?.ready);
    check('A warm reload gets the document and app.js from Cache Storage and the board from wb-web',
      warm?.ok() && warm.fromServiceWorker() && [root, app].every(url => sources.get(url) === 'cache-storage') && board.ok() && !board.fromServiceWorker(), Object.fromEntries(sources));

    const switcher = p.locator('#view-name'), card = await p.locator('#nodes .node').first().elementHandle();
    const views = ['Navigator', 'Graph', 'Editor', 'Outline', 'Tasks', 'Review', 'Agents'];
    try {
      for (const [i, title] of views.entries()) {
        await switcher.press('Alt+Digit' + (i + 2));
        const pane = p.locator('.view:visible');
        check(`Warm shell: Alt-${i + 2} shows only ${title}`, await switcher.innerText() === title && await pane.count() === 1 && await pane.getAttribute('aria-label') === title);
        if (title === 'Tasks') {
          const status = p.getByText('brain is not configured.', { exact: true }); await status.waitFor();
          const [refresh] = await Promise.all([p.waitForResponse(r => r.url().split('?')[0] === ORIGIN + '/api/brain/tasks'), switcher.press('Alt+Digit6')]);
          check('Reselecting Tasks fetches a fresh task list without leaving the view',
            !refresh.fromServiceWorker() && (await refresh.json()).code === 'brain_not_configured' && await status.isVisible());
        }
      }
    } finally { await switcher.press('Alt+Digit1'); await settled(p); }
    check('Returning to Canvas reveals the original mounted card', await switcher.innerText() === 'Canvas' && !await p.locator('.view:visible').count() && await card!.evaluate(e => e.isConnected));

    await p.evaluate(() => window.__canvas.openView('graph', { kind: 'node', id: 'plans' }));
    await p.locator('#g-q').fill('keep my search');
    const search = await p.locator('#g-q').elementHandle();
    const first = await p.locator('#g-card .gc-head b').textContent();
    await p.evaluate(() => window.__canvas.openView('graph', { kind: 'node', id: 'log' }));
    check('A second target selects a different node in the mounted Graph, preserving its search',
      first === 'plans' && await p.locator('#g-card .gc-head b').textContent() === 'log' &&
      await search!.evaluate(e => e === document.querySelector('#g-q')) && await p.locator('#g-q').inputValue() === 'keep my search');
    for (const [view, message] of [['outline', 'cannot open'], ['missing-view', 'Unknown view']]) {
      const error = await p.evaluate(async view => {
        try { await window.__canvas.openView(view, { kind: 'brain', id: '0194a000-0000-7000-8000-000000000001' }); return ''; }
        catch (e) { return String(e); }
      }, view);
      check(`Rejected navigation (${view}) keeps the current view and explains why`,
        error.includes(message) && (await p.locator('#toast').innerText()).includes(message) && await switcher.innerText() === 'Graph');
    }

    await p.locator('#g-ghost').uncheck();
    await p.reload();
    await p.waitForFunction(() => window.__canvas?.BOOTED);
    check('The selected view and its graph filters restore on this device',
      await switcher.innerText() === 'Graph' && !await p.locator('#g-ghost').isChecked());
    const other = await state.browser.newPage({ serviceWorkers: 'block' });
    try {
      await other.goto(root); await other.waitForFunction(() => window.__canvas?.BOOTED);
      check('Another device did not switch to Graph', await other.locator('#view-name').innerText() === 'Canvas');
      await other.evaluate(() => window.__canvas.openView('graph'));
      check('Another device retains its own graph filters', await other.locator('#g-ghost').isChecked());
    } finally { await other.close(); }
  } finally { await ctx.close(); }
});
