import fs from 'node:fs';
import path from 'node:path';
import { H, dpage } from '../daemon.mts';
import { check, section, shot } from '../shared.mts';

await section('What the model had at an entry', async () => {
  const page = await dpage(true, { isolated: true });
  // The test harness owns a private temporary HOME alongside its token files.
  const projects = path.join(path.dirname(H.apiTokenFiles.near), 'home', '.claude', 'projects');
  fs.mkdirSync(projects, { recursive: true });
  const work = fs.mkdtempSync(path.join(path.dirname(H.apiTokenFiles.near), 'context-work-'));
  const bucket = fs.mkdtempSync(path.join(projects, 'context-')), sid = 'context-fixture', root = path.join(bucket, sid + '.jsonl');
  const headers = { Authorization: 'Bearer ' + fs.readFileSync(H.apiTokenFiles.near, 'utf8').trim(), 'Content-Type': 'application/json' };
  const post = (hook: string) => fetch(H.api + '/v1/events', { method: 'POST', headers, body: JSON.stringify({ harness: 'claude',
    payload: { session_id: sid, cwd: work, transcript_path: root, hook_event_name: hook, prompt: 'Now make it red' } }) });
  const rows = [
    { uuid: 'u1', parentUuid: null, type: 'user', cwd: work, message: { role: 'user', content: 'Draw the button' } },
    { uuid: 'i1', parentUuid: 'u1', type: 'attachment', attachment: { type: 'instructions', files: [{ path: work + '/CLAUDE.md', content: '' }] } },
    ...['one', 'two'].map((id, i) => ({ uuid: 'c' + i, parentUuid: i ? 'c0' : 'i1', type: 'assistant', message: { role: 'assistant', id: 'm1', model: 'claude-haiku-4-5',
      content: [{ type: 'tool_use', id, name: 'Bash', input: { command: 'echo ' + id } }], usage: { input_tokens: 2, cache_read_input_tokens: 12000, output_tokens: 90 } } })),
    ...['one', 'two'].map((id, i) => ({ uuid: 'r' + i, parentUuid: 'c' + i, type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: id }] } })),
    { uuid: 'a1', parentUuid: 'r1', type: 'assistant', message: { role: 'assistant', id: 'm2', model: 'claude-haiku-4-5', content: [{ type: 'text', text: 'It is blue.' }],
      usage: { input_tokens: 2, cache_read_input_tokens: 12400, output_tokens: 30 } } },
    { uuid: 'u2', parentUuid: 'a1', type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'Now make it red' }, { type: 'text', text: 'and round' }] } },
  ];
  const box = page.locator('.at-context'), row = (n: number) => page.locator(`.at-row[data-id="${n}"][aria-selected=true]`);
  const observed = () => page.evaluate(sid => Object.values<ObservedSession>(window.__canvas.OBS).find(s => s.sessionId === sid)?.id, sid);
  try {
    const stored = rows.map(r => JSON.stringify(r) + '\n').join('');
    fs.writeFileSync(root, stored);
    await post('UserPromptSubmit');
    await page.waitForFunction(sid => Object.values<ObservedSession>(window.__canvas.OBS).some(s => s.sessionId === sid), sid);
    const id = (await observed())!;
    await page.evaluate(id => window.__canvas.meshOpen(id), id);
    await page.locator(`#mesh-list [data-id="${id}"] .mesh-tree`).click();
    await row(8).waitFor();
    await page.keyboard.press('Shift+C');
    await box.waitFor();
    check('The second part of an own message stands for what was before it too', (await box.textContent())!.includes('before your message #8'), (await box.textContent())!);
    await page.keyboard.press('Escape');
    await page.keyboard.press('k');
    await row(7).waitFor();
    await page.keyboard.press('Shift+C');
    await box.waitFor();
    const said = (await box.textContent())!;
    check('At one of the owner’s messages the box says what the model had before it',
      said.includes('before your message #7') && said.includes('6 entries') && said.includes('12,402 tokens') && said.includes('CLAUDE.md'), said);
    await box.locator('summary').first().click();
    check('It lists the entries that count', await box.locator('ol li').evaluateAll(rows => rows.map(r => (r as HTMLLIElement).value).join()) === '1,2,3,4,5,6');
    for (const theme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme: theme });
      await shot(page, 'session-context-' + theme);
    }
    await page.keyboard.press('Escape');
    await box.waitFor({ state: 'detached' });
    check('Escape closes the box and leaves the session open', await row(7).isVisible());
    // The two calls of the finished step are folded into one line.
    await page.locator('.at-row[data-id="-2"] .at-line').click();
    await page.locator('.at-row[data-id="2"] .at-line').click();
    await row(2).waitFor();
    await page.keyboard.press('Shift+C');
    await box.filter({ hasText: 'after #5, where the round of #2 ends' }).waitFor();
    check('At another entry it goes to the end of the round', (await box.textContent())!.includes('5 entries'));
    await page.keyboard.press('Escape');
    check('Closing it returns to the list', await page.locator('#agent-tree-list').evaluate(e => e === document.activeElement));
    check('The session is only read', fs.readFileSync(root, 'utf8') === stored);
    // One long response, which goes on while its first entries are shown.
    const part = (n: number) => JSON.stringify({ uuid: 'p' + n, parentUuid: n ? 'p' + (n - 1) : 'u2', type: 'assistant',
      message: { role: 'assistant', id: 'm3', model: 'claude-haiku-4-5', content: [{ type: 'text', text: 'Part ' + n }] } }) + '\n';
    fs.appendFileSync(root, Array.from({ length: 300 }, (_, n) => part(n)).join(''));
    await page.keyboard.press('r');
    await page.keyboard.press('Shift+G');
    await row(308).waitFor();
    await page.keyboard.press('Shift+C');
    await box.filter({ hasText: '308 entries' }).waitFor();
    await box.locator('summary').first().click();
    const listed = await box.locator('ol li').count();
    fs.appendFileSync(root, part(300));
    await box.getByRole('button', { name: 'More entries' }).click();
    await box.filter({ hasText: 'went on meanwhile' }).waitFor();
    check('More entries of a round that went on meanwhile are not mixed with the first', await box.locator('ol li').count() === listed, String(listed));
    await page.keyboard.press('Escape');
    // A helper has a row of its own, under the call that started it.
    const helpers = path.join(bucket, sid, 'subagents');
    fs.mkdirSync(helpers, { recursive: true });
    fs.writeFileSync(path.join(helpers, 'agent-alpha.jsonl'), JSON.stringify({ uuid: 'w1', parentUuid: null, isSidechain: true, type: 'user', message: { role: 'user', content: 'Look at the corners' } }) + '\n');
    fs.appendFileSync(root, [
      { uuid: 'h1', parentUuid: 'p300', type: 'assistant', message: { role: 'assistant', id: 'm4', model: 'claude-haiku-4-5', content: [{ type: 'tool_use', id: 'help', name: 'Agent', input: { description: 'Look at the corners', prompt: 'Look' } }] } },
      { uuid: 'h2', parentUuid: 'h1', type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'help', content: 'Round' }] }, toolUseResult: { agentId: 'alpha' } },
    ].map(r => JSON.stringify(r) + '\n').join(''));
    await page.keyboard.press('r');
    await page.locator('.at-row[data-kind=agent]').waitFor();
    await page.keyboard.press('Shift+G');
    await page.locator('.at-row[data-kind=agent][aria-selected=true]').waitFor();
    await page.keyboard.press('Shift+C');
    await box.waitFor();
    check('At a helper it stands for the call that started it', (await box.textContent())!.includes('after #311, where the round of #310 ends'), (await box.textContent())!);
    await page.keyboard.press('Escape');
  } finally {
    await page.close(); await post('SessionEnd'); fs.rmSync(bucket, { recursive: true, force: true }); fs.rmSync(work, { recursive: true, force: true });
  }
});
