import fs from 'node:fs';
import { H, dpage } from '../daemon.mts';
import { withRecordService } from '../record-service.mts';
import { check, section, shot, until } from '../shared.mts';

await section('N87 finished agents wait for their owner to read them', () => withRecordService(async brain => {
  const id = '0194a000-0000-7000-8000-000000008295', other = '0194a000-0000-7000-8000-000000008296';
  const record = (result: string, needs: string) => `# harbour\n\n## Result\n${result}\n\n## What needs the owner\n${needs}\n\n## What the owner asked\nNothing\n\n## What we decided\nNothing\n\n## What we did not prove\nNothing\n\n## What is open\nNothing\n\n## Where it is\n<img src=x onerror="window.__xss=1"> on main\n\n## What we learned\nNothing\n`;
  brain.closings.push(
    { id, title: 'harbour: finished', body: record('The map loads in half the time. Both pages use it. It is live. A fourth sentence.', 'Nothing'), identifiers: [{ scheme: 'closing', value: 'fin-harbour:1' }], at: new Date(Date.now() - 60000).toISOString() },
    { id: other, title: 'choir: finished', body: record('The list is sorted.', 'Choose a colour.'), identifiers: [], at: new Date(Date.now() - 120000).toISOString() },
  );
  const page = await dpage(true, { isolated: true });
  const post = async (path: string, body: object) => {
    const sent = await fetch(H.api + path, {
      method: 'POST', headers: { Authorization: 'Bearer ' + fs.readFileSync(H.apiTokenFiles.far, 'utf8').trim(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ harness: 'claude', projectRoot: '/srv/fin', ...body }),
    });
    if (!sent.ok) throw new Error(path + ': ' + sent.status + ' ' + await sent.text());
  };
  const hook = (event: string, extra = {}) => ({ payload: { session_id: 'fin-lost', hook_event_name: event, ...extra } });
  const rows = () => page.$$eval('#mesh-finished .fin', all => all.map(r => ({ id: (r as HTMLElement).dataset.id, lost: r.classList.contains('lost'), text: r.textContent || '' })));
  const settled = async (n: number) => { await until(async () => (await rows()).length === n, 8000); return rows(); };
  const row = (id: string) => `#mesh-finished .fin[data-id="${id}"]`;
  try {
    const count = () => page.$eval('#finished-count', e => (e as HTMLElement).hidden ? '' : e.textContent);
    await until(async () => await count() === '2 finished', 8000);
    check('N87: the count stands in the title and beside the view’s name, in every view', /^\(2\) /.test(await page.title()) && await count() === '2 finished', await page.title());
    await page.click('#finished-count');
    const first = await settled(2);
    check('N87: the newest first, with its result in at most three sentences', /harbour/.test(first[0]!.text) && /It is live\./.test(first[0]!.text) && !/fourth/.test(first[0]!.text), JSON.stringify(first));
    check('N87: what is open and what needs the owner', /Open: nothing\..*Needs you: nothing\./.test(first[0]!.text) && /Needs you: Choose a colour\./.test(first[1]!.text), JSON.stringify(first));
    await post('/v1/events', hook('UserPromptSubmit', { prompt: 'Paint the pier' }));
    const stop = hook('Stop', { last_assistant_message: 'Half of it is painted.' });
    await post('/v1/declare/stop', { ...stop, project: 'pier' });
    await post('/v1/events', stop);
    await post('/v1/events', hook('SessionEnd', { reason: 'other' }));
    const all = await settled(3), lost = all.find(r => r.lost);
    check('N87: one that ended without a record says so, with its last words', /Ended without a record\. Its last words: “Half of it is painted\.”/.test(lost?.text || ''), JSON.stringify(all));
    await page.click(row(id) + ' [data-command="wb-finished-open"]');
    const note = await page.$eval('#mesh-detail', e => e.textContent || '');
    check('N87: the whole record opens beside the list, as text', /A fourth sentence\./.test(note) && /<img src=x/.test(note) && !await page.evaluate(() => (window as { __xss?: number }).__xss), note);
    await page.click(row(id) + ' [data-command="wb-finished-go-on"]');
    await page.fill(row(id) + ' .fin-say input', 'Now the second pier');
    await post('/v1/events', { payload: { session_id: 'fin-other', hook_event_name: 'UserPromptSubmit', prompt: 'Something else' } });
    await until(() => page.$$eval('#mesh-list .mesh-row', r => r.some(e => /Something else/.test(e.textContent || ''))), 8000);
    check('N87: a text being written stays when the list changes', await page.$eval(row(id) + ' .fin-say input', e => (e as HTMLInputElement).value === 'Now the second pier' && document.activeElement === e));
    await shot(page, 'finished-agents');
    await page.keyboard.press('Enter');
    await until(() => page.$eval('#toast', e => /does not know how to open/.test(e.textContent || '')), 8000);
    check('N87: one that cannot be opened again stays unread', (await rows()).length === 3 && brain.closings.length === 2);
    await page.click(row(id) + ' [data-command="wb-finished-seen"]');
    await settled(2);
    check('N87: “Seen” tells Brain, and the row and its open record go', brain.closings.length === 1 && !await page.$('#mesh-detail .fin-note'));
    await page.click(row(lost!.id!) + ' [data-command="wb-finished-seen"]');
    await settled(1);
    await page.click(row(other) + ' [data-command="wb-finished-seen"]');
    await settled(0);
    check('N87: with nothing to read the list and its count are gone', await count() === '' && !await page.isVisible('#mesh-finished') && !/^\(/.test(await page.title()), await page.title());
  } finally {
    await post('/v1/events', { payload: { session_id: 'fin-other', hook_event_name: 'SessionEnd', reason: 'other' } });
    await page.close();
  }
}));
