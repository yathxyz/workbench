import fs from 'node:fs';
import path from 'node:path';
import { H, dpage } from '../daemon.mts';
import { check, section, shot } from '../shared.mts';

await section('Thinking does not break up the finished calls', async () => {
  const page = await dpage(true, { isolated: true });
  // The test harness owns a private temporary HOME alongside its token files.
  const projects = path.join(path.dirname(H.apiTokenFiles.near), 'home', '.claude', 'projects');
  fs.mkdirSync(projects, { recursive: true });
  const bucket = fs.mkdtempSync(path.join(projects, 'thoughts-')), sid = 'thoughts-fixture', root = path.join(bucket, sid + '.jsonl');
  const headers = { Authorization: 'Bearer ' + fs.readFileSync(H.apiTokenFiles.near, 'utf8').trim(), 'Content-Type': 'application/json' };
  const post = (hook: string) => fetch(H.api + '/v1/events', { method: 'POST', headers, body: JSON.stringify({ harness: 'claude',
    payload: { session_id: sid, transcript_path: root, hook_event_name: hook, prompt: 'Paint the fence' } }) });
  const said = (id: string, ...content: unknown[]) => ({ type: 'assistant', message: { id, role: 'assistant', content } });
  const thought = (thinking: string) => ({ type: 'thinking', thinking, signature: '' }), text = (text: string) => ({ type: 'text', text });
  const run = (id: string) => ({ type: 'tool_use', id, name: 'Bash', input: { command: 'echo ' + id } });
  const result = (id: string) => ({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: id }] } });
  const rows = () => page.locator('#agent-tree-list .at-row').evaluateAll(rows => rows.map(r => Number((r as HTMLElement).dataset.id)).join());
  const point = (n: number) => page.locator(`.at-row[data-id="${n}"][aria-selected=true]`).waitFor();
  try {
    fs.writeFileSync(root, [
      { type: 'user', message: { role: 'user', content: 'Paint the fence' } },
      said('s1', thought('Which colour is it now?')), said('s1', run('look')), result('look'),
      said('s2', thought('Green would suit the garden.')), said('s2', run('paint')), result('paint'),
      said('s3', thought('That is all.')), said('s3', text('The fence is green.')),
      { type: 'user', message: { role: 'user', content: 'Thanks' } }, said('s4', text('Gladly.')),
    ].map(r => JSON.stringify(r) + '\n').join(''));
    await post('UserPromptSubmit');
    await page.waitForFunction(sid => Object.values<ObservedSession>(window.__canvas.OBS).some(s => s.sessionId === sid), sid);
    const id = await page.evaluate(sid => Object.values<ObservedSession>(window.__canvas.OBS).find(s => s.sessionId === sid)!.id, sid);
    await page.evaluate(id => window.__canvas.meshOpen(id), id);
    await page.locator(`#mesh-list [data-id="${id}"] .mesh-tree`).click();
    await point(11);
    const fold = page.locator('.at-row[data-id="-2"]');
    check('Calls with thinking between them share one line, and thinking before an answer keeps its row',
      await rows() === '1,-2,8,9,10,11' && !!(await fold.textContent())?.includes('Ran 2 commands'), await rows());
    await fold.locator('.at-chevron').click();
    await page.locator('.at-row[data-id="5"]').waitFor();
    check('The opened line shows each thought before its call', await rows() === '1,-2,2,3,5,6,8,9,10,11', await rows());
    await shot(page, 'session-thoughts');
    await fold.locator('.at-chevron').click();
    await page.locator('.at-row[data-id="5"]').waitFor({ state: 'detached' });
    check('Closing the line hides them again', await rows() === '1,-2,8,9,10,11', await rows());
    await page.keyboard.press('/'); await page.keyboard.type('suit the garden');
    await point(5);
    check('A search opens the line to the thought that it finds', await fold.getAttribute('aria-expanded') === 'true');
  } finally {
    await page.close(); await post('SessionEnd'); fs.rmSync(bucket, { recursive: true, force: true });
  }
});
