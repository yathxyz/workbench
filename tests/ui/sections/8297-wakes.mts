import fs from 'node:fs';
import { H, dpage } from '../daemon.mts';
import { check, section, shot, until } from '../shared.mts';

await section('N90 an agent is told that what it waits for is there', async () => {
  const page = await dpage(true, { isolated: true }), names = ['reads', 'writes'], sids = names.map(n => 'wakes-' + n);
  const post = async (path: string, body: object) => {
    const sent = await fetch(H.api + path, {
      method: 'POST', headers: { Authorization: 'Bearer ' + fs.readFileSync(H.apiTokenFiles.far, 'utf8').trim(), 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const text = await sent.text();
    if (!sent.ok) throw new Error(path + ': ' + sent.status + ' ' + text);
    return text ? JSON.parse(text) : null;
  };
  const hook = (name: string, event: string, extra = {}) => post('/v1/events', { harness: 'claude', projectRoot: '/srv/wakes', payload: { session_id: 'wakes-' + name, hook_event_name: event, ...extra } });
  const say = (name: string, says: string, text: string, agent?: string) => post('/v1/declare', { harness: 'claude', sessionId: 'wakes-' + name, says, text, agent });
  const asks = async (extra = {}): Promise<{ id: string; kind: string; agentId: string | null; text: string }[]> => (await post('/v1/steer', { sessionId: 'wakes-reads', held: [], kinds: true, ...extra })).messages;
  const row = (name: string) => page.evaluate(sid => {
    const obs = window.__canvas.OBS;
    const el = [...document.querySelectorAll<HTMLElement>('#mesh-list .mesh-row')].find(r => obs[r.dataset.id!]?.sessionId === sid);
    const o = el && obs[el.dataset.id!];
    return { id: el?.dataset.id || '', number: o?.number || '', text: el?.querySelector('.mesh-main')!.textContent || '' };
  }, 'wakes-' + name);
  const says = async (name: string, what: RegExp) => { await until(async () => what.test((await row(name)).text), 8000); return row(name); };
  try {
    for (const name of names) await hook(name, 'UserPromptSubmit', { prompt: 'Task of ' + name });
    await page.evaluate(() => window.__canvas.meshOpen());
    await until(async () => !!(await row('writes')).number, 8000);
    const writes = (await row('writes')).number;
    await say('reads', 'waits', 'the chapter', writes);
    await hook('reads', 'Stop');
    check('N90: it waits for the other', /waiting: the chapter/.test((await says('reads', /waiting:/)).text), (await row('reads')).text);
    check('N90: nothing is told before the other is done', (await asks()).length === 0);
    await say('writes', 'done', 'The chapter is written');
    await hook('writes', 'Stop');
    const there = await says('reads', /stalled:/);
    check('N90: until it goes on, its row says that the other is done', there.text.includes(`stalled: ${writes} is done: the chapter`), there.text);
    await shot(page, 'not-yet-woken');
    check('N90: a mod that does not tell the kinds apart is given nothing', (await asks({ kinds: false })).length === 0);
    const [told, ...more] = await asks();
    check('N90: one that does is given one message of its own kind', more.length === 0 && told?.kind === 'workbench' && told.agentId === null && told.text.startsWith(`${writes} is done.`), JSON.stringify([told, ...more]));
    const again = await asks();
    check('N90: it is given no second one, whether it holds it or not', again.length === 0 && (await asks({ held: [{ id: told?.id, agent: 'handed' }] })).length === 0);
    const sent = await page.evaluate(async id => (await fetch(`/api/observed/${id}/messages`)).json(), there.id);
    check('N90: it is not among the messages of the owner', sent.steerable === true && sent.messages.length === 0, JSON.stringify(sent));
    await hook('reads', 'UserPromptSubmit', { prompt: 'x' });
    const goes = await says('reads', /working/);
    check('N90: its next turn begins', /working/.test(goes.text), goes.text);
  } finally {
    for (const name of names) await hook(name, 'SessionEnd');
    await page.close();
  }
});
