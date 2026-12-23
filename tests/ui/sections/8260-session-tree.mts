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
  const post = (hook: string, agent_id?: string) => fetch(H.api + '/v1/events', {
    method: 'POST', headers: { ...token('near'), 'Content-Type': 'application/json' },
    body: JSON.stringify({ harness: 'claude', payload: { session_id: sid, transcript_path: root, hook_event_name: hook, agent_id, prompt: 'Review the patch' } }),
  });
  const message = (role: string, content: unknown, extra = {}) => ({ type: role, message: { role, content }, ...extra });
  const call = (name: string, id: string, input = {}) => message('assistant', [{ type: 'tool_use', name, id, input }]);
  const result = (tool_use_id: string, content: string, is_error = false, extra = {}) =>
    message('user', [{ type: 'tool_result', tool_use_id, content, is_error }], extra);
  const spawn = (agentId: string) => [call('Agent', 'child'), result('child', 'Started', false, { toolUseResult: { agentId } })];
  const append = (file: string, ...records: unknown[]) => fs.appendFileSync(file, records.map(x => JSON.stringify(x) + '\n').join(''));
  const row = (n: number) => `.at-row[data-id="${n}"]`;
  const point = (n: number) => page.locator(row(n) + '[aria-selected=true]').waitFor({ timeout: 6000 });
  const press = async (...keys: string[]) => { for (const key of keys) await page.keyboard.press(key); };
  try {
    fs.mkdirSync(children, { recursive: true });
    append(root, message('user', 'Old question'), message('assistant', 'Old answer'), message('user', 'Review the patch', { uuid: 'review' }),
      call('Edit', 'edit', { file_path: 'config.toml' }), result('edit', 'Read-only file', true),
      call('Bash', 'shell', { command: 'printf test' }), result('shell', 'literal <button>\n' + 'x'.repeat(540) + ' end of output'),
      ...spawn('alpha'), call('AskUserQuestion', 'ask', { questions: ['Keep this change?'] }), message('assistant', 'Current answer'));
    // Beta is a foreground worker that still runs: only its metadata names the call.
    append(path.join(children, 'agent-alpha.jsonl'), message('user', 'Check the config', { isSidechain: true, parentUuid: null }), call('Agent', 'running'));
    fs.writeFileSync(path.join(children, 'agent-beta.meta.json'), JSON.stringify({ toolUseId: 'running' }));
    append(path.join(children, 'agent-beta.jsonl'), message('assistant', 'Leaf worker answer'));
    await post('UserPromptSubmit'); await post('SubagentStart', 'alpha');
    await page.waitForFunction(sid => Object.values<ObservedSession>(window.__canvas.OBS).some(s => s.sessionId === sid && !s.parent), sid);
    const id = await page.evaluate(sid => Object.values<ObservedSession>(window.__canvas.OBS).find(s => s.sessionId === sid && !s.parent)!.id, sid);
    const uri = H.api + '/v1/observed/' + id + '/tree';
    const read = await fetch(uri, { headers: token('near') }), forbidden = await fetch(uri, { headers: token('far') });
    const tree = await read.json();
    if (tree.total !== 12) throw new Error('Expected the complete local history: ' + JSON.stringify(tree));
    check('Tree requires read scope, reports the error and the open question on their turn', read.ok && forbidden.status === 403 &&
      tree.nodes[2].errors === 1 && tree.nodes[2].open === 1 && tree.nodes[9].kind === 'agent', tree);
    const body = await (await fetch(uri + '?body=7&revision=' + encodeURIComponent(tree.revision), { headers: token('near') })).json();
    check('Body uses the separate read query and returns literal output', body.text?.endsWith(' end of output') && body.next === null);
    await page.evaluate(id => window.__canvas.meshOpen(id), id);
    await page.locator(`#mesh-list [data-id="${id}"] .mesh-tree`).click();
    await point(12);
    check('Opens at the end with earlier turns and successful tools folded',
      await page.locator(row(1)).getAttribute('aria-expanded') === 'false' && await page.locator(row(6)).getAttribute('aria-expanded') === 'false'
      && await page.locator(row(3)).isVisible() && await page.locator(row(7)).isHidden());
    await shot(page, 'session-tree');
    await press('g', 'g'); await point(1);
    await press(']', 'q'); await point(3);
    await press(']', 'd'); await point(4);
    await press(']', 'e'); await point(5);
    await press('h'); await point(4);
    await press('j'); await point(5);
    await press('k'); await point(4);
    await press(']', 'm'); await point(12);
    await press('[', 'e'); await point(5);
    await press('j'); await point(6);
    await press('l', 'j'); await point(7);
    await press('Tab'); await page.locator('.at-body').filter({ hasText: 'end of output' }).waitFor();
    check('Tool output is text, never an action', await page.locator('.at-body button').filter({ hasText: 'end of output' }).count() === 0 &&
      (await page.locator('.at-body').first().textContent())?.includes('literal <button>'));
    await press('Tab');
    await press('G'); await point(12);
    await press('k', 'k'); await point(10);
    await press('Enter'); await page.getByText('Check the config', { exact: false }).first().waitFor();
    check('A worker’s task is not shown as the owner’s words', await page.locator(row(1)).textContent().then(s => s?.includes('Task from the parent agent')));
    await point(3); await press('Enter');
    await page.locator('#agent-tree-list').filter({ hasText: 'Leaf worker answer' }).waitFor();
    await press('b'); await point(3); await press('b'); await point(10);
    check('Enter reaches a worker that still runs, and Back crosses two levels to the same call site', await page.locator(row(10)).textContent().then(s => s?.includes('alpha')));
    const top = () => page.locator('#agent-tree-list').evaluate(e => e.scrollTop);
    const before = await top();
    append(root, ...Array.from({ length: 12 }, (_, i) => message('assistant', 'Update ' + i)));
    await page.locator('#agent-tree-new').filter({ hasText: '12 new' }).waitFor({ timeout: 12000 });
    await point(10);
    check('An append does not move the reader', await top() === before);
    await press('f'); await point(24);
    append(root, message('assistant', 'Followed answer'));
    await page.locator(row(25) + '[aria-selected=true]').waitFor({ timeout: 12000 });
    check('Follow advances to the new end', (await page.locator(row(25)).textContent())?.includes('Followed answer'));
    const phone = await state.browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true, serviceWorkers: 'block' });
    try {
      const link = (node: string) => ORIGIN + '/#' + new URLSearchParams({ 'agent-tree': id, node });
      await phone.goto(link(tree.nodes[9].key));
      await phone.locator(row(10) + '[aria-selected=true]').waitFor();
      await shot(phone, 'session-tree-phone');
      await phone.locator(row(10) + ' .at-line').tap();
      await phone.locator('#agent-tree-list').filter({ hasText: 'Check the config' }).waitFor();
      await phone.locator('#agent-tree [data-command=wb-agent-tree-back]').first().tap();
      await phone.locator(row(10) + '[aria-selected=true]').waitFor();
      check('A cold phone link opens the named worker reference and touch Back restores it',
        await phone.locator('#agent-tree').evaluate(e => e.getBoundingClientRect().right <= innerWidth + 1));
      await phone.goto(link('gone.0'));
      await phone.locator('.at-notice').filter({ hasText: 'The linked entry is not in this transcript' }).waitFor();
      check('A link to an entry that is gone says so and shows the end', await phone.locator(row(25) + '[aria-selected=true]').isVisible());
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
  } finally {
    await page.close(); await post('SessionEnd'); fs.rmSync(bucket, { recursive: true, force: true });
  }
});
