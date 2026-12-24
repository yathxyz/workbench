import fs from 'node:fs';
import { H, dpage } from '../daemon.mts';
import { check, section, shot, until } from '../shared.mts';

// N77: a chain of helpers, each started by the one before, by the hooks that Claude Code sends for it.
await section('N77 helpers of helpers', async () => {
  const page = await dpage(true, { isolated: true }), sid = 'chain-fixture', DEPTH = 10;
  const does = ['Plan the release', 'Check the build', 'Read the log of the failed test', 'Find the first bad change', 'Compare the two versions',
    'Look at the lock file', 'Trace one dependency', 'Read its change notes', 'Test the older version', 'Report the difference'];
  const post = async (hook: string, agent_id?: string, extra = {}) => {
    const sent = await fetch(H.api + '/v1/events', {
      method: 'POST', headers: { Authorization: 'Bearer ' + fs.readFileSync(H.apiTokenFiles.near, 'utf8').trim(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ harness: 'claude', projectRoot: '/srv/chain', payload: { session_id: sid, hook_event_name: hook, agent_id, agent_type: agent_id && 'general-purpose', ...extra } }),
    });
    if (sent.status !== 204) throw new Error(hook + ': ' + sent.status);
  };
  const agent = (level: number) => level ? 'level' + level : undefined;
  try {
    await post('UserPromptSubmit', undefined, { prompt: 'Release the new version' });
    for (let level = 1; level <= DEPTH; level++) {
      const call = { tool_name: 'Agent', tool_input: { description: does[level - 1], subagent_type: 'general-purpose' } };
      await post('PreToolUse', agent(level - 1), call);
      await post('PostToolUse', agent(level - 1), { ...call, tool_response: { agentId: agent(level) } });
      await post('SubagentStart', agent(level));
      await post('PreToolUse', agent(level), { tool_name: 'Bash', tool_input: { command: 'true', description: 'Working on it' } });
    }
    // What Claude Code sends for a step of its own.
    await post('SubagentStop', 'inner', { agent_type: '', last_assistant_message: '<summary>' });
    await page.evaluate(() => window.__canvas.meshOpen());
    const rows = () => page.evaluate(sid => {
      const all = Object.values<ObservedSession>(window.__canvas.OBS).filter(o => o.sessionId === sid), list = document.querySelector('#mesh-list')!.getBoundingClientRect();
      return [...document.querySelectorAll<HTMLElement>('#mesh-list .mesh-row')].filter(e => all.some(o => o.id === e.dataset.id)).map(e => {
        const num = e.querySelector('.num')!, at = num.getBoundingClientRect(), name = e.querySelector('b')!.getBoundingClientRect();
        return { number: num.textContent, depth: Number(e.dataset.depth), ended: e.classList.contains('ended'), title: e.querySelector('b')!.textContent, x: at.left,
          inside: at.left >= list.left && at.right <= list.right && e.getBoundingClientRect().right <= list.right + 1 && name.width > 40 };
      });
    }, sid);
    await until(async () => (await rows()).length === DEPTH + 1, 8000);
    const wide = await rows(), main = wide[0]?.number || '';
    const numbers = [main]; for (let i = 1; i <= DEPTH; i++) numbers.push(numbers[i - 1] + (i % 2 ? 'a' : '1'));
    check('N77: each helper stands below the one that started it, with the number that says so', wide.length === DEPTH + 1 && /^\d+$/.test(main)
      && wide.every((r, i) => r.depth === i && r.number === numbers[i] && !r.ended && (!i || r.title === does[i - 1])), JSON.stringify(wide));
    check('N77: the indent grows for eight levels and every row stays inside the list', wide.every((r, i) => r.inside && (!i || (i <= 8 ? r.x > wide[i - 1].x : r.x === wide[i - 1].x))), JSON.stringify(wide));
    await shot(page, 'helpers-of-helpers');
    await post('SubagentStop', agent(4));
    await until(async () => (await rows()).some(r => r.ended), 8000);
    const gap = await rows();
    check('N77: a helper in the middle that ends keeps its place', gap.length === DEPTH + 1 && gap.every((r, i) => r.depth === i && r.number === numbers[i] && r.ended === (i === 4)), JSON.stringify(gap));
    await page.setViewportSize({ width: 390, height: 844 });
    const narrow = await rows();
    check('N77: on a phone every helper and its number stay in sight', narrow.length === DEPTH + 1 && narrow.every(r => r.inside), JSON.stringify(narrow));
    await shot(page, 'helpers-of-helpers-phone');
  } finally {
    await post('SessionEnd');
    await page.close();
  }
});
