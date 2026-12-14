import { routeSocket } from '../native-socket.mts';
import fs from 'node:fs';
import { H, ORIGIN, newDaemonPage, puts, sessions, settled } from '../daemon.mts';
import { check, section, TMP, until } from '../shared.mts';

await section('Editor layout parks borrowed ACP drafts, acknowledgements and selection', async () => {
  const p = await newDaemonPage({ isolated: true });
  p.setDefaultTimeout(5000);
  const sid = 'layout_acp_6449', text = 'Panel draft from Edwin', rejected = 'Keep the rejected draft';
  const root = p.locator('#v-editor-layout'), panel = root.getByRole('region', { name: 'Session panel' });
  const toggle = root.getByRole('button', { name: 'Sessions', exact: true });
  const tab = panel.getByRole('tab', { name: sid });
  const active = panel.locator('.layout-session:not([hidden])');
  const draft = active.locator('.ag-in textarea');
  const ready = () => active.locator('.ag-row button[type=submit]:enabled').waitFor();
  const height = panel.getByRole('slider', { name: 'Panel height' });
  const panelHeight = async () => (await panel.boundingBox())?.height ?? 0;
  const agentsDraft = p.locator('#mesh-detail .ag-in textarea');
  const find = async () => (await sessions()).find(s => s.sid === sid);
  const open = (view: 'agents' | 'editor-layout') => p.evaluate(({ view, sid }) =>
    window.__canvas.openView(view, { kind: 'session', sid }), { view, sid });
  const api = async (path: string, method: string, body?: unknown) => {
    const r = await fetch(H.api + '/v1' + path, { method,
      headers: { Authorization: 'Bearer ' + fs.readFileSync(H.apiTokenFiles.near, 'utf8').trim(), 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${await r.text()}`);
  };
  const start = () => api('/sessions', 'POST', { sid, agent: 'stub', cwd: TMP });
  const forget = () => api(`/sessions/${sid}?forget=true`, 'DELETE');

  // Gate only transport timing; prompts, echoes and rejections still come from the real hub.
  const sent: AcpClientMsg[] = [], recv: AcpServerMsg[] = [], incoming: (() => void)[] = [], outgoing: (() => void)[] = [];
  let holdReply = false, holdPrompt = false;
  const release = (q: (() => void)[]) => { for (const send of q.splice(0)) send(); };
  const opens = () => sent.filter((m): m is Extract<AcpClientMsg, { t: 'open' }> => m.t === 'open');
  const prompts = () => sent.filter(m => m.t === 'prompt');
  const seen = () => sent.filter(m => m.t === 'seen');
  await routeSocket(p, /\/acp$/, ws => {
    const server = ws.connectToServer();
    let ours = false;
    ws.onMessage(frame => {
      const m = JSON.parse(String(frame)) as AcpClientMsg;
      if (m.t === 'open') ours = m.id === sid;
      if (ours) sent.push(m);
      if (ours && m.t === 'prompt' && holdPrompt) outgoing.push(() => server.send(frame));
      else server.send(frame);
    });
    server.onMessage(frame => {
      if (ours) recv.push(JSON.parse(String(frame)) as AcpServerMsg);
      if (ours && holdReply) incoming.push(() => ws.send(frame));
      else ws.send(frame);
    });
  });
  try {
    await start();
    await p.goto(ORIGIN + '/'); await p.bringToFront();
    await p.waitForFunction(sid => window.__canvas?.BOOTED && window.__perf?.frame?.online && window.__canvas.SESS[sid]?.alive, sid);
    // Edwin may still be binding the seed board's pages after the transport comes online.
    await p.waitForFunction(() => Object.values<BoardNode>(window.__canvas.S.nodes).every(n => n.kind !== 'buffer' || n.buf));
    if (!await settled(p)) throw new Error('Board setup did not settle');
    const before = Date.now(), epoch = (await find())!.createdAt;
    await open('agents'); await agentsDraft.fill('Separate Agents draft');
    if (!await until(() => opens().length === 1)) throw new Error('Missing Agents attachment on the fixture wire');
    await open('editor-layout'); await ready();
    if (!await until(() => opens().length === 2)) throw new Error('Missing panel attachment on the fixture wire');
    const attached = opens().length;
    const composer = (await draft.elementHandle())!;
    check('Editor layout borrows the hub incarnation without importing the Agents draft',
      await draft.inputValue() === '' && opens().at(-1)?.epoch === epoch && opens().at(-1)?.agent === undefined);

    await draft.fill('Panel draft');
    await active.getByRole('button', { name: 'Edwin', exact: true }).click();
    const editor = active.locator('.ag-editor-host.edwin-frame');
    await editor.waitFor(); await p.keyboard.type(' from Edwin');
    const sendDraft = active.locator('.ag-editor').getByRole('button', { name: 'Send', exact: true });
    const staleSend = (await sendDraft.elementHandle())!;
    await toggle.click(); await panel.waitFor({ state: 'hidden' });
    // A queued editor action can outlive the focus change; inert blocks user input, not callbacks.
    await staleSend.evaluate(button => (button as HTMLButtonElement).click());
    await toggle.click(); await editor.waitFor();
    const editorText = await editor.evaluate(el => window.Ed.E.frames.find(f => f.root === el)?.buffer.text);
    check('Parking the active Edwin editor blocks a stale send and keeps the draft without retaking focus',
      prompts().length === 0 && editorText === text && await toggle.evaluate(button => button === document.activeElement));

    holdReply = true;
    await editor.locator('.ed-input').focus();
    await p.keyboard.press('Control+c'); await p.keyboard.press('Control+c');
    await active.getByRole('button', { name: 'Sending…', exact: true }).waitFor();
    await toggle.click(); await panel.waitFor({ state: 'hidden' });
    await toggle.click(); await active.getByRole('button', { name: 'Sending…', exact: true }).waitFor();
    const submitted = await draft.inputValue();
    check('Reopening before acknowledgement keeps the submitted text and does not reconnect or resend',
      submitted === text && await until(() => prompts().length > 0) && opens().length === attached && prompts().length === 1,
      { submitted, opens: opens().length, attached, prompts: prompts().length });
    await toggle.click(); await panel.waitFor({ state: 'hidden' });
    if (!await until(() => recv.some(m => m.t === 'info' && m.info.createdAt === epoch && m.info.state === 'done'), 5000)) {
      throw new Error('Hub did not finish the submitted prompt');
    }
    holdReply = false; release(incoming);
    await p.waitForFunction(ta => (ta as HTMLTextAreaElement).value === '', composer);
    const unseen = await find();
    check('The journal echo acknowledges the parked prompt without marking the result read',
      seen().length === 0 && unseen?.state === 'done' && unseen.acp!.seenSeq < unseen.acp!.headSeq);
    await toggle.click(); await ready();
    const painted = await until(async () => active.evaluate((el, text) => {
      const transcript = window.Ed.E.frames.find(f => f.root.closest('.layout-session') === el)?.buffer.text;
      return transcript?.includes('echo: ' + text) ? transcript : '';
    }, text), 5000);
    const head = unseen!.acp!.headSeq;
    check('Revealing the panel from the toolbar does not by itself mark the result read', seen().length === 0);
    await height.press('End');
    const transcript = active.getByRole('region', { name: 'Agent transcript' });
    await transcript.getByRole('textbox', { name: 'Agent transcript keyboard input' }).focus();
    await p.keyboard.press('Control+c'); await p.keyboard.press('f');
    await p.keyboard.press('z'); await p.keyboard.press('z');
    await transcript.locator('.ln').filter({ hasText: 'echo: ' + text }).waitFor();
    const marked = await until(async () => (await find())?.acp?.seenSeq === head, 5000);
    check('Reading the revealed result marks it seen; its prompt and response each appear once',
      marked && seen().length === 1 && prompts().length === 1 &&
      painted?.split('Prompt: ' + text).length === 2 && painted?.split('echo: ' + text).length === 2, painted);
    await height.press('Home'); await height.press('PageUp'); await height.press('PageUp');

    holdReply = true;
    await open('agents');
    const beforeHello = await agentsDraft.inputValue();
    holdReply = false; release(incoming);
    check('Agents keeps its own draft and restores it only after the new attachment attests',
      beforeHello === '' && !!await until(async () => await agentsDraft.inputValue() === 'Separate Agents draft', 5000));
    await open('editor-layout'); await ready();
    check('Switching views leaves the panel’s acknowledged composer empty', await draft.inputValue() === '');

    holdPrompt = true;
    await draft.fill(rejected); await draft.press('Enter');
    if (!await until(() => outgoing.length === 1, 5000)) throw new Error('Panel did not send its second prompt');
    await toggle.click(); await panel.waitFor({ state: 'hidden' });
    await api(`/sessions/${sid}/prompt`, 'POST', { text: 'slow' });
    holdPrompt = false; release(outgoing);
    const rid = prompts().at(-1)?.rid;
    if (!await until(() => recv.some(m => m.t === 'error' && m.rid === rid && m.code === 'busy'), 5000)) throw new Error('Hub did not reject the concurrent prompt');
    await toggle.click();
    await active.getByRole('button', { name: 'Send', exact: true }).waitFor();
    check('A rejection while parked restores the unsent draft and does not resubmit it', await draft.inputValue() === rejected && prompts().length === 2);

    await toggle.click(); await panel.waitFor({ state: 'hidden' });
    await forget(); await start();
    await p.waitForFunction(({ sid, epoch }) => window.__canvas.SESS[sid]?.createdAt > epoch, { sid, epoch });
    const replacement = (await find())!.createdAt;
    const opensBeforeReopen = opens().length;
    await toggle.click(); await active.getByText('Session was replaced', { exact: true }).waitFor();
    check('Reopening the old tab after same-sid replacement does not attach it to the new agent', opens().length === opensBeforeReopen);
    await panel.getByRole('button', { name: 'Add session…', exact: true }).click();
    await p.locator('#pal-list .pi').filter({ hasText: sid }).click();
    await ready();
    const picked = await until(() => opens().find(m => m.epoch === replacement), 5000);
    const pickedTabs = await tab.count(), pickedDraft = await draft.inputValue();
    check('The picker can open the replacement separately, with no inherited draft',
      pickedTabs === 2 && pickedDraft === '' && picked && picked.agent === undefined,
      { pickedTabs, pickedDraft, replacement, opens: opens() });

    const initialHeight = await panelHeight();
    await height.press('PageUp');
    const resized = await until(async () => { const h = await panelHeight(); return h > initialHeight ? h : 0; }, 5000);
    if (!resized) throw new Error('Panel height did not increase');
    const value = await height.inputValue();
    await p.evaluate(() => window.__canvas.openView('canvas'));
    const opensBeforeReload = opens().length;
    await p.reload();
    await p.waitForFunction(sid => window.__canvas?.BOOTED && window.__canvas.SESS[sid]?.alive, sid);
    await p.evaluate(() => window.__canvas.openView('editor-layout'));
    await ready();
    const reopening = await until(() => opens()[opensBeforeReload], 5000);
    const restored = {
      value: await height.inputValue(), height: await panelHeight(),
      selection: await tab.evaluateAll(els => els.map(el => el.getAttribute('aria-selected'))),
      boardSaved: puts(before).some(e => e.r.frame().page() === p),
    };
    check('The same device restores panel geometry and the selected replacement, without a board save',
      restored.value === value && Math.abs(restored.height - resized) <= 1 &&
      restored.selection.length === 2 && restored.selection[1] === 'true' && reopening?.epoch === replacement && !restored.boardSaved,
      { value, resized, restored, replacement, reopening });
    await forget();
    await active.getByText('Session unavailable', { exact: true }).waitFor();
  } finally { await p.close(); await forget().catch(() => {}); }
});
