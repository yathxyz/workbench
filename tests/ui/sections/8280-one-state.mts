import fs from 'node:fs';
import { H, dpage } from '../daemon.mts';
import { check, section, shot, until } from '../shared.mts';

await section('N86 one state for each agent', async () => {
  const page = await dpage(true, { isolated: true }), sids = ['ask', 'fail', 'over', 'work', 'left', 'boss'].map(n => 'state-' + n);
  const post = async (name: string, hook: string, extra = {}) => {
    const sent = await fetch(H.api + '/v1/events', {
      method: 'POST', headers: { Authorization: 'Bearer ' + fs.readFileSync(H.apiTokenFiles.far, 'utf8').trim(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ harness: 'claude', projectRoot: '/srv/states', payload: { session_id: 'state-' + name, hook_event_name: hook, ...extra } }),
    });
    if (sent.status !== 204) throw new Error(hook + ': ' + sent.status);
  };
  const helper = { agent_id: 'state-helper', agent_type: 'general-purpose' };
  // The rows of this check in the order of the list, helpers left out.
  const rows = () => page.evaluate(sids => {
    const obs = window.__canvas.OBS;
    return [...document.querySelectorAll<HTMLElement>('#mesh-list .mesh-row')].filter(r => sids.includes(obs[r.dataset.id!]?.sessionId) && r.dataset.depth === '0').map(r => {
      const o = obs[r.dataset.id!];
      return { name: o.sessionId.slice(6), text: r.querySelector('.mesh-main')!.textContent || '', dot: r.querySelector('.dot')!.className, since: o.status!.since, title: r.querySelector('.mesh-at')!.getAttribute('title') };
    });
  }, sids);
  type Row = Awaited<ReturnType<typeof rows>>[number];
  const settled = async (test: (rows: Row[]) => boolean) => { await until(async () => test(await rows()), 8000); return rows(); };
  const of = (all: Row[], name: string) => all.find(r => r.name === name);
  try {
    for (const name of ['left', 'work', 'over', 'fail', 'ask']) await post(name, 'UserPromptSubmit', { prompt: 'Task of ' + name });
    await post('ask', 'PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'make docs', description: 'Build the pages' } });
    await post('fail', 'StopFailure', { error: 'rate_limit' });
    await post('over', 'Stop', { last_assistant_message: 'All pages are built.' });
    await post('work', 'PreToolUse', { tool_name: 'Bash', tool_input: { command: 'SECRET=x make', description: 'Compile it' } });
    await post('left', 'Stop', { background_tasks: [{ id: 'b1', type: 'shell', description: 'Run the tests', command: 'SECRET=x make test' }] });
    await page.evaluate(() => window.__canvas.meshOpen());
    const says: Record<string, [RegExp, string]> = {
      ask: [/needs permission/, 'st-needs_you'], fail: [/stalled: its last turn failed: rate_limit/, 'st-stalled'], over: [/turn ended: All pages are built\./, 'st-turn_ended'],
      work: [/Compile it/, 'st-working'], left: [/waiting: Run the tests/, 'st-waiting'],
    };
    // Before the states arrive, the rows stand in the same order by their age.
    const first = await settled(all => all.map(r => r.name).join() === 'ask,fail,over,work,left' && all.every(r => says[r.name][0].test(r.text)));
    check('N86: each row says its one state, in the order needs you, stalled, turn ended, working, waiting',
      first.map(r => r.name).join() === 'ask,fail,over,work,left' && first.every(r => says[r.name][0].test(r.text) && r.dot.endsWith(says[r.name][1]) && !/SECRET/.test(r.text)), JSON.stringify(first));
    await shot(page, 'one-state');

    // A hub session made up here, joined with the one that needs a permission.
    const joined = await page.evaluate(() => {
      const C = window.__canvas, o = (Object.values(C.OBS) as any[]).find(o => o.sessionId === 'state-ask'), sid = 'state-hub', was = o.wbSession;
      const says = (alive: boolean, state: string) => {
        C.SESS[sid] = { sid, kind: 'acp', host: o.host, state, alive } as never;
        const r = C.meshFlat().find((r: { id: string }) => r.id === o.id)!;
        return r.status.state + ' ' + r.state;
      };
      try { o.wbSession = sid; return [says(true, 'error'), says(false, 'error'), says(true, 'waiting_input')]; }
      finally { o.wbSession = was; delete C.SESS[sid]; }
    });
    check('N86: a failure the hub saw does not hide an open permission, its end does', joined.join() === 'needs_you waiting_permission,ended error,needs_you waiting_input', joined);

    const before = of(first, 'work')!;
    await post('work', 'PostToolUse', { tool_name: 'Bash', tool_input: { command: 'SECRET=x make' } });
    const later = of(await settled(all => !/Compile it/.test(of(all, 'work')?.text || '')), 'work')!;
    check('N86: the time of a row is that of its state, which a later event does not change', later.since === before.since && later.title === before.title && /^since /.test(later.title || ''), JSON.stringify({ before, later }));

    await post('boss', 'UserPromptSubmit', { prompt: 'Task of boss' });
    await post('boss', 'SubagentStart', helper);
    await post('boss', 'Stop');
    const busy = of(await settled(all => /at work/.test(of(all, 'boss')?.text || '')), 'boss');
    await post('boss', 'PermissionRequest', { ...helper, tool_name: 'Bash', tool_input: { command: 'make docs' } });
    const held = await settled(all => /not done/.test(of(all, 'boss')?.text || '') && all[0]?.name === 'boss');
    check('N86: a parent works with its helper, waits when the helper needs the owner, and moves to the top with it',
      /working: 1 helper at work/.test(busy?.text || '') && /waiting: 1 helper not done/.test(of(held, 'boss')?.text || '') && held[0]?.name === 'boss', JSON.stringify({ busy, held }));
  } finally {
    for (const sid of sids) await post(sid.slice(6), 'SessionEnd');
    await page.close();
  }
});
