import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { dpage, H, newDaemonPage, ORIGIN, ptyOf, sessions, settled } from '../daemon.mts';
import { artifactContent, check, section, until } from '../shared.mts';

await section('Cold layout restore maps the raw selected tab rather than the filtered index', async () => {
  const p = await dpage(true, { isolated: true }); p.setDefaultTimeout(5000);
  const folder = fs.mkdtempSync(path.join(H.notesDir, 'layout-selection-'));
  const file = `${path.basename(folder)}/selected.md`, content = 'The saved file is selected';
  const fileTab = { target: { kind: 'file', path: file }, pos: 4 };
  const scratch = { target: { kind: 'scratch', id: 'Other saved text' } };
  const bad = { target: { kind: 'unknown' } };
  const layout = p.locator('#v-editor-layout');
  const groups = layout.locator('.layout-group');
  const names = (i: number, selected?: boolean) => groups.nth(i).getByRole('tab', { selected }).allTextContents();
  const selected = async (i: number) => (await names(i, true)).join(',');
  let id: string | undefined;
  try {
    fs.writeFileSync(path.join(H.notesDir, file), content + '\n');
    id = await p.evaluate(async () => {
      const c = window.__canvas; await c.openView('canvas');
      return c.addNode({ kind: 'artifact', name: 'Parked artifact', capabilities: {}, x: 65, y: 120, w: 340, h: 270,
        html: '<p id="probe"></p><script>document.getElementById("probe").textContent = "Artifact script ran"</script>' }).id;
    });
    const artifact = { target: { kind: 'artifact', id } };
    const leaf = (tabs: unknown[], selected: number) => ({ group: { tabs, selected } });
    await p.evaluate(tree => localStorage.setItem(window.__canvas.viewKey() + ':v1:editor-layout',
      JSON.stringify({ sidebarOpen: false, splits: { tree, active: 0 } })), {
      axis: 'row', first: { axis: 'column', first: leaf([bad, fileTab, artifact], 1), second: leaf([artifact, bad, scratch], 1) },
      second: { axis: 'column', first: leaf([fileTab, fileTab, scratch, artifact], 2), second: leaf([fileTab, scratch, fileTab], 2) },
    });
    await p.evaluate(() => window.__canvas.openView('editor-layout'));
    const order = [await selected(0), await selected(1), await selected(2), await selected(3)];
    check('Dropping an invalid tab before the saved selection opens the file and does not mount the neighboring artifact',
      order[0] === file && !!await until(() => groups.nth(0).locator('.edwin-frame').getByText(content, { exact: true }).isVisible(), 3500) &&
      await groups.nth(0).locator('iframe').count() === 0, order);
    check('A rejected selected entry leaves its group unselected, without executing the retained artifact',
      order[1] === '' && await groups.nth(1).getByText('No tab selected.', { exact: false }).isVisible() &&
      await groups.nth(1).locator('iframe').count() === 0 && (await names(1)).join(',') === 'Parked artifact,Other saved text', order);
    check('Repeated editor targets are one tab, and an earlier duplicate does not shift the raw selection',
      order[2] === 'Other saved text' && (await names(2)).join(',') === `${file},Other saved text,Parked artifact`, await names(2));
    check('Selecting the duplicate in storage still selects its surviving target', order[3] === file &&
      (await names(3)).join(',') === `${file},Other saved text`, await names(3));
    await groups.nth(1).getByRole('tab', { name: 'Parked artifact' }).click();
    check('Retained tabs can still be opened explicitly after a rejected selection',
      !!await until(() => artifactContent(groups.nth(1).locator('iframe')).getByText('Artifact script ran').isVisible(), 3500));
  } finally {
    try {
      if (id) await p.evaluate(id => window.__canvas.removeNode(id), id);
      await settled(p);
    } finally { await p.close(); fs.rmSync(folder, { recursive: true, force: true }); }
  }
});

