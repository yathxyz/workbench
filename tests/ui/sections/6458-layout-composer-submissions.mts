import { routeSocket } from '../native-socket.mts';
import fs from 'node:fs';
import { H, newDaemonPage, ORIGIN, sessions } from '../daemon.mts';
import { check, section, TMP, until } from '../shared.mts';

await section('The borrowed composer retains epoch-bound drafts and unresolved submissions', async () => {
  const p = await newDaemonPage({ isolated: true }); p.setDefaultTimeout(5000);
  const sid = 'layout_acp_6458', unsent = 'An unsent panel draft', text = 'An acknowledged turn outside the replay window';
  const panel = p.locator('#v-editor-layout').getByRole('region', { name: 'Session panel' });
  const active = panel.locator('.layout-session:not([hidden])');
  const draft = active.locator('.ag-in > textarea'), close = panel.getByRole('button', { name: 'Close session tab', exact: true });
  const send = active.getByRole('button', { name: 'Send', exact: true });
  const discard = active.getByRole('button', { name: 'Discard draft', exact: true });
  const retry = active.getByRole('button', { name: /send again.*earlier prompt may already have been delivered/i });
  const notice = active.getByText('Previous submission is unconfirmed.', { exact: true });
  const ready = () => active.locator('.ag-row button[type=submit]:enabled').waitFor();
  const find = async () => (await sessions()).find(s => s.sid === sid);
  const listed = (epoch: number) => p.waitForFunction(({ sid, epoch }) => window.__canvas.SESS[sid]?.createdAt === epoch, { sid, epoch });
  const open = (epoch: number) => p.evaluate(({ sid, epoch }) => window.__canvas.openView('editor-layout', { kind: 'session', sid, epoch }), { sid, epoch });
  const api = async (path: string, method: string, body?: unknown) => {
    const r = await fetch(H.api + '/v1' + path, { method,
      headers: { Authorization: 'Bearer ' + fs.readFileSync(H.apiTokenFiles.near, 'utf8').trim(), 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${await r.text()}`);
    return r.json();
  };
  const start = () => api('/sessions', 'POST', { sid, agent: 'stub', cwd: TMP });
  const forget = () => api(`/sessions/${sid}?forget=true`, 'DELETE');

  // Model a temporary omission by filtering a genuine snapshot, then restore
  // the exact report. The /acp stream and the session itself remain real.
  let snapshot: Extract<HubMsg, { t: 'sessions' }> | undefined, publish: ((msg: HubMsg) => void) | undefined, omitted = false;
  await routeSocket(p, /\/rpc$/, ws => {
    const real = ws.connectToServer();
    publish = msg => ws.send(JSON.stringify(msg));
    real.onMessage(frame => {
      const m = JSON.parse(String(frame)) as HubMsg;
      if (m.t === 'sessions') snapshot = m;
      if (!(omitted && m.t === 'session' && m.session.sid === sid)) ws.send(frame);
    });
  });
  type Prompt = Extract<AcpClientMsg, { t: 'prompt' }>;
  const prompts: Prompt[] = [], echoes: Extract<JournalEvent, { e: 'prompt' }>[] = [];
  let holdEcho = false, dropPrompt = false, replayAfter = 0;
  const replays: Extract<AcpServerMsg, { t: 'replayed' }>[] = [];
  await routeSocket(p, /\/acp$/, ws => {
    const real = ws.connectToServer();
    let ours = false;
    real.onMessage(frame => {
      const m = JSON.parse(String(frame)) as AcpServerMsg;
      if (ours && m.t === 'replayed') replays.push(m);
      if (ours && m.t === 'ev' && m.ev.e === 'prompt') {
        echoes.push(m.ev);
        if (holdEcho) return;
      }
      ws.send(frame);
    });
    ws.onMessage(frame => {
      const m = JSON.parse(String(frame)) as AcpClientMsg;
      if (m.t === 'open' && m.id === sid) {
        ours = true;
        // Request a genuine hub replay from just beyond the lost echo to
        // model a truncated window without flooding the test journal.
        if (replayAfter) { real.send(JSON.stringify({ ...m, since: replayAfter })); return; }
      }
      if (ours && m.t === 'prompt') {
        prompts.push(m);
        if (dropPrompt) return;
      }
      real.send(frame);
    });
  });
  const attach = async (action: () => unknown) => {
    const before = replays.length;
    await action();
    if (!await until(() => replays.length > before, 5000)) throw new Error('Viewer did not reopen and replay');
  };
  try {
    await start();
    await p.goto(ORIGIN + '/'); await p.bringToFront();
    await p.waitForFunction(() => window.__canvas?.BOOTED);
    const epoch = (await find())!.createdAt;
    await listed(epoch); await attach(() => open(epoch)); await ready();
    const original = snapshot, republish = publish;
    if (!original?.sessions.some(s => s.sid === sid) || !republish) throw new Error('RPC snapshot did not include the original session');
    await draft.fill(unsent);
    omitted = true;
    republish({ ...original, sessions: original.sessions.filter(s => s.sid !== sid) });
    await active.getByText('Session unavailable', { exact: true }).waitFor();
    check('Omitting the selected session detaches the viewer without ending the hub session', (await find())?.createdAt === epoch && !await draft.count());
    omitted = false;
    await attach(() => republish(original)); await ready();
    const restored = await draft.inputValue();
    check('The same incarnation restores its unsent draft after a missing summary', restored === unsent, { restored, epoch });

    holdEcho = true;
    await draft.fill(text); await send.click();
    await active.getByRole('button', { name: 'Sending…', exact: true }).waitFor();
    const accepted = await until(() => echoes[0], 5000);
    if (!accepted?.submissionId) throw new Error('Hub did not journal the held submission');
    await close.click(); await draft.waitFor({ state: 'detached' });
    const done = await until(async () => { const s = await find(); return s?.acp?.activity === 'none' && s.acp.headSeq > accepted.seq; }, 5000);
    if (!done) throw new Error('The held submission did not finish on the hub: ' + JSON.stringify(await find()));
    holdEcho = false; replayAfter = accepted.seq;
    await attach(() => open(epoch));
    await active.locator('.ag-in > textarea:enabled').waitFor();
    // Wait for either outcome of processing replay; connecting must not be mistaken for disabled Send.
    await active.locator('button[type=submit]:enabled').or(notice).waitFor();
    check('An unresolved submission remains visible and explicitly unconfirmed after replay without its echo',
      await draft.inputValue() === text && await notice.isVisible() && echoes.length === 1 && prompts.length === 1,
      { value: await draft.inputValue(), notice: await notice.isVisible(), echoes: echoes.map(e => e.seq), sends: prompts.map(m => m.submissionId) });
    const ordinaryDisabled = await send.isDisabled();
    await draft.press('Enter');
    if (!ordinaryDisabled) await until(() => prompts.length > 1, 2000);
    check('Ordinary Send and Enter cannot duplicate an unresolved submission', ordinaryDisabled && prompts.length === 1,
      { ordinaryDisabled, sends: prompts.map(m => m.submissionId) });
    if (await retry.isVisible()) await retry.click();
    const retried = await until(() => prompts[1], 2000);
    const sameRequest = retried && retried.submissionId === accepted.submissionId && retried.epoch === epoch &&
      JSON.stringify(retried.blocks) === JSON.stringify(prompts[0].blocks);
    check('Explicit retry sends the original ID, epoch, and content so the hub can deduplicate it', sameRequest,
      { original: prompts[0], retried });

    // Reopen with the full journal; the original echo now resolves the draft,
    // and a second journal prompt would reveal that Retry dispatched twice.
    await close.click(); await draft.waitFor({ state: 'detached' });
    const echoBefore = echoes.length;
    replayAfter = 0;
    await attach(() => open(epoch)); await ready();
    const journal = echoes.slice(echoBefore);
    check('Full replay resolves the uncertainty and the accepted turn appears just once', await draft.inputValue() === '' &&
      !await notice.isVisible() && journal.length === 1 && journal[0].submissionId === accepted.submissionId,
      journal.map(e => e.submissionId));

    dropPrompt = true;
    const beforeDrop = prompts.length;
    await draft.fill('A request that never reached the hub'); await send.click();
    if (!await until(() => prompts.length > beforeDrop, 5000)) throw new Error('Could not hold the next submission');
    await close.click(); await draft.waitFor({ state: 'detached' });
    dropPrompt = false;
    await attach(() => open(epoch));
    await discard.click(); await ready();
    check('Discard draft abandons the uncertain text without resubmitting it', await draft.inputValue() === '' &&
      !await notice.isVisible() && prompts.length === beforeDrop + 1);

    await draft.fill(unsent);
    await forget(); await start();
    const replacement = (await find())!.createdAt;
    await listed(replacement);
    await active.getByText('Session was replaced', { exact: true }).waitFor();
    await attach(() => open(replacement)); await ready();
    check('An explicitly opened replacement uses a blank composer, not the old epoch’s draft or submission',
      replacement !== epoch && await draft.inputValue() === '' && !await notice.isVisible(),
      { epoch, replacement, value: await draft.inputValue() });
  } finally { await p.close(); await forget().catch(() => {}); }
});
