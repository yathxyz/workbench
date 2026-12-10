import { routeSocket } from '../native-socket.mts';
import fs from 'node:fs';
import path from 'node:path';
import type { Locator, WebSocketRoute } from 'playwright-core';
import { H, newDaemonPage, ORIGIN } from '../daemon.mts';
import { check, section, until, webFixtureHost } from '../shared.mts';

type Body<E = JournalEvent> = E extends JournalEvent ? Omit<E, 'seq' | 'ts'> : never;

await section('Agent tool files, diff versions and explicit transcript URLs require host review', async () => {
  const p = await newDaemonPage({ isolated: true });
  p.setDefaultTimeout(4500);
  const cwd = fs.mkdtempSync(path.join(H.notesDir, 'tool-review-8190-'));
  const odd = 'report [x]%2F #"caption":7\\part\n?.md', file = path.join(cwd, odd), other = 'other.md';
  const escaped = odd.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replace('\n', '\\u000A');
  const exact = 'First line\nTOOL LOCATED THIS EXACT FILE\nThird line\n';
  const putative = path.join(cwd, 'only in prose.md');
  const url = `http://${webFixtureHost}/explicit?answer=%23keep&n=2#the-fragment`;
  const inventedLink = `https://${webFixtureHost}/not-plain`;
  const old = '<img src="https://inert.invalid/never">\n[old](file:/etc/hosts)';
  const first = { type: 'diff', path: './' + odd, oldText: old, newText: 'first revision' };
  const second = { ...first, oldText: 'first revision', newText: '<button>second revision</button>' };
  const loc = { path: './' + odd, line: 2, column: 3 };
  const toolId = 'patch-file-8190';
  const update = (update: JsonObject): Body => ({ e: 'update', update });
  const seed: Body[] = [
    { e: 'spawn', pid: 1, via: 'start' },
    { e: 'prompt', prompt: [{ type: 'text', text: 'Patch the selected file' }] },
    update({ sessionUpdate: 'tool_call', toolCallId: toolId, kind: 'edit', title: 'Versioned tool', status: 'pending',
      locations: [loc], content: [first] }),
    update({ sessionUpdate: 'tool_call_update', toolCallId: toolId, status: 'in_progress', content: [first, second],
      locations: [loc, { path: other }, loc], rawInput: { path: putative } }),
    update({ sessionUpdate: 'tool_call_update', toolCallId: toolId, status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: 'Only latest non-diff output' } }] }),
    update({ sessionUpdate: 'tool_call', toolCallId: 'pretend', kind: 'edit', title: `Not a target: ${putative}`, status: 'completed',
      rawInput: { locations: [{ path: putative }], content: [first] } }),
    update({ sessionUpdate: 'agent_message_chunk', messageId: 'links', content: { type: 'text',
      text: `No file action for ${putative}\n[masked](${inventedLink})\n<em>${inventedLink}</em>\n${ORIGIN}/api/cat?path=/etc/hosts\nRead ${url}` } }),
    { e: 'turn_end', stopReason: 'end_turn' },
  ];
  const epoch = Date.now();
  const summary = (sid: string, host = H.host): AcpInfo => ({ sid, host, cwd, kind: 'acp', createdAt: epoch, updatedAt: epoch,
    alive: true, fault: null, viewers: 0, state: 'idle', acp: { activity: 'none', agent: 'fixture', agentSessionId: `${sid}_agent`,
      title: sid, headSeq: seed.length, seenSeq: 0, modeId: null, last: null, pending: [], revivable: false } });
  const local = summary('tool_review_card_8190'), ending = summary('tool_review_ending_8190'), reused = summary('tool_review_reuse_8190');
  const remote = summary('tool_review_routed_8190', 'fixture-routed-host');
  const sessions = new Map([local, ending, reused, remote].map(s => [s.sid, s]));
  const sockets = new Map<string, WebSocketRoute>();
  let rpc: WebSocketRoute | undefined;
  let holdVisit = false, heldRid = '', release: (() => void) | undefined;
  const visited: string[] = [], replicas: string[] = [];
  const send = (ws: WebSocketRoute, message: AcpServerMsg | HubMsg) => ws.send(JSON.stringify(message));
  await p.route('**/api/board', route => {
    const headers = { etag: '"tool-review-8190"', 'x-workbench-board-scope': 'tool-review-8190' };
    return route.request().method() === 'GET'
      ? route.fulfill({ json: { v: 5, nodes: {}, edges: [], strokes: [], shapes: [], views: {}, cam: { x: 0, y: 0, z: 1 } }, headers })
      : route.fulfill({ status: 204, headers });
  });
  await routeSocket(p, /\/rpc$/, ws => {
    rpc = ws;
    const real = ws.connectToServer();
    real.onMessage(raw => {
      const m = JSON.parse(String(raw)) as HubMsg;
      if (m.t === 'sessions') send(ws, { ...m, sessions: [...m.sessions, ...sessions.values()] });
      else ws.send(raw);
    });
  });
  await routeSocket(p, /\/acp$/, ws => ws.onMessage(raw => {
    const m = JSON.parse(String(raw)) as AcpClientMsg;
    if (m.t !== 'open') return;
    const info = sessions.get(m.id);
    if (!info) throw new Error('Unexpected ACP open for ' + m.id);
    sockets.set(m.id, ws);
    send(ws, { t: 'hello', status: 'attached', info, head: seed.length, from: 1, reset: true });
    seed.forEach((body, i) => send(ws, { t: 'ev', ev: { ...body, seq: i + 1, ts: epoch + i } }));
    send(ws, { t: 'replayed', head: seed.length, truncated: false });
  }));
  await routeSocket(p, /\/edit$/, ws => {
    const real = ws.connectToServer();
    ws.onMessage(raw => {
      const m = JSON.parse(String(raw));
      if (m.t === 'call' && m.cmd === 'visit-id') {
        visited.push(m.args[0]);
        if (holdVisit) heldRid = m.rid;
      }
      if (m.t === 'open') replicas.push(m.buf);
      real.send(raw);
    });
    real.onMessage(raw => {
      const m = JSON.parse(String(raw));
      if (heldRid && m.rid === heldRid && (m.t === 'result' || m.t === 'error')) release = () => ws.send(raw);
      else ws.send(raw);
    });
  });
  const confirm = p.locator('dialog.host-confirm:modal');
  const accept = (name: string) => confirm.getByRole('button', { name, exact: true });
  const chooser = (name: string) => p.getByRole('dialog', { name, exact: true });
  const files = chooser('Choose a tool file'), versions = chooser('Choose a tool diff version');
  const fileView = chooser('Tool file'), diffView = chooser('Tool diff (read-only)');
  const alert = p.locator('#toast');
  const point = async (reader: Locator, text: string) => {
    await reader.evaluate((root, text) => {
      const frame = window.Ed.E.frames.find(f => f.root === root)!;
      const at = frame.buffer.text.indexOf(text);
      if (at < 0) throw new Error('Missing transcript point: ' + text);
      frame.focus(); frame.setPoint(at);
    }, text);
  };
  const key = async (reader: Locator, text: string, command: 'l' | 'd') => {
    await point(reader, text); await p.keyboard.press('Control+c'); await p.keyboard.press(command);
  };
  const tool = 'Tool: edit [completed] Versioned tool';
  const ready = async (reader: Locator) => {
    await reader.waitFor();
    const root = await reader.elementHandle();
    try {
      await p.waitForFunction(({ root, text }) => window.Ed.E.frames.some(f => f.root === root && f.buffer.text.includes(text) &&
        !!f.root.closest('.body')?.querySelector('.ag-row .go:enabled')), { root, text: tool });
    } finally { await root.dispose(); }
  };
  const panel = p.locator('#v-editor-layout .layout-session:not([hidden])').getByRole('region', { name: 'Agent transcript', exact: true });
  const panelFor = async (info: AcpInfo) => {
    const { sid, host: source, createdAt: epoch } = info;
    await p.evaluate(target => window.__canvas.openView('editor-layout', target), { kind: 'session', sid, source, epoch });
    await ready(panel);
  };
  const review = async (reader: Locator) => {
    await key(reader, tool, 'l');
    await files.getByRole('button', { name: /caption/ }).click();
    await accept('Open file').waitFor();
  };
  const close = (dialog: Locator) => dialog.getByRole('button', { name: 'Close', exact: true }).click();
  const exit = (info: AcpInfo) => send(sockets.get(info.sid)!, { t: 'ev', ev: { e: 'exit', code: 0, signal: null, reason: 'killed',
    seq: seed.length + 1, ts: epoch + seed.length } });
  const stale = () => alert.filter({ hasText: 'The agent session or review target changed. Request the review again.' }).waitFor();
  try {
    fs.writeFileSync(file, exact);
    fs.writeFileSync(path.join(cwd, other), 'A different file');
    fs.writeFileSync(putative, 'No structured location refers here.');
    await p.goto(ORIGIN + '/'); await p.bringToFront();
    await p.waitForFunction(sids => window.__canvas?.BOOTED && window.__canvas.FR.online && sids.every(sid => window.__canvas.SESS[sid]?.alive), [...sessions.keys()], { timeout: 30000 });
    await p.evaluate(({ sid, badCwd }) => {
      const c = window.__canvas;
      c.addNode({ id: sid, kind: 'acp', name: 'Disposable tool reviewer', agent: 'fixture', cwd: badCwd, x: 200, y: 200, w: 680, h: 420 });
      c.jumpNode(c.S.nodes[sid]);
      window.__opened = [];
      window.open = (...args) => { window.__opened.push(args); return null; };
    }, { sid: local.sid, badCwd: H.notesDir });
    const card = p.locator(`.node[data-id="${local.sid}"]`), reader = card.getByRole('region', { name: 'Agent transcript', exact: true });
    await card.getByRole('button', { name: 'Read', exact: true }).click();
    await ready(reader);
    await key(reader, 'Not a target:', 'l');
    check('Tool title and rawInput cannot manufacture a file target', !await confirm.count() && !await files.count() && !visited.length);
    await key(reader, 'Not a target:', 'd');
    check('Tool rawInput cannot manufacture a diff', !await confirm.count() && !await versions.count());

    await key(reader, tool, 'd');
    const versionChoices = versions.getByRole('button', { name: /Version \d+ · journal/ });
    await versionChoices.first().waitFor();
    check('Diff selection keeps the original, its changed location list and the second supplied diff', await versionChoices.count() === 3);
    await versionChoices.first().click(); await accept('Show diff').click();
    check('Confirmed earlier diff shows original text inertly and accesses no file', (await diffView.locator('pre').allTextContents()).join('\n') === `${old}\nfirst revision` &&
      !await diffView.locator('a, img, form, [contenteditable]').count() && !visited.length);
    await diffView.getByRole('button', { name: 'Choose another version' }).click(); await versionChoices.last().click();
    await accept('Show diff').evaluate((b: HTMLButtonElement) => b.click());
    check('Choosing another diff does not carry over approval, and synthetic activation still cannot show it', await confirm.isVisible() && !await diffView.count());
    await accept('Show diff').click();
    check('A separately confirmed later diff stays read-only', (await diffView.locator('pre').allTextContents()).join('\n') === `first revision\n${second.newText}` && !visited.length);
    await close(diffView);

    await key(reader, tool, 'l');
    await files.waitFor();
    check('Only distinct structured file locations appear in the host chooser', await files.locator('.tk-body button').count() === 2);
    await files.getByRole('button', { name: /caption/ }).click();
    const destination = await confirm.locator('#host-confirm-message').textContent();
    await accept('Open file').evaluate((b: HTMLButtonElement) => b.click());
    check('Native review displays escaped literal path and separate line/column without reading before trusted consent',
      destination?.includes(escaped) && destination.includes('line 2 · column 3') && !visited.length && await confirm.isVisible(), destination);
    await accept('Open file').click();
    await fileView.waitFor();
    const opened = await fileView.evaluate(root => {
      const f = window.Ed.E.frames.find(f => root.contains(f.root))!;
      return { text: f.buffer.text, point: f.point() };
    });
    check('Canvas reader uses the serving session cwd and exact escaped pathname, not the card cwd or a URL/line parser',
      visited.length === 1 && visited[0] === file && opened.text === exact && opened.point === exact.indexOf('TOOL') + 2, { visited, opened });
    await close(fileView);

    const openedLinks = () => p.evaluate(() => window.__opened);
    await key(reader, inventedLink, 'l');
    check('A Markdown link is not a plain URL target', !await confirm.count() && !(await openedLinks()).length);
    await key(reader, `${ORIGIN}/api/cat?path=/etc/hosts`, 'l');
    check('A link opener cannot follow a Workbench route', !await confirm.count() && !(await openedLinks()).length);
    await key(reader, url, 'l');
    await accept('Open link').evaluate((b: HTMLButtonElement) => b.click());
    check('Plain URL review shows the full destination, including query and fragment, with no synthetic approval',
      (await confirm.locator('#host-confirm-message').textContent())?.includes(url) && !(await openedLinks()).length);
    await accept('Open link').click();
    check('Trusted URL approval opens just the reviewed destination without an opener or referrer',
      JSON.stringify(await openedLinks()) === JSON.stringify([[url, '_blank', 'noopener,noreferrer']]));

    await review(reader);
    exit(local); await p.waitForFunction(sid => window.__canvas.live[sid].backend.transcript.buf.text.includes('agent exited'), local.sid);
    await accept('Open file').click(); await stale();
    check('Process exit mid-confirmation never starts a file visit, even before a dead summary', visited.length === 1 && !await fileView.count());

    await panelFor(remote);
    await key(panel, tool, 'l'); await alert.filter({ hasText: /fixture-routed-host.*not this Workbench host/ }).waitFor();
    check('A routed panel cannot visit the same path on this host', visited.length === 1 && !await confirm.count() && !await fileView.count());

    await panelFor(reused); await review(panel);
    const next = { ...reused, createdAt: epoch + 10, updatedAt: epoch + 10 };
    sessions.set(reused.sid, next); send(rpc!, { t: 'session', session: next });
    await p.waitForFunction(({ sid, createdAt }) => window.__canvas.SESS[sid]?.createdAt === createdAt, { sid: next.sid, createdAt: next.createdAt });
    await accept('Open file').click(); await stale();
    check('A reused session ID cannot inherit approval from the previous epoch', visited.length === 1 && !await fileView.count());

    await panelFor(ending); await review(panel);
    const before = replicas.length;
    holdVisit = true; await accept('Open file').click();
    if (!await until(() => release, 4500)) throw new Error('The confirmed command did not reach the existing file authority');
    exit(ending); await p.waitForFunction(() => window.Ed.E.frames.some(f => f.root?.closest('#v-editor-layout .layout-session:not([hidden])') && f.buffer.text.includes('agent exited')));
    const previousToast = await alert.evaluateHandle(e => e.firstChild);
    release!();
    try { await p.waitForFunction(old => document.querySelector('#toast')?.firstChild !== old, previousToast); }
    finally { await previousToast.dispose(); }
    await stale();
    check('A visit-id result that returns after the process ends never opens a replica or takes focus',
      visited.length === 2 && visited[1] === file && replicas.length === before && !await fileView.count(), { visited, replicas });
  } finally { await p.close(); fs.rmSync(cwd, { force: true, recursive: true }); }
});
