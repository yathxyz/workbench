import { routeSocket } from '../native-socket.mts';
import type { Locator, WebSocketRoute } from 'playwright-core';
import { newDaemonPage, ORIGIN } from '../daemon.mts';
import { check, section, TMP, until } from '../shared.mts';

type EventBody<E = JournalEvent> = E extends JournalEvent ? Omit<E, 'seq' | 'ts'> : never;
type Submission = Extract<AcpClientMsg, { t: 'prompt' }>;

await section('Workbench local prompt drafts and explicit ACP queue', async () => {
  const p = await newDaemonPage({ isolated: true }); p.setDefaultTimeout(5000);
  const sid = 'agent_prompt_8210', host = 'local', epoch = 8210;
  const blocks: JsonObject[] = [
    { type: 'text', text: 'Original\r\ntext', annotations: { audience: ['assistant'] } },
    { type: 'resource', resource: { uri: 'edwin-buffer:current?start=1&end=8', mimeType: 'text/plain', text: '<draft>literal' } },
    { type: 'text', text: 'Second block' },
    { type: 'resource_link', name: 'file.txt', uri: 'file:///agent/file.txt' },
  ];
  const journal: JournalEvent[] = [{ seq: 1, ts: epoch + 1, e: 'prompt', prompt: blocks }];
  let info: AcpInfo = { sid, kind: 'acp', host, createdAt: epoch, updatedAt: epoch, alive: true, cwd: TMP, viewers: 0, fault: null,
    state: 'running', acp: { agent: 'stub', agentSessionId: 'prompt-test', activity: 'turn', revivable: true, pending: [], last: null,
      headSeq: 1, seenSeq: 0, title: null, modeId: null } };
  const sent: Submission[] = [], sockets: { ws: WebSocketRoute; epoch: number }[] = [];
  let publish = () => {};
  const post = (m: AcpServerMsg) => {
    for (const socket of sockets) if (socket.epoch === info.createdAt) socket.ws.send(JSON.stringify(m));
  };
  const sessionState = (state: 'idle' | 'running' | 'exited') => {
    info = { ...info, state, alive: state !== 'exited', updatedAt: info.createdAt + journal.length,
      acp: { ...info.acp!, headSeq: journal.length, activity: state === 'running' ? 'turn' : 'none' } };
    post({ t: 'info', info }); publish();
  };
  const event = (body: EventBody) => {
    const ev: JournalEvent = { ...body, seq: journal.length + 1, ts: info.createdAt + journal.length + 1 };
    journal.push(ev); post({ t: 'ev', ev });
  };
  const finish = () => { event({ e: 'turn_end', stopReason: 'end_turn' }); sessionState('idle'); };
  const echo = (s: Submission) => { event({ e: 'prompt', prompt: [...s.blocks], submissionId: s.submissionId }); sessionState('running'); };
  const panel = p.getByRole('region', { name: 'Session panel' });
  const tab = panel.locator('.layout-session:not([hidden])');
  const button = (label: string, owner: Locator = tab) => owner.getByRole('button', { name: label, exact: true });
  const draft = (owner: Locator = tab) => owner.locator('.ag-in > textarea');
  const tray = (owner: Locator = tab) => owner.getByRole('region', { name: 'Local agent prompts' });
  const row = (text: string, owner: Locator = tab) => tray(owner).locator('.ag-prompt-entry').filter({ hasText: text });
  const open = (ep = epoch) => p.evaluate(({ sid, host, ep }) => window.__canvas.openView('editor-layout', { kind: 'session', sid, source: host, epoch: ep }), { sid, host, ep });
  const command = (name: string, owner: Locator = tab) => owner.locator('[data-acp-presentation]').evaluate(async (el, name) => {
    await window.L.call(name, [(el as HTMLElement).dataset.acpPresentation!]);
  }, name);
  const promptKey = async (key: string) => {
    await draft().focus(); await p.keyboard.press('Control+c'); await p.keyboard.press('q'); await p.keyboard.press(key);
  };
  const preview = async (owner: Locator = tab) => {
    const view = owner.getByRole('region', { name: 'Prompt preview' });
    await view.waitFor();
    const data = JSON.parse((await view.locator('pre').textContent())!);
    await button('Close preview', view).click(); return data;
  };
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  const painted = () => p.evaluate(() => new Promise<void>(r => requestAnimationFrame(() => requestAnimationFrame(() => r()))));
  const count = async (n: number) => {
    if (!await until(() => sent.length >= n, 5000)) throw new Error(`Missing prompt ${n}: ${JSON.stringify(sent)}`);
    return sent[n - 1];
  };

  try {
    await p.route('**/api/board', r => r.request().method() === 'GET'
      ? r.fulfill({ json: { v: 5, nodes: {}, edges: [], strokes: [], shapes: [], views: {}, cam: { x: 0, y: 0, z: 1 } }, headers: { etag: '"agent-prompts-8210"', 'x-workbench-board-scope': 'agent-prompts-8210' } })
      : r.fulfill({ status: 204 }));
    await routeSocket(p, /\/rpc$/, ws => {
      const server = ws.connectToServer();
      publish = () => ws.send(JSON.stringify({ t: 'sessions', sessions: [info] }));
      server.onMessage(raw => JSON.parse(String(raw)).t === 'sessions' ? publish() : ws.send(raw));
    });
    await routeSocket(p, /\/acp$/, ws => {
      ws.onClose(() => { const i = sockets.findIndex(s => s.ws === ws); if (i !== -1) sockets.splice(i, 1); });
      ws.onMessage(raw => {
        const m = JSON.parse(String(raw)) as AcpClientMsg;
        if (m.t === 'prompt') { sent.push(m); return; }
        if (m.t !== 'open' || m.id !== sid || m.epoch !== undefined && m.epoch !== info.createdAt) return;
        sockets.push({ ws, epoch: info.createdAt });
        ws.send(JSON.stringify({ t: 'hello', status: 'attached', acpIncarnationActions: true, info, head: journal.length, from: m.since + 1, reset: false }));
        for (const ev of journal.slice(m.since)) ws.send(JSON.stringify({ t: 'ev', ev }));
        ws.send(JSON.stringify({ t: 'replayed', head: journal.length, truncated: false }));
      });
    });
    await p.goto(ORIGIN + '/'); await p.bringToFront();
    await p.waitForFunction(sid => window.__canvas?.BOOTED && window.__canvas.FR.online && window.__canvas.SESS[sid], sid);
    await open();
    const reader = tab.getByRole('region', { name: 'Agent transcript' });
    await reader.waitFor();
    await until(() => reader.evaluate(root => window.Ed.E.frames.find(f => f.root === root)?.buffer.text.includes('Second block')), 5000);
    await promptKey('a');
    const editor = tab.locator('.ag-editor-host.edwin-frame');
    await editor.locator('.ed-input').focus(); await p.keyboard.type('edited but unsent'); await button('Back').click();
    await editor.waitFor({ state: 'detached' });
    const unsent = await draft().inputValue();
    check('Compose/Edit/Back restores text without sending, even during a turn', unsent === 'edited but unsent' && !sent.length, { unsent, sent });
    await promptKey('k'); await promptKey('l');
    await button('Open draft', row('edited but unsent')).click();
    check('Explicit open returns the retained draft to the composer without sending', await draft().inputValue() === 'edited but unsent' && !sent.length);

    await reader.evaluate(root => {
      const frame = window.Ed.E.frames.find(f => f.root === root)!;
      const point = frame.buffer.text.indexOf('Prompt: Original');
      if (point < 0) throw new Error('Missing recalled prompt in the mounted reader');
      frame.focus();
      window.Ed.withFrame(frame, () => { window.L.call('evil-normal-state'); frame.setPoint(point + 'Prompt: '.length); });
    });
    await p.keyboard.press('R');
    if (!await until(async () => (await draft().inputValue()).includes('Second block'), 5000)) {
      const state = await reader.evaluate(root => {
        const { Ed, L } = window, frame = Ed.E.frames.find(f => f.root === root)!;
        return { focused: root.contains(document.activeElement), selected: Ed.E.frame === frame, point: frame.point(),
          binding: L.cmdName(Ed.lookupWith(Ed.activeMaps(frame.buffer), 'R')), command: L.cmdName(Ed.E.thisCommand),
          echo: root.querySelector('.echo')?.textContent };
      });
      throw new Error('Journal recall did not put the selected turn into the composer: ' + JSON.stringify(state));
    }
    await promptKey('v');
    const recalled = await preview();
    check('Recall and preview preserve exact ordered journal blocks and destination',
      recalled.target.sid === sid && recalled.target.source === host && recalled.target.epoch === epoch && same(recalled.blocks, blocks) && !sent.length, recalled);
    await draft().fill('edit first queue');
    await promptKey('q');
    await promptKey('a');
    await editor.locator('.ed-input').focus(); await p.keyboard.type('second queue');
    await tab.locator('.ag-edit-queue').click();
    await editor.waitFor({ state: 'detached' });
    await button('Drafts and queue').click();
    const first = row('edit first queue');
    await button('Preview draft', first).click();
    const editedBlocks = [{ type: 'text', text: 'edit first queue' }, blocks[1], blocks[3]];
    check('An edit replaces only the text blocks, and an explicit queue waits while busy', same((await preview()).blocks, editedBlocks) && !sent.length);
    await promptKey('p'); await button('Resume queue').waitFor();
    finish(); await painted();
    check('A paused queue does not dispatch when the turn finishes', !sent.length && await row('second queue').isVisible());
    await promptKey('s');
    const firstSend = await count(1);
    check('Resume dispatches only the first exact snapshot with a keyed original epoch', firstSend.epoch === epoch && !!firstSend.submissionId && same(firstSend.blocks, editedBlocks) && sent.length === 1, firstSend);
    echo({ ...firstSend, submissionId: 'unrelated-overlap' }); await painted();
    check('An unrelated prompt echo cannot consume an in-flight draft', await first.getByText('Awaiting confirmation').isVisible() && sent.length === 1);
    echo(firstSend); await first.waitFor({ state: 'hidden' });
    check('The matching echo consumes only its queued entry and does not send the next one early', sent.length === 1 && await row('second queue').isVisible());
    finish(); const secondSend = await count(2);
    check('A finished turn advances the explicit FIFO once', secondSend.blocks[0].text === 'second queue' && secondSend.submissionId !== firstSend.submissionId && secondSend.epoch === epoch, secondSend);

    await button('Close drafts').click();
    await draft().fill('not sent after detach'); await button('Queue prompt').click();
    await button('Close session tab', panel).click(); await open();
    await button('Drafts and queue').click(); await painted();
    check('Detach retains unconfirmed and unsent entries without replaying either', sent.length === 2 &&
      await row('second queue').getByText('Possibly sent · will not resend').isVisible() && await row('not sent after detach').isVisible());
    echo(secondSend); finish(); await row('second queue').waitFor({ state: 'hidden' }); await painted();
    check('A late matching echo clears unconfirmed state after reattachment without arming the restored queue', sent.length === 2 && await row('not sent after detach').isVisible());
    await button('Open draft', row('not sent after detach')).click();
    await command('wb-agent-prompt-compose'); await editor.locator('.ed-input').focus();
    await p.keyboard.type(' until explicit send'); await p.keyboard.press('Control+c'); await p.keyboard.press('Control+c');
    const direct = await count(3);
    check('Edited Send uses the bound epoch and submits only the newly edited draft', direct.blocks[0].text === 'not sent after detach until explicit send' && direct.epoch === epoch, direct);
    echo(direct); finish(); await draft().fill('old incarnation text');
    await button('Queue prompt').click(); const lost = await count(4);
    sessionState('exited'); await tab.getByText('Session unavailable').waitFor();
    journal.length = 0;
    info = { ...info, createdAt: epoch + 1 }; sessionState('idle');
    await p.waitForFunction(({ sid, epoch }) => window.__canvas.SESS[sid]?.createdAt === epoch + 1, { sid, epoch });
    await open(epoch + 1); await button('Send').waitFor();
    const retained = button('Drafts and queue');
    if (await retained.isVisible()) await retained.click();
    check('A replacement panel has no draft, queue row, or preview from the retired incarnation',
      !await retained.isVisible() && !await tab.getByText('old incarnation text').count() &&
      !await button('Preview draft').count() && !await draft().inputValue() && lost.epoch === epoch && sent.length === 4);

    await p.evaluate(({ sid, cwd }) => {
      const C = window.__canvas; C.openView('canvas');
      const n = C.addNode({ id: sid, kind: 'acp', agent: 'stub', name: 'Prompt fixture', cwd, x: 100, y: 100, w: 680, h: 490, _spawn: false });
      C.jumpNode(n, 1);
    }, { sid, cwd: TMP });
    const card = p.locator(`.node[data-id="${sid}"]`);
    await draft(card).waitFor(); sessionState('running');
    await draft(card).fill('card has only a queue'); await button('Queue prompt', card).click();
    await button('Drafts and queue', card).waitFor();
    await p.evaluate(async sid => { await window.L.call('wb-card-remove', [sid]); await window.L.call('wb-selection-undo-remove'); }, sid);
    await button('Drafts and queue', card).click(); await row('card has only a queue', card).waitFor();
    finish(); await painted();
    check('Canvas removal and undo restore a queue-only draft without ownership or dispatch', sent.length === 4 && await row('card has only a queue', card).isVisible() && !await draft(card).inputValue());

    await button('Resume queue', card).click(); const rejected = await count(5);
    const reject = (s: Submission, code: string, error: string) => sockets.at(-1)!.ws.send(JSON.stringify({ t: 'error', rid: s.rid, code, error }));
    reject(rejected, 'busy', 'Agent resumed a prior turn');
    await row('card has only a queue', card).getByText('Agent resumed a prior turn').waitFor();
    check('A definitive busy refusal retains the content and requires explicit resume', sent.length === 5 && await button('Resume queue', card).isVisible());
    await button('Resume queue', card).click(); const retry = await count(6);
    check('Confirmed refusal is retried using the same snapshot and key', retry.submissionId === rejected.submissionId && same(retry.blocks, rejected.blocks));
    reject(retry, 'receipt_unavailable', 'Receipt unavailable');
    await row('card has only a queue', card).getByText('Possibly sent · will not resend').waitFor();
    check('An unavailable receipt keeps the exact draft but offers neither edit-to-resend nor automatic retry',
      sent.length === 6 && !await button('Open draft', row('card has only a queue', card)).count() && !await button('Resume queue', card).isVisible());

    await button('Close drafts', card).click();
    const warnedRetry = (owner: Locator) => owner.getByRole('button', { name: /send again.*earlier prompt may already have been delivered/i });
    await button('Edwin', card).click();
    await card.locator('.ag-editor-host .ed-input').focus(); await p.keyboard.type('direct canvas submission');
    await p.keyboard.press('Control+c'); await p.keyboard.press('Control+c');
    const refused = await count(7);
    reject(refused, 'busy', 'Definite refusal');
    await card.locator('.ag-in button[type=submit]:enabled').waitFor();
    check('A definitive direct refusal leaves the original composer editable for explicit Send',
      await draft(card).inputValue() === 'direct canvas submission' && !await warnedRetry(card).isVisible() && sent.length === 7);
    await draft(card).press('Enter'); const uncertain = await count(8);
    reject(uncertain, 'receipt_unavailable', 'Missing canvas receipt');
    await p.getByText('Prompt fixture: Missing canvas receipt', { exact: true }).waitFor(); await painted();
    await draft(card).press('Enter'); await painted();
    await p.evaluate(sid => window.__canvas.live[sid].backend.input('direct canvas submission\r'), sid); await painted();
    check('An ambiguous Edwin/composer send on canvas cannot be repeated by Enter, edited, or queued; only a warned control may send again',
      sent.length === 8 && await warnedRetry(card).isVisible() && await card.locator('.ag-in button[type=submit]').isDisabled() &&
      await button('Edwin', card).isDisabled() && await button('Queue prompt', card).isDisabled());
    echo(uncertain); finish();

    await open(epoch + 1); await draft().fill('direct panel submission');
    const n = sent.length; await button('Send').click(); const held = await count(n + 1);
    await button('Close session tab', panel).click(); await open(epoch + 1); await button('Discard draft').waitFor();
    await draft().press('Enter'); await painted();
    const canRetry = await warnedRetry(tab).isVisible();
    check('A panel that reconnects without its echo offers only a clearly warned resend, never ordinary Send or Enter',
      canRetry && sent.length === n + 1 && await button('Send').isDisabled() && await draft().inputValue() === 'direct panel submission');
    if (canRetry) {
      await warnedRetry(tab).click(); const again = await count(n + 2);
      check('An explicit warned resend preserves the earlier destination, key and exact blocks',
        again.epoch === held.epoch && again.submissionId === held.submissionId && same(again.blocks, held.blocks));
      reject(again, 'busy', 'Follow-up refusal'); await painted();
      check('Refusal of a resend does not establish that the earlier prompt was never delivered', await button('Send').isDisabled() && await warnedRetry(tab).isVisible());
      echo({ ...again, submissionId: 'unrelated-panel-echo' }); finish(); await painted();
      check('An unrelated echo does not clear an explicitly retried prompt or submit another request', await draft().inputValue() === 'direct panel submission' && sent.length === n + 2);
      echo(again); finish();
      check('The matching echo reconciles the retried prompt without further dispatch', !!await until(async () => !(await draft().inputValue()), 5000) && sent.length === n + 2);
    }
  } finally { await p.close(); }
});
