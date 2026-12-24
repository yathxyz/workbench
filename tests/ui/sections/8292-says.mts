import fs from 'node:fs';
import { H, dpage } from '../daemon.mts';
import { check, section, shot, until } from '../shared.mts';

await section('N88 what an agent says of itself', async () => {
  const page = await dpage(true, { isolated: true }), names = ['asks', 'needs', 'mute', 'other', 'waits', 'done'], sids = names.map(n => 'says-' + n);
  const post = async (path: string, body: object) => {
    const sent = await fetch(H.api + path, {
      method: 'POST', headers: { Authorization: 'Bearer ' + fs.readFileSync(H.apiTokenFiles.far, 'utf8').trim(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ harness: 'claude', ...body }),
    });
    if (!sent.ok) throw new Error(path + ': ' + sent.status + ' ' + await sent.text());
  };
  const hook = (name: string, event: string, extra = {}) => post('/v1/events', { projectRoot: '/srv/says', payload: { session_id: 'says-' + name, hook_event_name: event, ...extra } });
  const say = (name: string, says: string, text: string, agent?: string) => post('/v1/declare', { sessionId: 'says-' + name, says, text, agent });
  const rows = () => page.evaluate(sids => {
    const obs = window.__canvas.OBS;
    return [...document.querySelectorAll<HTMLElement>('#mesh-list .mesh-row')].filter(r => sids.includes(obs[r.dataset.id!]?.sessionId)).map(r => {
      const o = obs[r.dataset.id!];
      return { name: o.sessionId.slice(5), number: o.number, text: r.querySelector('.mesh-main')!.textContent || '' };
    });
  }, sids);
  type Row = Awaited<ReturnType<typeof rows>>[number];
  const settled = async (test: (rows: Row[]) => boolean) => { await until(async () => test(await rows()), 8000); return rows(); };
  const text = (all: Row[], name: string) => all.find(r => r.name === name)?.text || '';
  try {
    for (const name of names) await hook(name, 'UserPromptSubmit', { prompt: 'Task of ' + name });
    await page.evaluate(() => window.__canvas.meshOpen());
    const other = (await settled(all => all.length === 6 && all.every(r => r.number))).find(r => r.name === 'other')!.number!;
    await say('done', 'done', 'Both pages work');
    await say('needs', 'needs_owner', 'Blue or green?');
    await say('waits', 'waits', 'the release');
    await say('asks', 'waits', 'the review', other);
    for (const name of ['done', 'needs', 'waits', 'asks']) await hook(name, 'Stop');
    await hook('mute', 'Stop', { stop_hook_active: true, last_assistant_message: 'All pages are built.' });
    const first = await settled(all => /waiting: the review/.test(text(all, 'asks')) && /did not say/.test(text(all, 'mute')) && /done:/.test(text(all, 'done')) && /needs you:/.test(text(all, 'needs')) && /waiting:/.test(text(all, 'waits')));
    check('N88: a row says what its agent said: done, its question, or what it waits for',
      /done: Both pages work/.test(text(first, 'done')) && /needs you: Blue or green\?/.test(text(first, 'needs')) && /waiting: the release/.test(text(first, 'waits')) && /waiting: the review/.test(text(first, 'asks')), JSON.stringify(first));
    check('N88: one that was asked and did not answer says so, with its last words', /did not say how things stand: All pages are built\./.test(text(first, 'mute')), text(first, 'mute'));
    await hook('other', 'Stop');
    const then = await settled(all => /stalled/.test(text(all, 'asks')));
    check('N88: a wait for an agent that ended its turn without a word is stalled', text(then, 'asks').includes(`stalled: ${other} ended its turn without saying done: the review`), text(then, 'asks'));
    check('N88: needs you, stalled, did not say, turn ended, waiting, done', then.map(r => r.name).join() === 'needs,asks,mute,other,waits,done', then.map(r => r.name).join());
    await shot(page, 'what-agents-say');
  } finally {
    for (const name of names) await hook(name, 'SessionEnd');
    await page.close();
  }
});
