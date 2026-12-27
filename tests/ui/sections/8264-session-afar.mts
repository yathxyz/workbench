import fs from 'node:fs';
import path from 'node:path';
import { H, dpage } from '../daemon.mts';
import { check, section, shot } from '../shared.mts';

await section('The history of a session on another host', async () => {
  const page = await dpage(true, { isolated: true });
  // The harness reads the far host's sessions below this folder, with this build's own sender.
  const far = path.join(path.dirname(H.apiTokenFiles.near), 'far'), away = path.join(far, 'away');
  const projects = path.join(far, 'home', '.claude', 'projects');
  fs.mkdirSync(projects, { recursive: true });
  const bucket = fs.mkdtempSync(path.join(projects, 'afar-')), sid = path.basename(bucket);
  const root = path.join(bucket, sid + '.jsonl'), helpers = path.join(bucket, sid, 'subagents');
  const headers = { Authorization: 'Bearer ' + fs.readFileSync(H.apiTokenFiles.far, 'utf8').trim(), 'Content-Type': 'application/json' };
  const post = (hook: string) => fetch(H.api + '/v1/events', { method: 'POST', headers, body: JSON.stringify({ harness: 'claude',
    payload: { session_id: sid, transcript_path: root, hook_event_name: hook, prompt: 'Water the beds' } }) });
  const message = (role: string, content: unknown, extra = {}) => ({ type: role, message: { role, content }, ...extra });
  const append = (file: string, ...records: unknown[]) => fs.appendFileSync(file, records.map(r => JSON.stringify(r) + '\n').join(''));
  const list = page.locator('#agent-tree-list'), notice = page.locator('#agent-tree .at-notice');
  const row = (text: string) => list.locator('.at-row', { hasText: text });
  const point = (n: number) => page.locator(`.at-row[data-id="${n}"][aria-selected=true]`).waitFor();
  try {
    fs.mkdirSync(helpers, { recursive: true });
    append(root, message('user', 'Water the beds'),
      message('assistant', [{ type: 'tool_use', id: 'look', name: 'Agent', input: { description: 'Look at the roses', prompt: 'Are they dry?' } }]),
      message('user', [{ type: 'tool_result', tool_use_id: 'look', content: 'They are dry.' }], { toolUseResult: { agentId: 'rose' } }),
      message('assistant', 'The roses need water.'));
    append(path.join(helpers, 'agent-rose.jsonl'), message('user', 'Are they dry?'), message('assistant', 'The soil is dry to the root.'));
    fs.writeFileSync(path.join(helpers, 'agent-rose.meta.json'), JSON.stringify({ toolUseId: 'look', agentType: 'scout', description: 'Look at the roses' }));
    await post('UserPromptSubmit');
    await page.waitForFunction(sid => Object.values<ObservedSession>(window.__canvas.OBS).some(s => s.sessionId === sid), sid);
    const { id, host } = await page.evaluate(sid => Object.values<ObservedSession>(window.__canvas.OBS).find(s => s.sessionId === sid)!, sid);
    await page.evaluate(id => window.__canvas.meshOpen(id), id);
    await page.locator(`#mesh-list [data-id="${id}"] .mesh-tree`).click();
    await row('The roses need water.').waitFor();
    const helper = list.locator('.at-row[data-kind=agent]');
    check('The history of a session on another host opens with its helper', host === H.apiHosts.far
      && !!(await helper.textContent())?.includes('Look at the roses'), await list.textContent());
    await helper.click();
    await row('The soil is dry to the root.').waitFor();
    check('Its helper opens there with its own entries', await row('The roses need water.').count() === 0);
    await page.locator('#agent-tree [data-command=wb-agent-tree-back]').click();
    await row('The roses need water.').waitFor();

    append(root, message('assistant', 'The can is full.'));
    await row('The can is full.').waitFor();
    check('A line that is added there appears', await notice.textContent() === '', await notice.textContent());

    await page.locator('#agent-tree [data-command=wb-agent-tree-first]').click(); await point(1);
    // Its machine goes away, and the connection with it.
    fs.writeFileSync(away, '');
    process.kill(Number(fs.readFileSync(path.join(far, 'sender'), 'utf8')), 'SIGKILL');
    await notice.filter({ hasText: 'Its machine cannot be reached. Showing what was read before.' }).waitFor();
    append(root, message('assistant', 'The roses are watered.'));
    check('While its machine cannot be reached, what was read before stays', await row('The can is full.').count() === 1
      && await row('The roses are watered.').count() === 0 && await helper.count() === 1, await list.textContent());
    await shot(page, 'session-afar');

    fs.rmSync(away);
    await row('The roses are watered.').waitFor();
    await notice.waitFor({ state: 'hidden' });
    await point(1);
    check('When its machine is back the notice goes, and the place stays', await row('The can is full.').count() === 1);
  } finally {
    await page.close(); await post('SessionEnd');
    fs.rmSync(away, { force: true }); fs.rmSync(bucket, { recursive: true, force: true });
  }
});
