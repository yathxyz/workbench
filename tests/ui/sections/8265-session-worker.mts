import fs from 'node:fs';
import path from 'node:path';
import { H, dpage } from '../daemon.mts';
import { check, section } from '../shared.mts';

await section('The history of a session whose agent runs as another user', async () => {
  const page = await dpage(true, { isolated: true });
  const projects = path.join(path.dirname(H.apiTokenFiles.near), 'home', '.claude', 'projects');
  fs.mkdirSync(projects, { recursive: true });
  const bucket = fs.mkdtempSync(path.join(projects, 'worker-')), named = path.basename(bucket), root = path.join(bucket, named + '.jsonl');
  const headers = { Authorization: 'Bearer ' + fs.readFileSync(H.apiTokenFiles.near, 'utf8').trim(), 'Content-Type': 'application/json' };
  const post = (hook: string) => fetch(H.api + '/v1/events', { method: 'POST', headers, body: JSON.stringify({ harness: 'claude',
    payload: { session_id: named, transcript_path: root, hook_event_name: hook, prompt: 'Rake the leaves' } }) });
  const list = page.locator('#agent-tree-list');
  try {
    fs.writeFileSync(root, JSON.stringify({ type: 'user', message: { role: 'user', content: 'Rake the leaves' } }) + '\n');
    await post('UserPromptSubmit');
    await page.waitForFunction(named => Object.values<ObservedSession>(window.__canvas.OBS).some(s => s.sessionId === named), named);
    const id = await page.evaluate(named => Object.values<ObservedSession>(window.__canvas.OBS).find(s => s.sessionId === named)!.id, named);
    // This hub runs no agent as another user. The server's part is made up: it reads such a session by the hub's id.
    await page.route('**/api/observed/of-worker/tree*', async route => {
      const response = await route.fetch({ url: route.request().url().replace('of-worker', id) }), body = await response.json();
      if (body.agent) body.agent.observed = 'of-worker';
      await route.fulfill({ response, json: body });
    });
    await page.evaluate(() => {
      const C = window.__canvas, base = { kind: 'acp', host: 'h', createdAt: 1, updatedAt: 1, alive: true, viewers: 0, cwd: '/w', state: 'idle' };
      const acp = { agent: 'claude', agentSessionId: 'a', revivable: true, activity: 'none', pending: [], last: null, headSeq: 1, seenSeq: 1, title: null, modeId: null };
      C.SESS['of-worker'] = { ...base, sid: 'of-worker', acp: { ...acp, workerClone: true } };
      C.SESS['of-owner'] = { ...base, sid: 'of-owner', acp: { ...acp, workerClone: false } };
    });
    await page.evaluate(() => window.__canvas.meshOpen('of-owner'));
    await page.locator('#mesh-list [data-id="of-owner"]').waitFor();
    check('A session of the owner that nothing reports has no history to open',
      await page.locator('#mesh-list [data-id="of-owner"] .mesh-tree').count() === 0);
    await page.locator('#mesh-list [data-id="of-worker"] .mesh-tree').click();
    await list.locator('.at-row', { hasText: 'Rake the leaves' }).waitFor();
    check('The history of a session whose agent runs as another user opens by the id of the hub',
      await page.locator('#agent-tree').getAttribute('data-observed') === 'of-worker');
  } finally {
    await page.close(); await post('SessionEnd'); fs.rmSync(bucket, { recursive: true, force: true });
  }
});
