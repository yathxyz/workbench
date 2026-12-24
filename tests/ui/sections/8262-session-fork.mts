import fs from 'node:fs';
import path from 'node:path';
import { H, dpage } from '../daemon.mts';
import { check, section, shot, until } from '../shared.mts';

await section('Fork an observed session from an entry', async () => {
  const page = await dpage(true, { isolated: true });
  // The test harness owns a private temporary HOME alongside its token files.
  const projects = path.join(path.dirname(H.apiTokenFiles.near), 'home', '.claude', 'projects');
  fs.mkdirSync(projects, { recursive: true });
  const work = fs.mkdtempSync(path.join(path.dirname(H.apiTokenFiles.near), 'fork-work-'));
  const bucket = fs.mkdtempSync(path.join(projects, 'fork-')), sid = 'fork-fixture', root = path.join(bucket, sid + '.jsonl');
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
    { uuid: 'u2', parentUuid: 'a1', type: 'user', message: { role: 'user', content: 'Now make it red' } },
  ];
  const box = page.locator('.at-fork'), row = (n: number) => page.locator(`.at-row[data-id="${n}"][aria-selected=true]`);
  const observed = () => page.evaluate(sid => Object.values<ObservedSession>(window.__canvas.OBS).find(s => s.sessionId === sid)?.id, sid);
  try {
    const stored = rows.map(r => JSON.stringify(r) + '\n').join('');
    fs.writeFileSync(root, stored);
    await post('UserPromptSubmit');
    await page.waitForFunction(sid => Object.values<ObservedSession>(window.__canvas.OBS).some(s => s.sessionId === sid), sid);
    const id = (await observed())!;
    await page.evaluate(id => window.__canvas.meshOpen(id), id);
    await page.locator(`#mesh-list [data-id="${id}"] .mesh-tree`).click();
    await row(7).waitFor();
    await page.keyboard.press('Shift+F');
    await box.waitFor();
    const text = box.locator('textarea');
    check('One of the owner’s messages is an editable draft of what goes on from before it',
      await text.inputValue() === 'Now make it red' && (await box.textContent())!.includes('before your message #7') &&
      await text.evaluate(e => e === document.activeElement));
    const said = (await box.textContent())!;
    check('The box says what the model has there, and that files are not rewound',
      said.includes('6 entries') && said.includes('12,402 tokens') && said.includes('CLAUDE.md') && said.includes('Files are not rewound') && said.includes('It runs in ' + work), said);
    await text.fill('Now make it green');
    for (const theme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme: theme });
      await shot(page, 'session-fork-' + theme);
    }
    await page.keyboard.press('Escape');
    await box.waitFor({ state: 'detached' });
    await page.keyboard.press('Shift+F');
    check('What was written is kept when the box is closed', await text.inputValue() === 'Now make it green');
    await page.keyboard.press('Escape');
    // The two calls of the finished step are folded into one line.
    await page.locator('.at-row[data-id="-2"] .at-line').click();
    await page.locator('.at-row[data-id="2"] .at-line').click();
    await row(2).waitFor();
    await page.keyboard.press('Shift+F');
    await box.filter({ hasText: 'where the round of #2 ends' }).waitFor();
    check('Another entry goes on after the whole round, with an empty draft',
      (await box.textContent())!.includes('after #5') && await text.inputValue() === '');
    await page.locator('.at-row[data-id="7"] .at-line').click();
    await page.keyboard.press('Shift+F');
    await box.filter({ hasText: 'before your message #7' }).waitFor();
    // The answer to the first is lost on its way: the fork is there, and is not made again,
    // also after another text that never arrived.
    let lost = 0;
    await page.route('**/fork', async route => { if (++lost > 2) return route.continue(); if (lost === 1) await route.fetch(); await route.abort(); });
    await text.press('Control+Enter');
    await box.filter({ hasText: 'does not start it twice' }).waitFor();
    await text.fill('Now make it yellow');
    await text.press('Control+Enter');
    await until(() => lost === 2 && box.getByRole('button', { name: 'Start the fork' }).isEnabled(), 10000);
    await text.fill('Now make it green');
    await text.press('Control+Enter');
    await page.locator('#mesh-detail .mesh-info').filter({ hasText: 'forked from' }).waitFor({ state: 'attached' });
    const forks = await page.evaluate(id => Object.values<ObservedSession>(window.__canvas.OBS).filter(s => s.forkedFrom?.observed === id), id);
    check('Sending opens the one new session, which knows the entry it came from',
      forks.length === 1 && forks[0].forkedFrom!.node === 'u2.0' && forks[0].wbSession?.startsWith('fork_') === true, forks);
    await page.locator('#mesh-detail .ag-user, #mesh-detail .mesh-viewers').filter({ hasText: 'Now make it green' }).first().waitFor();
    check('It is one row below its original', await page.locator(`#mesh-list .mesh-row[data-id="${forks[0].id}"]`).count() === 1 &&
      await page.locator(`#mesh-list .mesh-row[data-id="${forks[0].wbSession}"]`).count() === 0);
    await shot(page, 'session-fork-opened');
    check('The original is as it was', fs.readFileSync(root, 'utf8') === stored);
    await page.evaluate(sid => fetch('/api/sessions/' + sid, { method: 'DELETE' }), forks[0].wbSession);
  } finally {
    await page.close(); await post('SessionEnd'); fs.rmSync(bucket, { recursive: true, force: true }); fs.rmSync(work, { recursive: true, force: true });
  }
});
