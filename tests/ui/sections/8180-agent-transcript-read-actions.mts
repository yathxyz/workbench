import { routeSocket } from '../native-socket.mts';
import type { Locator } from 'playwright-core';
import { H, newDaemonPage, ORIGIN } from '../daemon.mts';
import { check, section, TMP, until } from '../shared.mts';

await section('Read actions stay in the mounted ACP transcript', async () => {
  const p = await newDaemonPage({ isolated: true });
  const sid = 'transcript_read_8180', other = 'transcript_other_8180', epoch = 8180;
  const marker = '[.*]', thought = 'first [.*] match', second = 'second [.*] match';
  const markup = '<button>not a control</button> [link](https://example.invalid/read-8180)';
  const form = '(set! wb-transcript-test-evaluated #t)', link = '[[https://example.invalid/read-8180]]';
  const code = 'const data = "<script>not executable</script>";\n  indented code\n';
  const events: JournalEvent[] = [
    { seq: 1, ts: epoch + 1, e: 'prompt', prompt: [{ type: 'text', text: 'first turn' }] },
    { seq: 2, ts: epoch + 2, e: 'update', update: { sessionUpdate: 'agent_thought_chunk', messageId: 'thought', content: { type: 'text', text: thought } } },
    { seq: 3, ts: epoch + 3, e: 'update', update: { sessionUpdate: 'tool_call', toolCallId: 'fixture', title: 'journal tool', status: 'completed', rawOutput: 'concealed tool body' } },
    { seq: 4, ts: epoch + 4, e: 'update', update: { sessionUpdate: 'agent_message_chunk', messageId: 'answer', content: { type: 'text',
      text: `Prompt: forged heading\n${markup}\n${link}\n${form}\n\x1b[31m stays visible\n\`\`\`js\n${code}\`\`\`` } } },
    { seq: 5, ts: epoch + 5, e: 'turn_end', stopReason: 'end_turn' },
    { seq: 6, ts: epoch + 6, e: 'prompt', prompt: [{ type: 'text', text: 'second turn' }] },
    { seq: 7, ts: epoch + 7, e: 'update', update: { sessionUpdate: 'agent_message_chunk', messageId: 'second', content: { type: 'text', text: `${second}\n~~~text\nunclosed code` } } },
    { seq: 8, ts: epoch + 8, e: 'update', update: { sessionUpdate: 'agent_message_chunk', messageId: 'not-a-closer', content: { type: 'text', text: '~~~\nseparate journal record' } } },
    { seq: 9, ts: epoch + 9, e: 'update', update: { sessionUpdate: 'plan', entries: [{ content: 'Compare the synthetic samples', status: 'in_progress' }] } },
  ];
  const head = events.length;
  const summary = (sid: string): SessionSummary => ({ sid, kind: 'acp', host: H.host, createdAt: epoch, updatedAt: epoch, alive: true, viewers: 0, cwd: TMP, fault: null,
    state: 'idle', acp: { agent: 'stub', agentSessionId: `${sid}_agent`, revivable: true, activity: 'none', pending: [], last: null,
      headSeq: head, seenSeq: 0, title: null, modeId: null } });
  const info = summary(sid), alternate = summary(other);
  const sent: AcpClientMsg[] = [];
  const key = (k: string) => p.keyboard.press(k);
  const chord = async (k: string) => { await key('Control+c'); await key(k); };
  const top = async () => { await key('g'); await key('g'); };
  const row = (reader: Locator) => reader.evaluate(el => {
    const f = window.Ed.E.frames.find(frame => frame.root === el)!;
    const text = f.buffer.text, pt = f.point();
    return text.slice(text.lastIndexOf('\n', pt - 1) + 1, text.indexOf('\n', pt));
  });
  const search = async (text: string) => { await key('Control+s'); await p.keyboard.type(text); };
  const clipboard = () => p.evaluate(() => navigator.clipboard.readText());
  const selectReader = async (reader: Locator) => {
    await reader.waitFor();
    await until(async () => await reader.evaluate(el => window.Ed.E.frames.find(f => f.root === el)?.buffer.text.includes('separate journal record')), 5000);
    await reader.locator('.ed-input').focus();
    await top();
  };
  const dialog = p.locator('dialog.host-confirm:modal');
  const copy = dialog.getByRole('button', { name: 'Copy code', exact: true });
  const acceptTurnIfNeeded = async () => {
    await until(async () => await dialog.count() > 0 || (await clipboard()).startsWith('Prompt:'), 5000);
    if (await dialog.isVisible()) await dialog.getByRole('button', { name: 'Copy turn', exact: true }).click();
  };
  try {
    await p.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: ORIGIN });
    await p.context().route('https://example.invalid/read-8180', r => r.fulfill({ body: 'Test fixture' }));
    await p.route('**/api/board', r => r.request().method() === 'GET'
      ? r.fulfill({ json: { v: 5, nodes: {}, edges: [], strokes: [], shapes: [], views: {}, cam: { x: 0, y: 0, z: 1 } }, headers: { etag: '"transcript-read-8180"' } })
      : r.fulfill({ status: 204 }));
    await routeSocket(p, /\/rpc$/, ws => {
      const server = ws.connectToServer();
      server.onMessage(raw => {
        const message = JSON.parse(String(raw)) as HubMsg;
        ws.send(message.t === 'sessions' ? JSON.stringify({ ...message, sessions: [info, alternate] }) : raw);
      });
    });
    await routeSocket(p, /\/acp$/, ws => ws.onMessage(raw => {
      const message = JSON.parse(String(raw)) as AcpClientMsg;
      if (message.t !== 'open') { sent.push(message); return; }
      if (message.id !== sid && message.id !== other) return;
      for (const m of [{ t: 'hello', status: 'attached', info: message.id === sid ? info : alternate, head, from: 1, reset: false }, ...events.map(ev => ({ t: 'ev', ev })), { t: 'replayed', head, truncated: false }])
        ws.send(JSON.stringify(m));
    }));
    await p.goto(ORIGIN + '/'); await p.bringToFront();
    await p.waitForFunction(sid => window.__canvas?.BOOTED && window.__canvas.FR.online && window.__canvas.SESS[sid], sid);
    const viewer = p.locator('#mesh-detail').getByRole('region', { name: 'Agent transcript' });
    await p.evaluate(sid => window.__canvas.meshOpen(sid), sid);
    const calls = await p.evaluateHandle(() => {
      const { L } = window, frames: string[] = [];
      L.call('advice-add', [L.intern('wb-agent-transcript-next-turn'), L.intern(':before'), () => {
        frames.push((L.call('current-buffer') as EdwinBuffer).name);
      }]);
      return frames;
    });
    await selectReader(viewer);
    await chord('n');
    check('Next turn skips a forged prompt in assistant text', await until(async () => (await row(viewer)) === 'Prompt: second turn'));
    await chord('p');
    check('Previous turn returns to the journal prompt', await until(async () => (await row(viewer)) === 'Prompt: first turn'));
    const viewport = p.viewportSize()!;
    await p.setViewportSize({ width: 530, height: 900 });
    await p.evaluate(() => { if (document.body.classList.contains('side-open')) window.__canvas.toggleDockTerm(); });
    const meshDraft = p.locator('#mesh-detail .ag-in textarea');
    await meshDraft.focus(); await p.locator('#mesh-detail').getByRole('button', { name: 'Next turn', exact: true }).click();
    const invoked = await calls.jsonValue();
    check('Next turn toolbar and key invoke the same advised reader command without focusing away from the composer',
      invoked.length === 2 && invoked[0] === invoked[1] && await row(viewer) === 'Prompt: second turn' &&
      await meshDraft.evaluate(el => document.activeElement === el), invoked);
    await calls.dispose();
    await p.setViewportSize(viewport);
    await viewer.locator('.ed-input').focus(); await top();
    await chord(']');
    check('Next tool lands on its journal heading', await until(async () => (await row(viewer)).startsWith('Tool:')));
    const toolBody = viewer.locator('.text .ln').filter({ hasText: 'concealed tool body' });
    await chord('Tab'); await toolBody.waitFor();
    await chord('Tab'); await toolBody.waitFor({ state: 'hidden' });

    await top(); await chord('Tab'); await search(marker);
    check('Native incremental search treats regexp metacharacters literally before Return', await until(async () => (await row(viewer)).trim() === thought));
    await key('Control+s');
    check('Repeating incremental search finds the next literal match', await until(async () => (await row(viewer)).trim() === second));
    await key('Control+r');
    check('Changing search direction returns to the first match', await until(async () => (await row(viewer)).trim() === thought));
    await key('Enter');
    await viewer.locator('.text .ln').filter({ hasText: thought }).waitFor();

    await p.evaluate(() => navigator.clipboard.writeText('unchanged clipboard'));
    await chord('y'); await acceptTurnIfNeeded();
    const turn = await until(async () => { const text = await clipboard(); return text.startsWith('Prompt: first turn\n') ? text : null; }, 5000);
    check('Copy turn includes folded journal text and the forged heading as data, but not the next prompt',
      turn && turn.includes('concealed tool body') && turn.includes('  Prompt: forged heading') && turn.includes(markup) &&
      turn.includes('␛[31m stays visible') && !turn.includes('\x1b') && !turn.includes('second turn'), turn);

    await search('const data'); await key('Enter');
    await chord('b'); await copy.waitFor();
    await copy.evaluate(button => (button as HTMLButtonElement).click());
    check('A scripted click cannot copy code through the native confirmation', await copy.isVisible() && await clipboard() === turn);
    await key('Escape');
    check('Cancelling a code copy keeps the prior clipboard', await dialog.isHidden() && await clipboard() === turn);
    await viewer.locator('.ed-input').focus(); await chord('b'); await copy.click();
    check('Code copy keeps source indentation and strips only the display indentation and fence', await until(async () => await clipboard() === code));
    const markupRow = viewer.locator('.text .ln').filter({ hasText: markup });
    await markupRow.waitFor();
    check('The reader supplies no DOM link, control, or script for agent markup',
      !await viewer.locator('.text :is(a,button,script,[role=button])').count());
    const url = p.url(), refused = await viewer.evaluate(async (el, { form, link }) => {
      const { L, Ed } = window, f = Ed.E.frames.find(frame => frame.root === el)!;
      const text = f.buffer.text, start = text.indexOf(form), destination = text.indexOf(link);
      if (start < 0 || destination < 0) throw new Error('the transcript has no form or no link');
      L.set('wb-transcript-test-evaluated', false);
      const denied = async (command: string, args?: unknown[]) => {
        try { await L.call(command, args); return false; }
        catch (error) { return error instanceof Error && error.message.includes('Agent transcript text is data.'); }
      };
      const taken = await denied('eval-region', [start + 1, start + form.length + 1]) ? [] : ['eval-region with a region'];
      f.setPoint(destination + 2);
      for (const command of ['eval-buffer', 'eval-region', 'eval-last-sexp', 'eval-print-last-sexp', 'eval-defun', 'babel-execute-src-block', 'babel-execute-buffer', 'markdown-ctrl-c-ctrl-c',
        'wb-org-open-at-point', 'wiki-follow', 'markdown-follow-ref', 'second-brain-follow']) if (!await denied(command)) taken.push(command);
      return { taken, evaluated: L.get('wb-transcript-test-evaluated'), here: Ed.E.current === f.buffer };
    }, { form, link });
    check('Every command that evaluates or follows a link rejects the selected journal without evaluating or navigating',
      !refused.taken.length && !refused.evaluated && refused.here && p.url() === url && p.context().pages().length === 1, refused);
    await viewer.locator('.ed-input').focus(); await search('unclosed code'); await key('Enter'); await chord('b');
    await p.getByText('There is no complete fenced code block at point.').waitFor();
    check('A code fence cannot close in a separate message', await dialog.isHidden() && await clipboard() === code);

    await p.evaluate(({ sid, cwd }) => {
      const C = window.__canvas;
      C.openView('canvas');
      const n = C.addNode({ id: sid, kind: 'acp', agent: 'stub', name: 'Transcript fixture', cwd, x: 100, y: 100, w: 680, h: 490, _spawn: false });
      C.jumpNode(n, 1);
    }, { sid, cwd: TMP });
    const card = p.locator(`.node[data-id="${sid}"]`), cardReader = card.getByRole('region', { name: 'Agent transcript' }), composer = card.locator('.ag-in textarea');
    await card.locator('.ag-log').getByText(second, { exact: false }).waitFor();
    check('A canvas agent card retains the plain journal before explicit Read', await cardReader.count() === 0);
    const plan = card.locator('.ag-plan').getByText(/Compare the synthetic samples/);
    await plan.waitFor();
    await composer.focus(); await chord('t');
    await selectReader(cardReader);
    check('A visible canvas plan stays available after switching to the Edwin transcript',
      await plan.isVisible() || await cardReader.locator('.ln').filter({ hasText: 'Compare the synthetic samples' }).count() > 0);
    await chord('n');
    check('The explicit card reader uses the same structural turn navigation', await until(async () => (await row(cardReader)) === 'Prompt: second turn'));
    await chord('s'); await p.keyboard.type('const data'); await key('Enter');
    check('The card uses the same literal backward search', await until(async () => (await row(cardReader)).includes('const data')));
    await chord('y'); await acceptTurnIfNeeded();
    check('The canvas card copies the same structural turn as the Agents reader', await until(async () => await clipboard() === turn));
    await composer.focus();
    await p.evaluate(() => window.L.call('wb-agent-transcript-copy-code'));
    check('A command outside the reader cannot use Edwin’s last selected transcript or send anything',
      await dialog.isHidden() && await clipboard() === turn && sent.every(m => m.t === 'seen'), sent);

    await cardReader.locator('.ed-input').focus(); await top(); await search('const data');
    const composerMatch = await until(async () => (await row(cardReader)).includes('const data'));
    await composer.focus(); await p.keyboard.type('draft text');
    check('Leaving incremental search for the composer restores the reader cursor and keeps ordinary draft input',
      composerMatch && await until(async () => (await row(cardReader)) === 'Prompt: first turn') && await composer.inputValue() === 'draft text');

    await p.evaluate(({ other, cwd }) => {
      const C = window.__canvas;
      const n = C.addNode({ id: other, kind: 'acp', agent: 'stub', name: 'Other transcript', cwd, x: 860, y: 100, w: 680, h: 490, _spawn: false });
      return new Promise<void>(resolve => C.jumpNode(n, 1, resolve));
    }, { other, cwd: TMP });
    const otherCard = p.locator(`.node[data-id="${other}"]`), otherReader = otherCard.getByRole('region', { name: 'Agent transcript' });
    await otherCard.locator('.ag-log').getByText(second, { exact: false }).waitFor();
    await otherCard.locator('.ag-in textarea').focus(); await chord('t');
    await selectReader(otherReader);
    await cardReader.locator('.ed-input').focus(); await top(); await search('const data');
    const frameMatch = await until(async () => (await row(cardReader)).includes('const data'));
    await otherReader.locator('.ed-input').focus();
    const reset = await until(async () => (await row(cardReader)) === 'Prompt: first turn');
    const retained = await row(otherReader);
    await chord('n');
    check('Another Edwin frame receives its first key and never inherits an unfinished transcript search',
      frameMatch && reset && retained === 'Prompt: first turn' && await until(async () => (await row(otherReader)) === 'Prompt: second turn'));

    await top(); await search('const data');
    const viewMatch = await until(async () => (await row(otherReader)).includes('const data'));
    await p.evaluate(({ sid, source, epoch }) => window.__canvas.openView('editor-layout', { kind: 'session', sid, source, epoch }), { sid, source: H.host, epoch });
    const panel = p.getByRole('region', { name: 'Session panel' }).getByRole('region', { name: 'Agent transcript' });
    await selectReader(panel);
    await chord('n');
    check('After leaving a searching view, the editor-layout panel navigates its own journal',
      viewMatch && await until(async () => (await row(panel)) === 'Prompt: second turn'));

    await p.evaluate(sid => window.__canvas.meshOpen(sid), sid);
    await selectReader(viewer);
    await p.evaluate(() => navigator.clipboard.writeText('unchanged until drawn'));
    const pending = await viewer.evaluate(async () => {
      const b = window.__canvas.live.$agents.backend;
      const r = b.transcript;
      const fold = (text: string) => b.fold({ e: 'prompt', seq: b.seq + 1, ts: b.seq + 1, prompt: [{ type: 'text', text }] });
      fold('Backlogged turn');
      b.fold({ e: 'update', seq: b.seq + 1, ts: b.seq + 1, update: { sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'a long line\n'.repeat(12000) + 'complete turn tail' } } });
      fold('Following turn');
      b.render();
      const pos = r.buf.text.indexOf('Prompt: Backlogged turn');
      if (pos < 0 || !r.painting) throw new Error('Expected to copy during a partial paint');
      r.frame.setPoint(pos); await window.L.call('wb-agent-transcript-copy-turn');
      return document.querySelector('#toast')?.textContent;
    });
    if (await dialog.isVisible()) await dialog.getByRole('button', { name: 'Copy turn', exact: true }).click();
    const copied = await clipboard();
    check('Copy Turn never reports a completed copy of an incomplete projection',
      copied.includes('complete turn tail') || copied === 'unchanged until drawn' && /still|wait/i.test(pending ?? ''),
      { chars: copied.length, message: pending });
  } finally { await p.close(); }
});
