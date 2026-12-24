import fs from 'node:fs';
import path from 'node:path';
import { H, ORIGIN, dpage } from '../daemon.mts';
import { check, section, shot, state } from '../shared.mts';

await section('Read the exact observed worker, without attaching', async () => {
  const page = await dpage(true, { isolated: true });
  const sid = 'tree-fixture', bucket = fs.mkdtempSync(path.join(makeProjects(), 'tree-'));
  function makeProjects() {
    // The test harness owns a private temporary HOME alongside its token files.
    const projects = path.join(path.dirname(H.apiTokenFiles.near), 'home', '.claude', 'projects');
    fs.mkdirSync(projects, { recursive: true });
    return projects;
  }
  const root = path.join(bucket, sid + '.jsonl'), children = path.join(bucket, sid, 'subagents');
  const token = (who: 'near' | 'far') => ({ Authorization: 'Bearer ' + fs.readFileSync(H.apiTokenFiles[who], 'utf8').trim() });
  const post = (hook: string, agent_id?: string, extra = {}) => fetch(H.api + '/v1/events', {
    method: 'POST', headers: { ...token('near'), 'Content-Type': 'application/json' },
    body: JSON.stringify({ harness: 'claude', payload: { session_id: sid, transcript_path: root, hook_event_name: hook, agent_id, prompt: 'Review the patch', ...extra } }),
  });
  const message = (role: string, content: unknown, extra = {}) => ({ type: role, message: { role, content }, ...extra });
  const said = (step: string, ...content: unknown[]) => ({ type: 'assistant', message: { id: step, role: 'assistant', content } });
  const text = (text: string) => ({ type: 'text', text });
  const tool = (name: string, id: string, input = {}) => ({ type: 'tool_use', name, id, input });
  const result = (tool_use_id: string, content: string, is_error = false, extra = {}) =>
    message('user', [{ type: 'tool_result', tool_use_id, content, is_error }], extra);
  const append = (file: string, ...records: unknown[]) => fs.appendFileSync(file, records.map(x => JSON.stringify(x) + '\n').join(''));
  const row = (n: number) => `.at-row[data-id="${n}"]`, helper = '.at-row[data-kind=agent]';
  const point = (n: number | string) => page.locator((typeof n === 'string' ? n : row(n)) + '[aria-selected=true]').waitFor({ timeout: 6000 });
  const press = async (...keys: string[]) => { for (const key of keys) await page.keyboard.press(key); };
  try {
    fs.mkdirSync(children, { recursive: true });
    append(root, message('user', 'Old question'), message('assistant', 'Old answer'), message('user', 'Review the patch', { uuid: 'review' }),
      said('s1', text('First I read it.')), said('s1', tool('Read', 'read', { file_path: 'config.toml' })),
      said('s1', tool('Grep', 'grep', { pattern: 'port' })), said('s1', tool('Edit', 'edit', { file_path: 'config.toml' })),
      result('read', 'port = 1'), result('grep', 'one match'), result('edit', 'Read-only file', true),
      said('s2', tool('Bash', 'shell', { command: 'printf test' })), result('shell', 'literal <button>\n' + 'x'.repeat(540) + ' end of output'),
      said('s3', tool('Bash', 'notes', { command: 'cat notes.txt', description: 'Read the notes' })), result('notes', 'none'),
      said('s4', tool('Agent', 'child', { description: 'Check the config', prompt: 'Check it' })), result('child', 'Started', false, { toolUseResult: { agentId: 'alpha' } }),
      said('s5', tool('AskUserQuestion', 'ask', { questions: [{ question: 'Keep this change?' }] })), said('s6', text('Current answer')));
    // Beta is a foreground worker that still runs: only its metadata names the call.
    append(path.join(children, 'agent-alpha.jsonl'), message('user', 'Check the config', { isSidechain: true, parentUuid: null }), said('w1', tool('Agent', 'running')));
    fs.writeFileSync(path.join(children, 'agent-alpha.meta.json'), JSON.stringify({ toolUseId: 'child', agentType: 'reviewer', description: 'Check the config' }));
    fs.writeFileSync(path.join(children, 'agent-beta.meta.json'), JSON.stringify({ toolUseId: 'running', parentAgentId: 'alpha' }));
    append(path.join(children, 'agent-beta.jsonl'), message('assistant', 'Leaf worker answer'));
    await post('UserPromptSubmit'); await post('SubagentStart', 'alpha');
    await page.waitForFunction(sid => Object.values<ObservedSession>(window.__canvas.OBS).some(s => s.sessionId === sid && !s.parent), sid);
    const id = await page.evaluate(sid => Object.values<ObservedSession>(window.__canvas.OBS).find(s => s.sessionId === sid && !s.parent)!.id, sid);
    const uri = H.api + '/v1/observed/' + id + '/tree';
    const read = await fetch(uri, { headers: token('near') }), forbidden = await fetch(uri, { headers: token('far') });
    const tree = await read.json();
    if (tree.total !== 18) throw new Error('Expected the complete local history: ' + JSON.stringify(tree));
    check('Tree requires read scope, reports the error and the open question on their turn', read.ok && forbidden.status === 403 &&
      tree.nodes[2].errors === 1 && tree.nodes[2].open === 1 && tree.ancestors.some((n: JsonObject) => n.kind === 'agent' && n.parent === 15), tree);
    check('Rows say their step and what a call does', [4, 5, 6, 7].every(n => tree.nodes[n - 1].step === 4) && tree.nodes[10].step === 11
      && ['read', 'search', 'edit', 'run', 'read', 'helper'].join() === [5, 6, 7, 11, 13, 15].map(n => tree.nodes[n - 1].does).join(), tree.nodes);
    const body = await (await fetch(uri + '?body=12&revision=' + encodeURIComponent(tree.revision), { headers: token('near') })).json();
    check('Body uses the separate read query and returns literal output', body.text?.endsWith(' end of output') && body.next === null);
    await page.evaluate(id => window.__canvas.meshOpen(id), id);
    await post('PreToolUse', 'alpha', { agent_type: 'reviewer', tool_name: 'Bash', tool_input: { command: 'make', description: 'Building the page' } });
    const helperRow = page.locator('#mesh-list .mesh-row', { has: page.locator('.mesh-doing', { hasText: 'Building the page' }) });
    await helperRow.waitFor();
    check('A running helper is listed by what it was started for and says what it does now', await helperRow.locator('b').textContent() === 'Check the config'
      && !!(await helperRow.locator('.mesh-harness').textContent())?.includes('reviewer'), await helperRow.textContent());
    const number = await page.locator(`#mesh-list [data-id="${id}"] .num`).textContent();
    check('A worker has the number of its session with a letter', /^\d+$/.test(number || '') && await helperRow.locator('.num').textContent() === number + 'a'
      && await helperRow.locator('.num').getAttribute('title') === number + ' Alpha', number);
    // A hub session made up here, whose number went to another agent in it.
    const own = await page.evaluate(id => {
      const C = window.__canvas, o = C.OBS[id], sid = 'tree-hub', was = o.wbSession;
      C.SESS[sid] = { sid, kind: 'acp', host: o.host, state: 'idle', alive: true, number: '999', spoken: '999' };
      try { o.wbSession = sid; const r = C.meshFlat().find((r: { id: string }) => r.id === id); return [r.sess.number, r.number, r.spoken]; }
      finally { o.wbSession = was; delete C.SESS[sid]; }
    }, id);
    check('A reported session shows its own number, not that of the hub session it runs in', own.join() === ['999', number, number].join(), own);
    await shot(page, 'agent-titles');
    await page.locator(`#mesh-list [data-id="${id}"] .mesh-tree`).click();
    await point(18);
    const list = page.locator('#agent-tree-list'), fold = page.locator(row(-5));
    check('Finished steps are one line that says what they did, and only what failed stays in sight',
      (await fold.textContent())?.includes('Edited 1 file, ran 1 command, read files 2 times, searched once') && (await fold.textContent())?.includes('in 3 steps')
      && (await fold.textContent())?.includes('1 failed') && await fold.getAttribute('aria-expanded') === 'false'
      && (await page.locator(row(7)).textContent())?.includes('Read-only file') && await page.locator(row(5)).count() === 0, await list.textContent());
    check('A helper is shown by its name', (await page.locator(helper).textContent())?.includes('Check the config'));
    await shot(page, 'session-tree');
    await press('g', 'g'); await point(1);
    await press(']', 'q'); await point(3);
    await press(']', 'e'); await point(7);
    check('A jump to what is already in sight opens nothing', await fold.getAttribute('aria-expanded') === 'false');
    await press('k'); await point(-5); await press('k'); await point(4); await press('h'); await point(3);
    await press('Tab'); await page.locator(row(4)).waitFor({ state: 'detached' }); await press('Tab'); await page.locator(row(4)).waitFor();
    await press(']', 'm'); await point(18);
    await press('[', 'e'); await point(7);

    const find = page.locator('#at-find'), hits = page.locator('.at-hit');
    await press('/'); await page.keyboard.type('ltrl bttn');
    await hits.first().filter({ hasText: 'literal <button>' }).waitFor();
    await point(11);
    check('A search shows the hit in its place, with its fold and its output open', await fold.getAttribute('aria-expanded') === 'true'
      && await hits.first().locator('mark').count() > 0 && (await list.textContent())?.includes('end of output'));
    await press('Escape'); await point(7);
    check('Escape returns to where the reader was', await fold.getAttribute('aria-expanded') === 'false' && await find.inputValue() === '' && await hits.count() === 0);
    await press('/'); await page.keyboard.type('config'); await hits.nth(1).waitFor(); await press('ArrowDown', 'Control+p', 'Escape');
    await press('k'); await point(-5); await press('Tab'); await page.locator(row(13)).waitFor();
    const starts = await list.locator('.at-row[data-level="2"]').evaluateAll(rows => rows.map(r => [Number((r as HTMLElement).dataset.id), r.classList.contains('at-start')]));
    check('An open fold keeps the calls of one step together', JSON.stringify(starts) === '[[5,true],[6,false],[7,false],[11,true],[13,true]]', starts);
    await press('j', 'j', 'j', 'j'); await point(11);
    const open = page.locator(row(11) + ' .at-detail');
    await press('Tab'); await open.filter({ hasText: 'end of output' }).waitFor();
    check('A call opens to its input and output as text, never an action', await open.locator('button').count() === 0 &&
      (await open.textContent())?.includes('printf test') && (await open.textContent())?.includes('literal <button>'));
    await press('J'); await open.filter({ hasText: '"tool_use_id":"shell"' }).waitFor();
    const lines = (await open.locator('pre').textContent())!.trim().split('\n');
    check('The stored records of a call are shown exactly', lines.join('\n') === fs.readFileSync(root, 'utf8').split('\n').filter(l => /"shell"/.test(l)).join('\n'), lines);
    await press('J'); await open.waitFor({ state: 'detached' });

    await page.locator(helper + ' .at-card').click();
    await page.locator('#agent-tree strong').filter({ hasText: 'Check the config' }).waitFor();
    check('A worker’s task is not shown as the owner’s words', await page.locator(row(1)).textContent().then(s => s?.includes('Task from the parent agent')));
    await press('G', 'k'); await point(1); await press('j'); await point(helper); await press('Enter');
    await list.filter({ hasText: 'Leaf worker answer' }).waitFor();
    check('The way down is shown by name', (await page.locator('.at-trail').textContent())?.includes('Check the config'));
    await press('b'); await point(helper); await press('b');
    // Each level has such a row, so only its text says that Back has arrived.
    const outer = page.locator(helper + '[aria-selected=true]').filter({ hasText: 'Check the config' });
    check('Enter reaches a worker that still runs, and Back crosses two levels to the same call site', await outer.waitFor({ timeout: 6000 }).then(() => true, () => false));
    const top = () => page.locator('#agent-tree-list').evaluate(e => e.scrollTop);
    const before = await top();
    append(root, ...Array.from({ length: 12 }, (_, i) => message('assistant', 'Update ' + i)));
    await page.locator('#agent-tree-new').filter({ hasText: '12 new' }).waitFor({ timeout: 12000 });
    await point(helper);
    check('An append does not move the reader, his folds or his point', await top() === before && await fold.getAttribute('aria-expanded') === 'true');
    await press('f'); await point(30);
    append(root, message('assistant', 'Followed answer'));
    await page.locator(row(31) + '[aria-selected=true]').waitFor({ timeout: 12000 });
    check('Follow advances to the new end', (await page.locator(row(31)).textContent())?.includes('Followed answer'));
    const phone = await state.browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true, serviceWorkers: 'block' });
    try {
      const link = (node: string) => ORIGIN + '/#' + new URLSearchParams({ 'agent-tree': id, node });
      await phone.goto(link(tree.ancestors.find((n: JsonObject) => n.kind === 'agent').key));
      await phone.locator(helper + '[aria-selected=true]').waitFor();
      await shot(phone, 'session-tree-phone');
      await phone.locator(helper + ' .at-line').tap();
      await phone.locator('#agent-tree-list').filter({ hasText: 'Check the config' }).waitFor();
      await phone.locator('#agent-tree [data-command=wb-agent-tree-back]').first().tap();
      await phone.locator(helper + '[aria-selected=true]').waitFor();
      check('A cold phone link opens the named worker reference and touch Back restores it',
        await phone.locator('#agent-tree').evaluate(e => e.getBoundingClientRect().right <= innerWidth + 1));
      await phone.goto(link('gone.0'));
      await phone.locator('.at-notice').filter({ hasText: 'The linked entry is not in this transcript' }).waitFor();
      check('A link to an entry that is gone says so and shows the end', await phone.locator(row(31) + '[aria-selected=true]').isVisible());
      const spoken = (said: string) => phone.goto(ORIGIN + '/#' + new URLSearchParams({ 'agent-tree': said }));
      await spoken(number + ' Alfa');
      await phone.locator('#agent-tree strong').filter({ hasText: 'Check the config' }).waitFor();
      check('A session is addressed by its number as one says it', await phone.locator('#agent-tree .at-header .num').textContent() === number + 'a');
      await spoken(number + ' zulu');
      await phone.locator('.at-notice').filter({ hasText: `No such session: ${number}z.` }).waitFor();
      check('A number that names nothing opens nothing', await phone.locator('.at-row').count() === 0);
    } finally { await phone.close(); }
    await press('g', 'g'); await point(1); await press(']', 'q'); await point(3);
    const note = page.locator('.at-notice'), polls = (url: URL) => url.pathname.endsWith('/tree') && url.searchParams.has('since');
    await page.route(polls, route => route.fulfill({ status: 503 }));
    await note.filter({ hasText: /\S/ }).waitFor({ timeout: 12000 });
    await page.unroute(polls);
    await note.filter({ hasNotText: /\S/ }).waitFor({ state: 'attached', timeout: 12000 });
    check('A failed update is reported until the next one succeeds', await page.locator(row(3) + '[aria-selected=true]').isVisible());
    fs.writeFileSync(root + '.new', JSON.stringify(message('user', 'Earlier question')) + '\n' + fs.readFileSync(root, 'utf8'));
    fs.renameSync(root + '.new', root);
    await page.locator(row(4) + '[aria-selected=true]').waitFor({ timeout: 12000 });
    check('A replaced transcript keeps the reader on the same entry at its new position',
      (await page.locator(row(4)).textContent())?.includes('Review the patch') && !(await note.textContent())?.includes('is gone'));
    await press('b'); await page.locator('#mesh-list').waitFor();
    await press('/'); await page.keyboard.type('chkcfg');
    await page.locator('.pi.sel').filter({ hasText: 'Check the config' }).waitFor(); await press('Enter');
    await page.locator('#agent-tree strong').filter({ hasText: 'Check the config' }).waitFor();
    check('An agent at any depth is found from the Agents view', true);
    await press('b'); await page.locator('#mesh-list').waitFor();
    await press('/'); await page.keyboard.type(number + ' bravo');
    await page.locator('#pal-list').filter({ hasText: `No such session: ${number}b.` }).waitFor();
    await press('Control+a'); await page.keyboard.type(number + ' alpha');
    await page.locator('.pi.sel').filter({ hasText: 'Check the config' }).waitFor();
    check('The finder takes a spoken number for that agent alone', await page.locator('#pal-list .pi').count() === 1);
    await press('Enter'); await page.locator('#agent-tree strong').filter({ hasText: 'Check the config' }).waitFor();
    const running = page.locator('#agent-tree .at-status [data-state=running]');
    await running.waitFor();
    // Its last record has been read by now, so that no new one brings the news.
    await page.waitForResponse(r => r.url().includes('since='));
    await post('SubagentStop', 'alpha');
    await running.waitFor({ state: 'detached', timeout: 12000 });
    check('An open tree says that its agent has ended without a new record', true);
  } finally {
    await page.close(); await post('SessionEnd'); fs.rmSync(bucket, { recursive: true, force: true });
  }
});
