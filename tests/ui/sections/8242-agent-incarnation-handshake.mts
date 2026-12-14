import type { WebSocketRoute } from 'playwright-core';
import { newDaemonPage, ORIGIN } from '../daemon.mts';
import { routeSocket } from '../native-socket.mts';
import { check, section, TMP, until } from '../shared.mts';

await section('Agent actions use the current ACP attachment’s attestation', async () => {
  const p = await newDaemonPage({ isolated: true }); p.setDefaultTimeout(5000);
  const sid = 'agent_caps_8242', epoch = 8242;
  let attested = true, actor: WebSocketRoute | undefined;
  let info: AcpInfo = { sid, kind: 'acp', host: 'local', createdAt: epoch, updatedAt: epoch, alive: true, cwd: TMP,
    state: 'idle', viewers: 1, fault: null, acp: { agent: 'stub', agentSessionId: 'fixture', revivable: true, activity: 'none',
      pending: [], last: null, headSeq: 0, seenSeq: 0, title: null, modeId: null } };
  const mount = (id: string) => p.evaluate(({ id, cwd }) => {
    const C = window.__canvas; C.openView('canvas');
    C.jumpNode(C.addNode({ id, kind: 'acp', agent: 'stub', name: 'Connection fixture', cwd, x: 100, y: 100, w: 680, h: 500, _spawn: false }), 1);
  }, { id, cwd: TMP });
  const sent: AcpClientMsg[] = [];
  const card = p.locator(`.node[data-id="${sid}"]`), draft = card.locator('.ag-in textarea');
  const queue = card.getByRole('button', { name: 'Queue prompt', exact: true });
  const paint = () => p.evaluate(() => new Promise<void>(r => requestAnimationFrame(() => requestAnimationFrame(() => r()))));
  const post = (m: AcpServerMsg) => actor!.send(JSON.stringify(m));
  const ready = () => p.waitForFunction(sid => window.__canvas.live[sid]?.backend.promptable(), sid);
  const revive = () => sent.filter(m => m.t === 'revive');
  const key = async (tail = 'v') => {
    await card.locator('.ag-reader .ed-input').focus(); await p.keyboard.press('Control+c'); await p.keyboard.press(tail); await paint();
  };
  const stopped = async () => {
    info = { ...info, alive: false, state: 'exited' }; post({ t: 'info', info });
    await card.getByTitle(/^Revive: restart the agent/).waitFor();
  };
  try {
    await p.route('**/api/board', r => r.request().method() === 'GET'
      ? r.fulfill({ json: { v: 5, nodes: {}, edges: [], strokes: [], shapes: [], views: {}, cam: { x: 0, y: 0, z: 1 } }, headers: { etag: '"caps"', 'x-workbench-board-scope': 'caps-8242' } })
      : r.fulfill({ status: 204 }));
    await routeSocket(p, /\/rpc$/, ws => {
      const server = ws.connectToServer();
      server.onMessage(raw => { const m = JSON.parse(String(raw)); ws.send(m.t === 'hub' ? JSON.stringify({ ...m, acpIncarnationActions: true }) : raw); });
    });
    await routeSocket(p, /\/acp$/, ws => ws.onMessage(raw => {
      const m = JSON.parse(String(raw)) as AcpClientMsg;
      if (m.t !== 'open') { sent.push(m); return; }
      actor = ws;
      ws.send(JSON.stringify({ t: 'hello', ...(attested ? { acpIncarnationActions: true } : {}), status: 'attached', info, head: 0, from: 1, reset: false }));
      post({ t: 'replayed', head: 0, truncated: false });
    }));
    await p.goto(ORIGIN + '/'); await p.bringToFront();
    await p.waitForFunction(() => window.__canvas?.BOOTED && window.__canvas.FR.online);
    await mount(sid);
    await ready(); await draft.fill('text to retain'); await paint();
    check('An explicitly attested attachment enables queueing', await queue.isEnabled());
    await card.getByRole('button', { name: 'Read', exact: true }).click(); await stopped(); await key();
    check('Reader revive on the attested attachment sends exactly its reviewed epoch', revive().length === 1 && revive()[0].epoch === epoch, revive());
    // Detach, then re-open the SAME sid, host and epoch through a different relay handshake.
    await p.evaluate(async sid => { await window.L.call('wb-card-remove', [sid]); }, sid);
    attested = false; info = { ...info, alive: true, state: 'idle' };
    await p.evaluate(async () => { await window.L.call('wb-selection-undo-remove'); }); await ready(); await paint();
    check('Without this attachment’s attestation a previous composer is not recovered', await draft.inputValue() === '');
    post({ t: 'info', info: { ...info, session: { authMethods: [{ id: 'fixture', name: 'Fixture account' }] } } });
    post({ t: 'ev', ev: { e: 'setup_error', code: 'auth_required', message: 'Fixture login', seq: 1, ts: epoch } });
    await card.getByRole('button', { name: 'Log in: Fixture account' }).click();
    const auth = await until(() => sent.find(m => m.t === 'authenticate'), 1500);
    check('Explicit native login on the older attachment uses its legacy wire operation', auth?.methodId === 'fixture' && auth.epoch === undefined, auth);
    await draft.fill('ordinary explicit message'); await paint();
    check('An older attachment explains why drafts, queues and reader revive are unavailable',
      /draft/i.test(await card.innerText()) && /hub/i.test(await card.innerText()) && await queue.isDisabled());
    await draft.press('Enter');
    check('Ordinary explicit Send on an older attachment remains a keyed prompt',
      !!await until(() => sent.find(m => m.t === 'prompt' && m.submissionId && m.blocks[0]?.text === 'ordinary explicit message'), 1500));
    await card.getByRole('button', { name: 'Read', exact: true }).click();
    info = { ...info, state: 'running', acp: { ...info.acp!, activity: 'turn' }, session: {
      modes: { currentModeId: 'one', availableModes: [{ id: 'one', name: 'First' }, { id: 'two', name: 'Second' }] },
      configOptions: [{ id: 'fixture', name: 'Fixture option', type: 'boolean', currentValue: false }],
    } };
    post({ t: 'info', info });
    const stop = card.getByRole('button', { name: 'Stop', exact: true }); await stop.waitFor();
    await key('k');
    check('An unattested reader cannot issue guarded Stop', !sent.some(m => m.t === 'cancel'));
    await stop.click();
    const cancel = await until(() => sent.filter(m => m.t === 'cancel').at(-1), 1500);
    check('The explicit Stop button retains the legacy operation', !!cancel && cancel.epoch === undefined, cancel);
    for (const tail of ['m', 'o']) {
      await key(tail); const dialog = p.getByRole('dialog');
      check(`An unattested reader cannot offer guarded ${tail === 'm' ? 'mode' : 'configuration'} changes`, !await dialog.isVisible());
      if (await dialog.isVisible()) await dialog.getByRole('button', { name: 'Cancel' }).click();
    }
    await card.locator('.ag-mode').selectOption('two');
    await p.getByRole('dialog', { name: 'Change agent mode' }).getByRole('button', { name: 'Apply' }).click();
    const mode = await until(() => sent.find(m => m.t === 'set_mode'), 1500);
    check('Explicit mode selection on an older attachment remains usable', mode?.modeId === 'two' && mode.epoch === undefined, mode);
    await stopped();
    const before = revive().length; await key();
    check('No revive from the reader without the actor socket capability', revive().length === before, revive());
    await card.getByTitle(/^Revive: restart the agent/).click();
    check('Explicit legacy card revive is still available on the older attachment',
      !!await until(() => revive().length > before, 1500) && revive().at(-1)?.epoch === undefined, revive());
    // Start new session is the pre-existing guarded kill-forget, not reader revive.
    // This is an owned, already stopped card on the recording fixture socket.
    const owned = sid + '_owned';
    info = { ...info, sid: owned, acp: { ...info.acp!, revivable: false } };
    await mount(owned);
    await p.locator(`.node[data-id="${owned}"]`).getByRole('button', { name: 'Start new session' }).click();
    const dialog = p.getByRole('dialog', { name: 'Start a new session?' });
    await dialog.getByRole('button', { name: 'Start new session' }).click();
    const restart = await until(() => sent.find(m => m.t === 'kill'), 1500);
    check('Confirmed replacement on an older hub retains its pre-existing epoch precondition', restart?.forget && restart.epoch === epoch, restart);
  } finally { await p.close(); }
});
