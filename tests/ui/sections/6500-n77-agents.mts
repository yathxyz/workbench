import fs from 'node:fs';
import { check, section, shot, until } from '../shared.mts';
import { H, dpage, forgetFixtureSession, newTerm, settled } from '../daemon.mts';

// N77 (F-A47): the mesh in the page (harness --api). Sessions that harnesses report from two hosts list in the Agents
// view by project with the one waiting first, count in the status line and in the Attention list, and stand in the
// graph under their host and project; one that runs in a shell card of this board is tied to that card.
await section('N77', async () => {
  const D = await dpage();
  let shell: string | undefined;
  try {
    await settled(D);
    const far = H.apiHosts.far;
    const token = (who: 'near' | 'far') => fs.readFileSync(H.apiTokenFiles[who], 'utf8').trim();
    const report = async (who: 'near' | 'far', payload: Record<string, unknown>, more: Record<string, unknown> = {}) =>
      (await fetch(H.api + '/v1/events', { method: 'POST', headers: { Authorization: 'Bearer ' + token(who), 'Content-Type': 'application/json' }, body: JSON.stringify({ harness: 'pi', payload, ...more }) })).status;
    shell = await newTerm(D, 'n77');
    const before = await D.evaluate(() => { const C = window.__canvas; return { mesh: C.INFO.mesh, agents: !!document.querySelector('#v-agents'), toggle: document.querySelector<HTMLElement>('#g-mesh')!.closest('label')!.hidden, obs: Object.keys(C.OBS).length, view: C.S.view }; });
    const sent = [
      await report('far', { session_id: 'a1', kind: 'prompt', cwd: '/srv/alpha', text: 'fix the parser' }),
      await report('far', { session_id: 'a1', kind: 'subagent_start', agent_id: 'sub1', agent_type: 'explorer', cwd: '/srv/alpha' }),
      await report('far', { session_id: 'a2', kind: 'prompt', cwd: '/srv/beta', text: 'write the docs' }),
      await report('far', { session_id: 'a2', kind: 'permission', cwd: '/srv/beta', text: 'run make', tool: { name: 'Bash', input: { command: 'make docs' } } }),
      await report('near', { session_id: 'b1', kind: 'prompt', cwd: '/srv/alpha', text: 'review the diff' }, { wbSession: shell }),
    ];
    await until(() => D.evaluate(() => Object.keys(window.__canvas.OBS).length === 4), 8000);
    const st = await D.evaluate(async ({ shell, far }) => {
      const C = window.__canvas, out: Record<string, any> = {}, $$ = (s: string) => [...document.querySelectorAll<HTMLElement>(s)]; // any: each step's findings, read by the checks below
      const ids: Record<string, string> = {}; for (const o of Object.values<ObservedSession>(C.OBS)) ids[o.sessionId + (o.parent ? '/sub' : '')] = o.id;
      C.meshOpen(); await new Promise(r => setTimeout(r, 400));
      out.pane = { view: C.S.view, hidden: document.querySelector<HTMLElement>('#v-agents')!.hidden, sum: document.querySelector('#mesh-sum')!.textContent };
      out.groups = $$('#mesh-list .mesh-group').map(e => e.textContent).filter(t => t === 'beta' || t === 'alpha');
      out.rows = $$('#mesh-list .mesh-row').filter(e => !!C.OBS[e.dataset.id!]).map(e => ({ id: e.dataset.id, cls: e.className, title: e.querySelector('b')!.textContent, sub: e.querySelector('.mesh-sub')!.textContent, d: e.style.getPropertyValue('--d'), card: !!e.querySelector('.mesh-canvas:not([hidden])') }));
      out.ids = ids;
      document.querySelector<HTMLElement>(`#mesh-list .mesh-row[data-id="${ids.a2}"]`)!.click();
      out.detail = document.querySelector('#mesh-detail')?.textContent; out.sameRow = document.querySelector('#mesh-list .mesh-row.on')?.getAttribute('data-id');
      C.statusRender(); out.chip = $$('#st-host .stc').map(e => e.textContent).find(t => /^mesh /.test(t || '')); out.counts = C.statusCounts();
      out.attn = C.attnItems().filter((i: RgEntry) => i.key.startsWith('obs:')).map((i: RgEntry) => ({ key: i.key, name: i.name, meta: i.meta, n: i.n?.id }));
      C.setView('graph'); await new Promise(r => setTimeout(r, 300));
      const N = C.G.N, edge = (a: string, b: string, type: string) => C.G.E.some((e: { a: string; b: string; type: string }) => e.type === type && ((e.a === a && e.b === b) || (e.a === b && e.b === a)));
      out.graph = { hosts: [...N.keys()].filter(k => k.startsWith('host:')).sort(), projects: [...N.keys()].filter(k => k.startsWith('proj:')).sort(), a2: N.get('mesh:' + ids.a2)?.state, first: [...N.keys()][0],
        tied: edge(shell, 'mesh:' + ids.b1, 'mesh'), sub: edge('mesh:' + ids.a1, 'mesh:' + ids['a1/sub'], 'spawn'), far: edge('host:' + far, 'mesh:' + ids.a1, 'mesh'), shared: edge('proj:alpha', 'mesh:' + ids.a1, 'mesh') && edge('proj:alpha', 'mesh:' + ids.b1, 'mesh') };
      C.graphSelect('mesh:' + ids.a2); out.card = document.querySelector('#g-card')!.textContent; C.graphSelect('host:' + far); out.hostCard = document.querySelector('#g-card')!.textContent; C.graphSelect(null);
      const box = document.querySelector<HTMLInputElement>('#g-mesh')!; box.click(); out.off = [...C.G.N.keys()].filter(k => /^(mesh|host|proj):/.test(k)).length; box.click();
      return out;
    }, { shell, far });
    const { ids } = st, row = (id: string) => st.rows.find((r: { id: string }) => r.id === id);
    check('N77: /api/info says the mesh is there; the Agents view and the graph toggle exist; the events were taken', before.mesh === true && before.agents && !before.toggle && before.obs === 0 && sent.every(s => s === 204), JSON.stringify({ before, sent }));
    check('N77: the Agents view lists the mesh by project, the session that waits first, a subagent under its session',
      st.pane.view === 'agents' && !st.pane.hidden && /sessions on \d+ hosts? · 1 waiting for you$/.test(st.pane.sum) && String(st.groups) === 'beta,alpha' && st.rows.length === 4 && st.rows[0].id === ids.a2 && /\bbad\b/.test(st.rows[0].cls)
      && /needs permission: Bash make docs/.test(st.rows[0].sub) && st.rows[0].sub.includes('@' + far) && row(ids['a1/sub'])?.d === '1' && /pi\/explorer/.test(row(ids['a1/sub'])?.sub) && st.rows.findIndex((r: { id: string }) => r.id === ids['a1/sub']) === st.rows.findIndex((r: { id: string }) => r.id === ids.a1) + 1, JSON.stringify(st));
    check('N77: a click opens the detail pane; a session in a shell card of this board has the way to its card', st.sameRow === ids.a2 && /write the docs/.test(st.detail || '') && /Started in a terminal the hub cannot reach/.test(st.detail || '') && row(ids.b1)?.card === true && row(ids.a1)?.card === false, JSON.stringify({ detail: st.detail, rows: st.rows }));
    check('N77: the status line counts the mesh and the Attention list names the session that waits', st.chip === 'mesh 4 · 1 waiting' && st.counts.mesh === 4 && st.counts.meshWaiting === 1 && st.attn.length === 1 && st.attn[0].key === 'obs:' + ids.a2 && st.attn[0].name === 'pi in beta needs permission' && st.attn[0].meta.startsWith('@' + far), JSON.stringify({ chip: st.chip, counts: st.counts, attn: st.attn }));
    check('N77: the graph has the hosts, the projects and the sessions: a subagent off its session, a project shared by two hosts, the shell card tied to its session',
      st.graph.hosts.length === 2 && st.graph.hosts.includes('host:' + far) && String(st.graph.projects) === 'proj:alpha,proj:beta' && st.graph.a2 === 'waiting_permission' && !/^(mesh|host|proj):/.test(st.graph.first) && st.graph.tied && st.graph.sub && st.graph.far && st.graph.shared, JSON.stringify(st.graph));
    check('N77: a session and a host open their card in the graph; the toggle takes the mesh out', /needs permission: Bash make docs/.test(st.card) && st.card.includes('pi in beta @' + far) && /2 live sessions on this host/.test(st.hostCard) && st.off === 0, JSON.stringify({ card: st.card, hostCard: st.hostCard, off: st.off }));
    // the end of a session reaches the page: it leaves the list and the graph, and nothing waits any more
    await D.evaluate(far => window.__canvas.graphSelect('host:' + far), far);
    await report('far', { session_id: 'a2', kind: 'end' });
    const gone = await until(() => D.evaluate((id: string) => { const C = window.__canvas; return !C.G.N.has('mesh:' + id) && C.statusCounts().meshWaiting === 0 && C.statusCounts().mesh === 3; }, ids.a2), 8000);
    // the host's card was open: it names the sessions that are left, and a button for the one that went opens nothing
    const stale = await D.evaluate((id: string) => { const C = window.__canvas, card = document.querySelector('#g-card')!.textContent; C.graphSelect('mesh:' + id); return { card, sel: C.G.sel, hidden: document.querySelector<HTMLElement>('#g-card')!.hidden }; }, ids.a2);
    check('N77: the open card of a host follows the sessions that end, and a node that went cannot be selected', /1 live session on this host/.test(stale.card || '') && !/write the docs/.test(stale.card || '') && stale.sel === null && stale.hidden, JSON.stringify(stale));
    await D.evaluate((id: string) => window.__canvas.meshOpen(id), ids.a1);
    const absent = !await D.locator(`#mesh-list .mesh-row[data-id="${ids.a2}"]`).count();
    const ended = await D.evaluate((id: string) => { document.querySelector<HTMLInputElement>('#mesh-ended')!.click(); return document.querySelector(`#mesh-list .mesh-row[data-id="${id}"]`)?.className; }, ids.a2);
    check('N77: an ended session leaves the graph and the counts, and lists again under Ended', gone === true && absent && /\bended\b/.test(ended || ''), JSON.stringify({ gone, absent, ended }));
    // the Attention list, open in the navigator, takes a session that starts to wait
    await D.evaluate(() => { const C = window.__canvas; C.setView('ranger'); C.rgGo('attn:'); });
    await settled(D);
    await report('far', { session_id: 'a1', kind: 'permission', cwd: '/srv/alpha', text: 'run the tests', tool: { name: 'Bash', input: { command: 'make test' } } });
    const listed = await D.waitForSelector(`#rg-cur .rg-row[data-key="obs:${ids.a1}"]`, { timeout: 8000 }).then(() => true, () => false);
    check('N77: an Attention list that is open takes a session that starts to wait', listed, JSON.stringify(await D.evaluate(() => [...document.querySelectorAll<HTMLElement>('#rg-cur .rg-row')].map(r => r.dataset.key))));
    // a claude session whose turn is over waits on the background work its last stop left
    const claude = (payload: Record<string, unknown>, more: Record<string, unknown> = {}) => report('near', { session_id: 'c1', cwd: '/srv/alpha', ...payload }, { harness: 'claude', ...more });
    const stop = (tasks: Record<string, unknown>[]) => claude({ hook_event_name: 'Stop', background_tasks: tasks });
    const said = async (state: SessionState, agentsOnly?: boolean) => {
      const id = await until(() => D.evaluate(({ state, agentsOnly }) => Object.values<ObservedSession>(window.__canvas.OBS).find(o => o.sessionId === 'c1' && o.state === state && o.background?.agentsOnly === agentsOnly)?.id, { state, agentsOnly }), 8000);
      return D.evaluate((id: string) => { const C = window.__canvas; C.meshOpen(id); const row = document.querySelector(`#mesh-list .mesh-row[data-id="${id}"]`); return { sub: row?.querySelector('.mesh-sub')?.textContent || '', dot: row?.querySelector('.dot')?.className || '', detail: document.querySelector('#mesh-detail')?.textContent || '' }; }, id || '');
    };
    await claude({ hook_event_name: 'UserPromptSubmit', prompt: 'test it' });
    await stop([{ id: 'b1', type: 'shell', status: 'running', description: 'Run the tests', command: 'TOKEN=x make test' }]);
    const onProcess = await said('background', false);
    // an agent card the hub calls finished, joined to that session (made up here: no agent runs), and the same without the work
    const finished = await D.evaluate(() => {
      const C = window.__canvas, o = Object.values<ObservedSession>(C.OBS).find(o => o.sessionId === 'c1')!, sid = 'n77card';
      const names = () => C.attnItems().filter((i: RgEntry) => i.key === sid).map((i: RgEntry) => i.name);
      const was = { wbSession: o.wbSession, state: o.state };
      C.S.nodes[sid] = { id: sid, kind: 'acp', name: 'n77 agent', agent: 'claude', x: 0, y: 0, w: 1, h: 1 }; C.SESS[sid] = { sid, kind: 'acp', host: o.host, state: 'done', alive: true };
      try { o.wbSession = sid; const waiting = names(); o.state = 'done'; return { waiting, done: names() }; }
      finally { Object.assign(o, was); delete C.S.nodes[sid]; delete C.SESS[sid]; }
    });
    await stop([{ id: 'a1', type: 'subagent', status: 'running', description: 'Review the diff' }]);
    const onAgent = await said('background', true);
    await claude({ hook_event_name: 'UserPromptSubmit', prompt: 'go on' });
    const working = await said('running');
    await stop([]);
    const over = await said('done');
    // the owner's message to it (the mod inside Claude Code is played here), and what became of it
    const steer = async (held: Record<string, unknown>[]) => (await (await fetch(H.api + '/v1/steer', { method: 'POST', headers: { Authorization: 'Bearer ' + token('near'), 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId: 'c1', held }) })).json()).messages as { id: string; agentId: string | null; text: string }[];
    const box = D.locator('#mesh-detail .mesh-steer'), says = (words: RegExp) => until(async () => { const t = await box.textContent(); return words.test(t || '') && t; }, 8000);
    const noMod = await says(/Cannot be messaged from here: no running Claude Code/), closed = await box.locator('form').isHidden();
    await steer([]);
    await box.locator('form').waitFor({ state: 'visible', timeout: 8000 });
    await box.locator('textarea').fill('use tabs\nplease'); await box.locator('textarea').press('j');
    await box.locator('button').click();
    const queued = await says(/pleasej.*queued/s), cleared = await box.locator('textarea').inputValue();
    const [given] = await steer([]);
    await steer([{ id: given.id, agent: 'handed' }]);
    const handed = await says(/handed to the agent \d\d:\d\d/);
    await shot(D, 'agents-steer');
    // an answer lost on the way: the text and its key outlive a look at another agent, and it is not sent twice
    const keys: string[] = [];
    await D.route('**/api/observed/*/message', async route => {
      keys.push(route.request().postDataJSON().key);
      if (keys.length === 1) await route.abort(); else await route.continue();
    });
    await box.locator('textarea').fill('once'); await box.locator('button').click();
    const unanswered = await says(/may have arrived/);
    await D.locator('.mesh-row', { hasText: 'explorer' }).click();
    await until(async () => /explorer/.test(await D.locator('#mesh-detail h3').textContent() || ''));
    await D.locator('.mesh-row', { hasText: 'test it' }).click();
    await box.locator('form').waitFor({ state: 'visible', timeout: 8000 });
    const kept = await box.locator('textarea').inputValue();
    await box.locator('button').click();
    await says(/once.*queued/s);
    const waiting = (await steer([])).map(m => m.text).join();
    await D.unroute('**/api/observed/*/message');
    check('N77: a message whose answer was lost may have arrived, and goes under the same key after a look at another agent',
      !!unanswered && kept === 'once' && keys.length === 2 && keys[0] === keys[1] && waiting === 'once', JSON.stringify({ unanswered, kept, keys, waiting }));
    await claude({ hook_event_name: 'SessionEnd' });
    const gone2 = await says(/Cannot be messaged from here: it has ended/);
    check('N77: the detail sends the owner\'s message to a session whose mod asks for it, follows its receipt, and says why another cannot be sent one',
      !!noMod && closed && !!queued && cleared === '' && given.agentId === null && given.text === 'use tabs\npleasej' && !!handed && !!gone2, JSON.stringify({ noMod, closed, queued, cleared, given, handed, gone2 }));
    // the open Attention list, with two agent cards the hub calls finished (made up here too): the one whose latest session waits is not in it
    const cards = ['n77a', 'n77b'];
    await D.evaluate(({ cards, host }) => {
      const C = window.__canvas;
      for (const sid of cards) { C.S.nodes[sid] = { id: sid, kind: 'acp', name: sid, agent: 'claude', x: 0, y: 0, w: 1, h: 1 }; C.SESS[sid] = { sid, kind: 'acp', host, state: 'done', alive: true }; }
      C.setView('ranger'); C.rgGo('attn:');
    }, { cards, host: await D.evaluate(() => Object.values<ObservedSession>(window.__canvas.OBS).find(o => o.sessionId === 'c1')!.host) });
    const finishedCards = () => D.evaluate(cards => [...document.querySelectorAll<HTMLElement>('#rg-cur .rg-row')].map(r => r.dataset.key).filter(k => cards.includes(k!)).join(), cards);
    const lists = async (want: string) => await until(async () => await finishedCards() === want, 8000) ? want : 'not ' + want + ' but ' + await finishedCards();
    const work = [{ id: 'b2', type: 'shell', status: 'running', description: 'Build' }], moves: string[] = [];
    try {
      await claude({ hook_event_name: 'Stop', background_tasks: work }, { wbSession: 'n77a' }); moves.push(await lists('n77b'));
      await claude({ hook_event_name: 'Stop', background_tasks: work }, { wbSession: 'n77b' }); moves.push(await lists('n77a'));
      await claude({ session_id: 'c2', hook_event_name: 'Stop', background_tasks: [] }, { wbSession: 'n77b' }); moves.push(await lists('n77a,n77b'));
    } finally {
      await D.evaluate(cards => { const C = window.__canvas; for (const sid of cards) { delete C.S.nodes[sid]; delete C.SESS[sid]; } }, cards);
    }
    check('N77: an open Attention list follows the work from one agent card to another, and only the latest session of a card speaks for it', moves.join(' | ') === 'n77b | n77a | n77a,n77b', JSON.stringify(moves));
    await claude({ hook_event_name: 'SessionEnd' }); await claude({ session_id: 'c2', hook_event_name: 'SessionEnd' });
    check('N77: a session that stopped with background work says what it waits on as of that stop, and never the command',
      /waiting on a process as of \d\d:\d\d: Run the tests/.test(onProcess.sub) && /st-background/.test(onProcess.dot) && /As of its last stop, \d\d:\d\d; it may have ended since\.\s*shell: Run the tests, first seen \d\d:\d\d/.test(onProcess.detail) && !/TOKEN|finished/.test(onProcess.sub + onProcess.detail)
      && /waiting on another agent as of \d\d:\d\d: Review the diff/.test(onAgent.sub), JSON.stringify({ onProcess, onAgent }));
    check('N77: the next prompt makes it working and a stop without background work finished', /working/.test(working.sub) && /finished/.test(over.sub) && !/waiting on/.test(working.detail + over.detail), JSON.stringify({ working, over }));
    check('N77: Attention does not call an agent card finished while its session waits on background work', finished.waiting.length === 0 && String(finished.done) === 'n77 agent finished', JSON.stringify(finished));
    // the host's cap drops the ended record, and observed_gone takes it out of the page
    for (let i = 0; i < 260; i++) await report('far', { session_id: 'f' + i, kind: 'prompt', cwd: '/srv/gamma', text: 'task ' + i });
    const dropped = await until(() => D.evaluate(({ id, far }) => { const C = window.__canvas, peers = Object.values<ObservedSession>(C.OBS).filter(o => o.host === far); return !C.OBS[id] && peers.length === 256 && peers.some(o => o.sessionId === 'f259'); }, { id: ids.a2, far }), 15000);
    check('N77: a record dropped at the host\'s cap leaves the page', dropped === true, JSON.stringify(await D.evaluate(({ id, far }) => { const C = window.__canvas; return { still: !!C.OBS[id], far: Object.values<ObservedSession>(C.OBS).filter(o => o.host === far).length }; }, { id: ids.a2, far })));
    const busyId = await D.evaluate(far => Object.values<ObservedSession>(window.__canvas.OBS).find(o => o.host === far && o.sessionId === 'f259')!.id, far);
    await D.evaluate((id: string) => window.__canvas.meshOpen(id), busyId);
    const busyRow = await D.locator(`#mesh-list .mesh-row[data-id="${busyId}"]`).elementHandle();
    const eventCount = await D.evaluate((id: string) => window.__canvas.OBS[id].counts.events, busyId);
    await report('far', { session_id: 'f259', kind: 'note', text: 'n77 stable activity update' });
    const updated = await until(() => D.evaluate(({ id, n }) => window.__canvas.OBS[id].counts.events > n, { id: busyId, n: eventCount }), 8000);
    check('N77: a hundreds-row Agents list keeps its selected row DOM through an ordinary activity update',
      !!updated && await D.locator('#mesh-list .mesh-row').count() >= 256 && await busyRow!.evaluate(e => e.isConnected && e === document.querySelector('#mesh-list .mesh-row.on')),
      JSON.stringify({ updated, rows: await D.locator('#mesh-list .mesh-row').count() }));
    await D.evaluate(({ shell, before }: { shell: string; before: { view: string } }) => { const C = window.__canvas; document.querySelector<HTMLInputElement>('#mesh-ended')!.click(); C.setView(before.view || 'canvas'); C.removeNode(shell); }, { shell, before });
    await settled(D);
  } finally {
    try { if (shell) await forgetFixtureSession(shell); } finally { await D.close(); }
  }
});
