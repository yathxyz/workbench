import type { Locator, WebSocketRoute } from 'playwright-core';
import { acpShow, acpView } from '../acp.mts';
import { H, newDaemonPage, ORIGIN } from '../daemon.mts';
import { routeSocket } from '../native-socket.mts';
import { check, section, TMP, until } from '../shared.mts';

type Body<E = JournalEvent> = E extends JournalEvent ? Omit<E, 'seq' | 'ts'> : never;
interface Fixture { ws: WebSocketRoute; sequence: number; frames: AcpClientMsg[] }

await section('Native ACP request controls', async () => {
  const p = await newDaemonPage({ isolated: true });
  p.setDefaultTimeout(5000);
  const a = 'n_requests_a', b = 'n_requests_b', login = 'n_requests_login', epoch = Date.now();
  const fixtures = new Map<string, Fixture>();
  const summary = (sid: string): SessionSummary => ({
    sid, kind: 'acp', host: H.host, createdAt: epoch, updatedAt: epoch, alive: true, viewers: 1, cwd: TMP,
    fault: null, state: 'idle', acp: { agent: 'stub', agentSessionId: sid === login ? null : `${sid}_agent`, activity: 'none', revivable: true,
      pending: [], headSeq: 0, seenSeq: 0, title: null, modeId: null, last: null },
  });
  const sessions = [a, b, login].map(summary);
  const authMethods = [
    { id: 'login', name: 'Local sign in\u202e', description: 'Finish with the local test provider' },
    { id: 'terminal', name: 'Agent login', type: 'terminal', description: 'Needs a terminal' },
  ];
  await p.route('**/api/board', r => r.request().method() === 'GET'
    ? r.fulfill({ json: { v: 5, nodes: {}, edges: [], strokes: [], shapes: [], views: {}, cam: { x: 0, y: 0, z: 1 } }, headers: { etag: '"request-fixtures"' } })
    : r.fulfill({ status: 204 }));
  await routeSocket(p, /\/rpc$/, ws => {
    const real = ws.connectToServer();
    real.onMessage(raw => {
      const m = JSON.parse(String(raw)) as HubMsg;
      if (m.t === 'sessions') ws.send(JSON.stringify({ ...m, sessions: [...m.sessions, ...sessions] }));
      else ws.send(raw);
    });
  });
  await routeSocket(p, /\/acp$/, ws => {
    const fixture: Fixture = { ws, sequence: 0, frames: [] };
    ws.onMessage(raw => {
      const m: AcpClientMsg = JSON.parse(String(raw));
      if (m.t !== 'open') { fixture.frames.push(m); return; }
      fixtures.set(m.id, fixture);
      ws.send(JSON.stringify({ t: 'hello', status: 'attached', acpIncarnationActions: true, head: 0, from: 1, reset: false,
        info: { ...summary(m.id), ...(m.id === login ? { session: { authMethods } } : {}) } }));
      ws.send(JSON.stringify({ t: 'replayed', head: 0, truncated: false }));
    });
  });
  const event = (id: string, value: Body) => {
    const f = fixtures.get(id)!;
    const seq = ++f.sequence;
    f.ws.send(JSON.stringify({ t: 'ev', ev: { ...value, seq, ts: epoch + seq } }));
    return seq;
  };
  const messages = <T extends AcpClientMsg['t']>(id: string, type: T) => fixtures.get(id)!.frames.filter(
    (f): f is Extract<AcpClientMsg, { t: T }> => f.t === type);
  const permission = (title: string, optionId = 'yes'): Body => ({
    e: 'permission', toolCall: { title }, options: [{ optionId, kind: 'allow_once', name: 'Allow' }],
  });
  const choose = (req: Locator, kind: string) => req.locator(`button[data-kind="${kind}"]`);
  const focused = (target: Locator) => target.evaluate(e => e === document.activeElement);
  const press = async (target: Locator, key: 'Enter' | 'Space') => {
    await target.scrollIntoViewIfNeeded();
    await target.press(key);
  };
  const synthesize = (target: Locator) => target.evaluate((button: HTMLButtonElement) => {
    button.focus();
    button.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, isPrimary: true }));
    button.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Enter' }));
    button.click();
  });
  const card = (id: string) => p.locator(`.node[data-id="${id}"]`);
  const mount = async (id: string) => {
    await p.evaluate(({ id, cwd }) => {
      const C = window.__canvas; C.setView('canvas');
      C.addNode({ id, kind: 'acp', agent: 'stub', name: id, cwd, x: id === 'n_requests_b' ? 180 : 1200, y: 140, w: 640, h: 580, _spawn: false });
    }, { id, cwd: TMP });
    await acpShow(p, id);
    if (!await until(async () => fixtures.has(id) && (await acpView(p, id))?.promptable)) throw new Error('No synthetic session ' + id);
  };
  try {
    await p.goto(ORIGIN); await p.bringToFront();
    await p.waitForFunction(sids => window.__canvas?.BOOTED && window.__canvas.FR.online &&
      sids.every(sid => window.__canvas.SESS[sid]?.alive), [a, b, login], { timeout: 30000 });
    await p.evaluate(({ sid, host, createdAt }) => window.__canvas.openView('agents',
      { kind: 'session', sid, source: host, epoch: createdAt }), sessions[0]);
    const pane = p.locator('#mesh-detail'), reader = pane.locator('.ag-reader .ed-input');
    await reader.waitFor();
    if (!await until(async () => fixtures.has(a) && (await acpView(p, '$agents'))?.promptable)) throw new Error('No synthetic Agents viewer');
    const inputTail = 'complete-input-tail';
    const req = event(a, {
      e: 'permission', toolCall: { title: 'Review\u202e\u0007', kind: 'edit', rawInput: { long: 'x'.repeat(2200) + inputTail },
        locations: [{ path: '/test/first', line: 42 }, { path: '/test/other', line: 4 }], content: [
          { type: 'diff', path: '/test/first', oldText: 'old-1', newText: 'new-1' },
          { type: 'diff', path: '/test/other', oldText: 'old-2\u001b', newText: 'new-2' },
          { type: 'content', content: { type: 'text', text: 'additional contents' } },
        ] }, options: [
        { optionId: 'accept', name: 'Reject', kind: 'allow_once' }, { optionId: 'reject', name: 'Allow', kind: 'reject_once' },
        { optionId: 'remember', name: 'One time', kind: 'allow_always' }, { optionId: 'never', name: 'Continue', kind: 'reject_always' },
        { optionId: 'unknown', name: 'Cancel', kind: 'allow_lookalike' },
        { optionId: 'same', name: 'First', kind: 'allow_always' }, { optionId: 'same', name: 'Second', kind: 'reject_always' },
      ],
    });
    const panel = pane.locator(`.ag-perm[data-request="${req}"]`), heading = panel.locator('[data-request-heading]');
    const no = choose(panel, 'reject_once'), yes = choose(panel, 'allow_once');
    const scope = await panel.textContent() || '';
    check('Permission review keeps the complete input, every location and both sides of each diff, with controls escaped',
      [inputTail, '/test/first', '/test/other', 'old-1', 'new-1', 'old-2\\u001B', 'new-2', 'additional contents', 'Review\\u202E\\u0007'].every(s => scope.includes(s)));
    check('Workbench labels show real consequences and ambiguous option IDs or kinds cannot select anything',
      (await no.textContent())?.startsWith('Reject once · Agent label: Allow') && (await yes.textContent())?.startsWith('Allow once · Agent label: Reject') &&
      scope.includes('Always allow') && scope.includes('Always reject') && scope.includes('remembered by') && await choose(panel, 'allow_lookalike').isDisabled() &&
      await choose(panel, 'allow_always').last().isDisabled() && await choose(panel, 'reject_always').last().isDisabled());

    await reader.focus(); await p.keyboard.press('Control+c'); await p.keyboard.press('r');
    const moved = await focused(heading);
    await p.keyboard.press('Enter');
    await p.locator('#mesh-list').focus(); await p.keyboard.press('i');
    check('Request navigation focuses only the neutral heading, never an answer or a preselected option', moved && await focused(heading) && !messages(a, 'permission').length);
    await synthesize(yes);
    await p.evaluate(({ a, req, epoch }) => {
      const C = window.__canvas, backend = C.live.$agents.backend;
      backend.send({ t: 'permission', req, epoch, outcome: { outcome: 'selected', optionId: 'accept' } });
      window.postMessage({ t: 'permission', sid: a, req, epoch }, '*');
    }, { a, req, epoch });
    check('Synthetic activation and raw backend/posted answer data cannot send permission', !messages(a, 'permission').length);
    await no.focus();
    await pane.locator('.ag-pend').evaluate(box => { box.scrollTop = 0; });
    await p.keyboard.press('Enter');
    check('Keyboard activation cannot send for a focused button scrolled out of review', !messages(a, 'permission').length);

    await no.scrollIntoViewIfNeeded();
    const rect = (await no.boundingBox())!;
    await p.mouse.move(rect.x + rect.width / 2, rect.y + rect.height / 2); await p.mouse.down();
    const next = event(a, permission('Arrived during an older pointer press'));
    await p.waitForFunction(next => window.__canvas.live.$agents.backend.seq >= next, next);
    await p.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
    const during = await no.boundingBox();
    const retained = await focused(no);
    await p.mouse.up();
    await pane.locator(`.ag-perm[data-request="${next}"]`).waitFor();
    const rejected = await until(() => messages(a, 'permission')[0]);
    check('A new request cannot steal focus or displace a button during native activation', retained && during?.y === rect.y &&
      messages(a, 'permission').length === 1 && rejected?.req === req && rejected.epoch === epoch &&
      JSON.stringify(rejected.outcome) === '{"outcome":"selected","optionId":"reject"}', rejected);
    event(a, { e: 'permission_resolved', req, by: 'user', outcome: { outcome: 'selected', optionId: 'reject' } });
    await press(pane.locator(`.ag-perm[data-request="${next}"]`).getByRole('button', { name: 'Cancel request' }), 'Enter');
    const cancelled = await until(() => messages(a, 'permission')[1]);
    check('A permission can also be cancelled natively without selecting an agent option', cancelled?.req === next &&
      JSON.stringify(cancelled.outcome) === '{"outcome":"cancelled"}', cancelled);
    event(a, { e: 'permission_resolved', req: next, by: 'user', outcome: { outcome: 'cancelled' } });

    const q = event(a, { e: 'elicitation', request: { mode: 'form', message: 'Synthetic question', requestedSchema: {
      type: 'object', required: ['__proto__', 'word'], properties: { ['__proto__']: { type: 'string' }, word: { type: 'string', minLength: 2 } },
    } } });
    const form = pane.locator(`.ag-form[data-request="${q}"]`), accept = form.getByRole('button', { name: 'Accept', exact: true });
    await form.waitFor();
    const required = await accept.isDisabled();
    await form.locator('[data-key="__proto__"] input').fill('literal key');
    await form.locator('[data-key="word"] input').fill('answer');
    await synthesize(accept);
    const withheld = !messages(a, 'elicitation').length;
    await press(accept, 'Space');
    const admin = await until(() => messages(a, 'elicitation')[0]);
    check('Native form activation sends exactly the validated fields, including a literal __proto__ key', required && withheld && admin?.req === q &&
      JSON.stringify(admin.response) === '{"action":"accept","content":{"__proto__":"literal key","word":"answer"}}', admin);
    event(a, { e: 'elicitation_resolved', req: q, by: 'user', response: { action: 'accept', content: { word: 'answer' } } });

    await p.evaluate(() => { window.__opened = []; window.open = (...args) => { window.__opened.push(args); return null; }; });
    const bad = event(a, { e: 'elicitation', request: { mode: 'url', message: 'Unsupported URL', url: 'https://good.invalid@other.invalid/', elicitationId: 'bad' } });
    const blocked = pane.locator(`.ag-url[data-request="${bad}"]`);
    check('An HTTPS URL with embedded credentials is visible as text but cannot be opened', await blocked.locator('code').textContent() === 'https://good.invalid@other.invalid/' &&
      await blocked.locator('button.open').isDisabled() && !await blocked.locator('a').count());
    await press(blocked.getByRole('button', { name: 'Decline' }), 'Enter');
    const decline = await until(() => messages(a, 'elicitation')[1]);
    check('A blocked URL remains natively declinable without opening anything', decline?.req === bad && JSON.stringify(decline.response) === '{"action":"decline"}' &&
      !await p.evaluate(() => window.__opened.length), decline);
    event(a, { e: 'elicitation_resolved', req: bad, by: 'user', response: { action: 'decline' } });
    const url = 'https://approval.invalid:8443/path?q=one#two';
    const urlRequest = () => event(a, { e: 'elicitation', request: { mode: 'url', message: 'Open the test provider', url, elicitationId: 'test-url' } });
    const ur = urlRequest();
    const web = pane.locator(`.ag-url[data-request="${ur}"]`), open = web.locator('button.open');
    await synthesize(open);
    const nothingOpened = await p.evaluate(() => !window.__opened.length);
    await press(open, 'Enter');
    const urlAccept = await until(() => messages(a, 'elicitation')[2]);
    check('A safe native URL approval shows the entire origin and opens just the shown URL without an opener', nothingOpened &&
      (await web.locator('.org').textContent())?.includes('https://approval.invalid:8443') && urlAccept?.req === ur &&
      JSON.stringify(urlAccept.response) === '{"action":"accept"}' && JSON.stringify(await p.evaluate(() => window.__opened)) === JSON.stringify([[url, '_blank', 'noopener,noreferrer']]));
    event(a, { e: 'elicitation_resolved', req: ur, by: 'user', response: { action: 'accept' } });

    const stale = urlRequest(), staleOpen = pane.locator(`.ag-url[data-request="${stale}"] button.open`);
    await staleOpen.scrollIntoViewIfNeeded(); await staleOpen.focus(); await p.keyboard.down('Space');
    await fixtures.get(a)!.ws.close({ code: 1000 });
    if (!await until(() => staleOpen.isDisabled())) throw new Error('Disconnected URL was not disabled');
    await p.keyboard.up('Space');
    check('Disconnect during an activation invalidates both the URL open and the wire answer', messages(a, 'elicitation').length === 3 &&
      await p.evaluate(() => window.__opened.length) === 1);

    await mount(b);
    const duplicate = event(b, permission('Same request ID on a different session', 'different'));
    const bPanel = card(b).locator(`.ag-perm[data-request="${duplicate}"]`);
    await press(choose(bPanel, 'allow_once'), 'Enter');
    const own = await until(() => messages(b, 'permission')[0]);
    check('The same numeric request ID and epoch on an unrelated socket can answer only its own offered option', duplicate === req &&
      own?.req === req && own.epoch === epoch && JSON.stringify(own.outcome) === '{"outcome":"selected","optionId":"different"}' &&
      messages(a, 'permission').length === 2, own);
    event(b, { e: 'permission_resolved', req: duplicate, by: 'user', outcome: { outcome: 'selected', optionId: 'different' } });
    const endingReq = event(b, permission('Pending while ending'));
    const ending = choose(card(b).locator(`.ag-perm[data-request="${endingReq}"]`), 'allow_once');
    await ending.waitFor();
    await card(b).locator('.session-kill').click();
    const confirm = p.locator('dialog.host-confirm:modal').getByRole('button', { name: 'Kill session', exact: true });
    await synthesize(confirm);
    const notEnded = !messages(b, 'kill').length;
    await confirm.press('Enter');
    const kill = await until(() => messages(b, 'kill')[0]);
    check('End still requires native confirmation and makes a pending request immediately unanswerable', notEnded && kill?.epoch === epoch && kill.forget === false &&
      !!await until(() => ending.isDisabled()) && messages(b, 'permission').length === 1, kill);

    await mount(login);
    event(login, { e: 'setup_error', code: 'auth_required', message: 'Test login required' });
    const state = card(login).locator('.ag-state'), authenticate = state.getByRole('button', { name: /^Log in:/ });
    await synthesize(authenticate);
    const authHeld = !messages(login, 'authenticate').length;
    await press(authenticate, 'Enter');
    const auth = await until(() => messages(login, 'authenticate')[0]);
    check('Only the offered agent-handled login is actionable and only trusted activation starts it', authHeld && auth?.methodId === 'login' && auth.epoch === epoch &&
      (await state.textContent())?.includes('Local sign in\\u202E') && (await state.textContent())?.includes('Log in from a shell card') &&
      await authenticate.count() === 1, auth);
  } finally { await p.close(); }
});
