import { newDaemonPage, ORIGIN, settled } from '../daemon.mts';
import { check, section } from '../shared.mts';

const board = () => ({ v: 5, nodes: {}, edges: [], strokes: [], shapes: [], views: {}, cam: { x: 0, y: 0, z: 1 } });

await section('The palette remembers command choices on this device for this board', async () => {
  const p = await newDaemonPage({ isolated: true });
  p.setDefaultTimeout(5000);
  try {
    const help = 'wb-help', legacy = 'wb-export-canvas';
    const data = { ...board(), recentCmds: [legacy] };
    let scope = 'command-preferences-one', writes = 0;
    await p.route('**/api/board', r => {
      const headers = { etag: '"command-preferences"', 'x-workbench-board-scope': scope };
      if (r.request().method() === 'GET') return r.fulfill({ json: data, headers });
      writes++;
      return r.fulfill({ status: 204, headers });
    });
    const load = async () => { await p.goto(ORIGIN + '/'); await p.waitForFunction(() => window.__canvas?.BOOTED); };
    const input = p.locator('#pal-in'), selected = p.locator('#pal-list .pi.sel[data-command]');
    const open = () => p.locator('#open-palette').click();
    const first = () => selected.evaluateAll(rows => (rows[0] as HTMLElement | undefined)?.dataset.command ?? null);
    const serialized = () => p.evaluate(() => JSON.parse(window.__canvas.serialize()));

    await load(); await settled(p);
    await open();
    check('An old board’s recent commands are not imported into an empty palette', await first() === null);
    check('Legacy command history is dropped from shared board output', !Object.hasOwn(await serialized(), 'recentCmds'));
    const before = writes;
    await input.fill('>' + help); await p.keyboard.press('Enter');
    await p.locator('#help').waitFor(); await p.locator('#help-close').click();
    await open();
    check('A normal palette use brings that command to the top of the empty palette', await first() === help);
    check('Opening Help from the palette neither dirties nor writes the board',
      !await p.evaluate(() => window.__canvas.unsaved()) && writes === before && !Object.hasOwn(await serialized(), 'recentCmds'));
    await p.keyboard.press('Escape');

    await p.evaluate(incoming => window.__canvas.boardAdopt(incoming), data);
    await open();
    check('Taking a shared revision cannot replace what the device remembers', await first() === help && !Object.hasOwn(await serialized(), 'recentCmds'));
    await p.keyboard.press('Escape');

    scope = 'command-preferences-two'; await load(); await open();
    check('Another board on the same origin has no history from the first board', await first() === null);
    scope = 'command-preferences-one'; await load(); await open();
    check('Reloading the first board restores the locally remembered command', await first() === help);
  } finally { await p.close(); }
});

await section('The desk pager uses validated numbered destinations', async () => {
  const p = await newDaemonPage({ isolated: true });
  p.setDefaultTimeout(5000);
  try {
    const desk = (slot: string | number, name: string) => ({ slot, name, members: {} });
    const invalid = [desk(0, 'Not the Board'), desk('3', 'Text number'), desk(3.5, 'Fractional number'), desk(9, 'Not Attention'), desk(10, 'Out of range')];
    const data = { ...board(), desks: [desk(2, 'Pinned notes'), desk(2, 'Duplicate'), ...invalid] };
    const headers = { etag: '"desk-destinations"', 'x-workbench-board-scope': 'desk-destinations' };
    await p.route('**/api/board', r => r.fulfill(r.request().method() === 'GET' ? { json: data, headers } : { status: 204, headers }));
    await p.goto(ORIGIN + '/'); await p.waitForFunction(() => window.__canvas?.BOOTED);
    const pager = p.locator('#st-desk'), saved = () => p.evaluate(() => JSON.parse(window.__canvas.serialize()).desks.map((d: Desk) => d.slot + ' ' + d.name));
    const buttons = () => pager.locator('button').allTextContents();
    const initial = await buttons();
    check('Only the first pinned desk at an integral slot 1–8 is shown at boot', initial.join(', ') === '0, 2 Pinned notes', initial);
    check('Writing the board keeps only the validated pinned desk', (await saved()).join(', ') === '2 Pinned notes');
    await pager.getByRole('button', { name: '2 Pinned notes', exact: true }).click();
    const current = () => p.evaluate(() => window.__canvas.DESK.cur);
    check('The valid pager button navigates to its numbered desk', await current() === 2);
    await p.evaluate(() => window.L.call('wb-desk-go'));
    const number = p.locator('#ask-in');
    await number.fill('4.5'); await number.press('Enter');
    check('A fractional destination is rejected instead of truncated at navigation', await current() === 2);

    await p.evaluate(() => window.__canvas.deskGo(0, true));
    await p.evaluate(incoming => window.__canvas.boardAdopt(incoming), { ...board(), desks: [desk(8, 'Pinned plans'), ...invalid] });
    const adopted = await buttons();
    check('A shared revision applies the same slot validation before the pager updates', adopted.join(', ') === '0, 8 Pinned plans', adopted);
    check('Writing the adopted board cannot preserve invalid slots', (await saved()).join(', ') === '8 Pinned plans');
  } finally { await p.close(); }
});

await section('The leader accepts only the configured key choices', async () => {
  const p = await newDaemonPage({ isolated: true });
  p.setDefaultTimeout(5000);
  try {
    let leader: string | undefined;
    const headers = { etag: '"leader-choice"', 'x-workbench-board-scope': 'leader-choice' };
    await p.route('**/api/board', r => r.fulfill(r.request().method() === 'GET' ? { json: { ...board(), leader }, headers } : { status: 204, headers }));
    const load = async () => { await p.goto(ORIGIN + '/'); await p.waitForFunction(() => window.__canvas?.BOOTED); };
    await load();
    await p.evaluate(() => window.L.call('wb-leader-f1'));
    const unchanged = await p.evaluate(() => {
      const C = window.__canvas;
      try { C.setLeader('toString'); } catch { return false; }
      return C.S.leader === 'F1';
    });
    await p.keyboard.press('F1');
    const menu = p.locator('#which-key');
    check('An inherited name cannot replace a supported leader choice', unchanged && await menu.isVisible());

    leader = 'toString'; await load(); await p.keyboard.press('Control+Space');
    check('A board with an unsupported leader still opens the default Ctrl-Space leader', await menu.isVisible());
  } finally { await p.close(); }
});