await section('Cold panel restore only attaches its valid selected session incarnation', async () => {
  const p = await dpage(true, { isolated: true }); p.setDefaultTimeout(5000);
  const ownerPage = await newDaemonPage({ isolated: true });
  const panel = p.locator('#v-editor-layout .layout-panel');
  const ids = ['restore-a', 'restore-b', 'restore-c'].map(prefix => `${prefix}-${randomUUID()}`);
  const openOwners = () => ownerPage.evaluateHandle(ids => {
    const sockets = ids.map(id => {
      const ws = new WebSocket(location.origin.replace(/^http/, 'ws') + '/pty');
      ws.onopen = () => ws.send(JSON.stringify({ t: 'open', id, cmd: `printf '${id}\\n'; exec cat`, shell: 'bash', spawn: true, cols: 80, rows: 24 }));
      return ws;
    });
    return { kill() { for (const ws of sockets) if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ t: 'kill' })); } };
  }, ids);
  let owners: Awaited<ReturnType<typeof openOwners>> | undefined;
  try {
    await ownerPage.goto(ORIGIN + '/api/info');
    owners = await openOwners();
    const listed = await until(async () => {
      const live = await sessions();
      return ids.every(id => live.some(s => s.sid === id && s.alive)) ? live : undefined;
    }, 5000);
    if (!listed) throw new Error('All three real terminal sessions must be running');
    const [a, b, c] = ids.map(id => {
      const { sid, host: source, createdAt: epoch } = listed.find(s => s.sid === id)!;
      return { sid, source, epoch };
    });
    const bad = { ...a, epoch: -1 };
    const borrowed = (since: number) => ptyOf(p).slice(since).flatMap(({ open }) => open && !open.spawn && ids.includes(open.id) ? [open.id] : []);
    const restore = async (tabs: typeof a[], selected: number) => {
      await p.evaluate(async panel => {
        const c = window.__canvas; await c.openView('graph');
        localStorage.setItem(c.viewKey() + ':v1:editor-layout', JSON.stringify({ sidebarOpen: false, panel }));
      }, { open: true, tabs, selected });
      const since = ptyOf(p).length;
      await p.reload();
      await p.waitForFunction(() => window.__canvas?.BOOTED && document.body.dataset.view === 'graph');
      await p.evaluate(() => window.__canvas.openView('editor-layout'));
      const tabsNow = await panel.getByRole('tab').allTextContents();
      const active = (await panel.getByRole('tab', { selected: true }).allTextContents()).join(',');
      if (active) await until(() => panel.locator('.xterm-rows').getByText(active, { exact: true }).isVisible(), 3500);
      const attached = borrowed(since);
      return { active, tabsNow, attached };
    };
    for (const [label, raw, index, expect] of [
      ['Invalid earlier entry does not shift the selected session', [bad, a, b, c], 1, a.sid],
      ['Duplicate earlier entry does not shift the selected session', [a, a, b, c], 2, b.sid],
      ['A selected duplicate attaches its one surviving incarnation', [a, b, c, a], 3, a.sid],
      ['Rejected selected entry does not attach a neighboring session', [a, bad, b, c], 1, ''],
      ['An out-of-range selection does not attach any session', [a, b, c], 24, ''],
    ] as const) {
      const result = await restore([...raw], index);
      check(label, result.active === expect && result.tabsNow.join(',') === ids.join(',') && result.attached.join(',') === expect &&
        (expect !== '' || await panel.getByText('No session selected.', { exact: false }).isVisible() && await panel.locator('.xterm').count() === 0), result);
    }
    const since = ptyOf(p).length;
    await p.evaluate(() => window.__canvas.openView('graph'));
    const rejected = await p.evaluate(async ref => {
      try { await window.__canvas.openView('editor-layout', { kind: 'session', ...ref, epoch: ref.epoch + 1 }); }
      catch (e) { return String(e); }
      return '';
    }, a);
    check('Entering for an invalid session target leaves the restored panel available without borrowing another session',
      rejected.includes('was replaced') && await panel.getByText('No session selected.', { exact: false }).isVisible() && borrowed(since).length === 0);
    await p.evaluate(async ref => {
      const target = { kind: 'session', ...ref };
      await window.__canvas.openView('editor-layout', target);
      await window.__canvas.openView('editor-layout', target);
    }, b);
    check('Targeting the same retained panel tab twice selects its sole borrowed viewer',
      await panel.getByRole('tab', { name: b.sid, exact: true, selected: true }).count() === 1 &&
      await panel.getByRole('tab').count() === ids.length &&
      !!await until(() => borrowed(since).join(',') === b.sid, 3500) && await panel.locator('.xterm').count() === 1);
  } finally {
    if (owners) {
      await owners.evaluate(o => o.kill());
      await until(async () => !(await sessions()).some(s => s.alive && ids.includes(s.sid)), 3000);
      await owners.dispose();
    }
    await ownerPage.close();
    await p.close();
  }
});
