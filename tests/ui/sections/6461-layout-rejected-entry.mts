import fs from 'node:fs';
import path from 'node:path';
import { dpage, H } from '../daemon.mts';
import { check, section, until } from '../shared.mts';

await section('Rejected targets do not leave a full editor group parked or steal focus from newer navigation', async () => {
  const p = await dpage(true, { isolated: true }); p.setDefaultTimeout(5000);
  const folder = fs.mkdtempSync(path.join(H.notesDir, 'layout-rejected-'));
  const file = (name: string) => `${path.basename(folder)}/${name}.md`;
  const previous = file('previous'), excess = file('excess'), broken = file('broken');
  const content = 'Contents of the previously selected tab';
  const scratch = (id: string) => ({ kind: 'scratch', id });
  const layout = p.locator('#v-editor-layout');
  const groups = layout.locator('.layout-group'), left = groups.nth(0), right = groups.nth(1);
  const frame = (group: typeof left) => group.locator('.edwin-frame');
  const visiblePrevious = () => frame(left).getByText(content, { exact: true }).isVisible();
  const focused = (group: typeof left) => group.evaluate(el => document.activeElement?.closest('.edwin-frame')?.closest('.layout-group') === el);
  const activeTab = (group: typeof left) => group.getByRole('tab', { selected: true }).allTextContents().then(names => names.join(','));
  const view = (name: string) => p.evaluate(name => window.__canvas.openView(name), name);
  const enter = (target: ReturnType<typeof scratch>) => p.evaluate(target => window.__canvas.openView('editor-layout', target), target);
  const follow = (path: string) => p.evaluate(path => window.__canvas.noteOpen({ path, line: 1 }), path);
  const toast = p.locator('#toast');
  try {
    fs.writeFileSync(path.join(H.notesDir, previous), content + '\n');
    fs.writeFileSync(path.join(H.notesDir, excess), 'The extra file must not open\n');
    fs.writeFileSync(path.join(H.notesDir, broken), Buffer.from([0xff, 0x00]));
    const tabs = Array.from({ length: 64 }, (_, i) => ({ target: i === 17 ? { kind: 'file', path: previous } : scratch(`Saved scratch ${i}`) }));
    await p.evaluate(({ tabs, other }) => localStorage.setItem(window.__canvas.viewKey() + ':v1:editor-layout', JSON.stringify({
      sidebarOpen: false, splits: { active: 0, tree: { axis: 'row', first: { group: { tabs, selected: 17 } },
        second: { group: { tabs: [{ target: other }], selected: 0 } } } },
    })), { tabs, other: scratch('Right original') });
    await view('editor-layout');
    await frame(left).getByText(content, { exact: true }).waitFor();
    await view('graph');

    const gate = await p.evaluateHandle(previous => {
      const sync = window.Ed.sync, call = sync.call, hold = Promise.withResolvers<void>();
      const gate = { held: false, release() { sync.call = call; hold.resolve(); } };
      sync.call = async req => {
        const result = await call(req);
        if (req.cmd === 'visit-id' && req.args[0] === previous) { gate.held = true; await hold.promise; }
        return result;
      };
      return gate;
    }, previous);
    try {
      const opened = await follow(excess);
      check('At capacity an external file link is rejected and the pre-existing selection starts restoring', !opened &&
        (await toast.textContent())?.includes('64 tabs') && await left.getByRole('tab').count() === 64 &&
        await activeTab(left) === previous && await left.getByText('Opening…', { exact: true }).isVisible());
      let held = false;
      if (await left.getByText('Opening…', { exact: true }).isVisible()) held = !!await until(() => gate.evaluate(g => g.held), 3000);
      await frame(right).locator('textarea').focus();
      await enter(scratch('Right newer navigation'));
      await gate.evaluate(g => g.release());
      check('The previous file becomes visible without overriding a newer navigation or focus in the other group',
        held && !!await until(visiblePrevious, 3500) && await activeTab(left) === previous &&
        await activeTab(right) === 'Right newer navigation' && await focused(right));
    } finally { await gate.evaluate(g => g.release()); await gate.dispose(); }

    const duplicate = 'Saved scratch 4';
    // Use a tab rather than the old frame to activate the full group even on the failing build.
    await left.getByRole('tab', { name: previous, exact: true }).focus();
    await view('graph');
    await enter(scratch(duplicate));
    const input = frame(left).locator('textarea');
    await input.waitFor();
    check('An already-saved target opens at capacity without reviving the old tab', await activeTab(left) === duplicate &&
      await left.getByRole('tab').count() === 64 && await frame(left).count() === 1 && !await visiblePrevious());
    const liveInput = await input.elementHandle();
    await input.focus();
    check('A rejection in a live layout leaves the existing editor and its focus intact', !await follow(excess) &&
      await activeTab(left) === duplicate && await liveInput.evaluate(el => el.isConnected && document.activeElement === el));

    await layout.getByRole('button', { name: 'Close tab', exact: true }).click();
    check('An admitted target that fails to load displays its error instead of reopening the prior tab', !await follow(broken) &&
      await activeTab(left) === broken && await left.getByText(/not UTF-8/).isVisible() && await frame(left).count() === 0);
  } finally { await p.close(); fs.rmSync(folder, { recursive: true, force: true }); }
});
