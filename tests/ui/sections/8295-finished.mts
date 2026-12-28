import fs from 'node:fs';
import { H, dpage } from '../daemon.mts';
import { withRecordService } from '../record-service.mts';
import { check, section, shot, until } from '../shared.mts';

await section('N87 finished agents wait for their owner to read them', () => withRecordService(async brain => {
  const id = '0194a000-0000-7000-8000-000000008295', other = '0194a000-0000-7000-8000-000000008296';
  const record = (result: string, needs: string, open = 'Nothing') => `# harbour\n\n## Result\n${result}\n\n## What needs the owner\n${needs}\n\n## What the owner asked\nNothing\n\n## What we decided\nNothing\n\n## What we did not prove\nNothing\n\n## What is open\n${open}\n\n## Where it is\n<img src=x onerror="window.__xss=1"> on main\n\n## What we learned\nNothing\n`;
  const summary = '- Goal: a harbour map that opens on a phone.\n- Done: the map loads in half the time. Both pages use it. It is live. A fourth sentence.\n- Done: <b>every</b> pier has its name.\n- Proof: ten trials on two phones.\n- Not done: the winter depths.\n- Your step: try the map on your phone.';
  const finished = (id: string, title: string, text: string, minutes: number, names: string[] = []) =>
    brain.add({ title, text, tags: ['closing-record'], ...(names.length && { names }) }, { id, at: new Date(Date.now() - minutes * 60000).toISOString() });
  const harbour = finished(id, 'harbour: finished', record(summary, 'Try the map on your phone.'), 1, ['closing:fin-harbour:1']);
  finished(other, 'choir: finished', record('The list is sorted. Nobody is twice in it. It prints. A line too many.', 'Choose a colour.'), 2);
  const unread = () => [...brain.docs.values()].filter(d => d.body.tags?.includes('closing-record') && !d.body.seen).length;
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
    const listed = () => page.$$eval(row(id) + ' .fin-points > div', all => all.map(e => ({ says: [...e.children].map(c => c.textContent), you: e.classList.contains('you'), whole: e.scrollWidth <= e.clientWidth && [...e.children].every(c => c.getBoundingClientRect().height > 0), strong: getComputedStyle(e).fontWeight, top: e.getBoundingClientRect().top })));
    const points = await listed(), wide = page.viewportSize()!;
    check('N87: the newest first, its result as a list with labels, whole and one below the other', /harbour/.test(first[0]!.text) && points.map(p => p.says[0]).join() === 'Goal,Done,Done,Proof,Not done,Your step' && /A fourth sentence\.$/.test(points[1]!.says[1]!) && points.every((p, i) => p.whole && (!i || p.top > points[i - 1]!.top)), JSON.stringify(points));
    check('N87: markup in an item is text', points[2]!.says[1] === '<b>every</b> pier has its name.', JSON.stringify(points[2]));
    check('N87: the owner’s step stands out, and is not said twice', points.filter(p => Number(p.strong) > 500).length === 1 && points.filter(p => p.you).map(p => p.says[1]).join() === 'try the map on your phone.' && !/Needs you|Open:/.test(first[0]!.text), JSON.stringify(first));
    check('N87: an older record says three sentences, what is open and what needs the owner', /It prints\..*Open: nothing\..*Needs you: Choose a colour\./.test(first[1]!.text) && !/too many/.test(first[1]!.text), JSON.stringify(first));
    const unsaid = finished('0194a000-0000-7000-8000-000000008297', 'boats: finished', record('- Goal: a boat list.\n- Done: it prints.\n- Not done: **Nothing.**\n- Your step: None.', 'Approve the list.', 'Restore the old names.'), 1);
    const again = () => page.evaluate(() => { document.dispatchEvent(new Event('visibilitychange')); });
    await again();
    const quiet = (await settled(3)).find(r => r.id === unsaid.id)!.text;
    check('N87: what a summary leaves out as “Nothing” or “None” is shown below it', /Open: Restore the old names\..*Needs you: Approve the list\./.test(quiet) && !await page.$(row(unsaid.id) + ' .fin-points .you'), quiet);
    brain.forget(unsaid.id); await again(); await settled(2);
    await page.setViewportSize({ width: 390, height: 844 });
    const narrow = await listed();
    check('N87: on a phone the same list, whole', narrow.length === 6 && narrow.every(p => p.whole) && await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), JSON.stringify(narrow));
    await shot(page, 'finished-agents-phone');
    await page.setViewportSize(wide);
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
    check('N87: one that cannot be opened again stays unread', (await rows()).length === 3 && unread() === 2);
    // Written again since the list was read: what the owner has not seen is not acknowledged.
    const press = () => page.click(row(id) + ' [data-command="wb-finished-seen"]'), reads = (text: string) => until(async () => (await rows()).some(r => r.id === id && r.text.includes(text)), 8000);
    brain.edit(id, { text: record(summary + '\n- Not done: the summer depths.', 'Nothing') });
    await press();
    await until(() => page.$eval('#toast', e => /changed this since/.test(e.textContent || '')), 8000);
    check('N87: a record that was written again since the list was read stays, and shows what it says now', await reads('the summer depths') && unread() === 2 && await until(() => page.$eval('#mesh-detail .fin-note', e => /the summer depths/.test(e.textContent || '')), 8000));
    await press();
    await settled(2);
    const last = brain.saves.at(-1)!;
    check('N87: “Seen” tells Brain with the key of the owner, and the row and its open record go', last.by === 'workbench-seen' && Object.keys(last.save.set).join() === 'seen' && Math.abs(Date.now() - Date.parse(harbour.body.seen)) < 600000 && unread() === 1 && !await page.$('#mesh-detail .fin-note'), JSON.stringify(last));
    brain.edit(id, { text: record(summary + '\n- Not done: the spring depths.', 'Nothing') });
    await again();
    check('N87: one that was read comes back when it is written again', await reads('the spring depths') && (await rows()).length === 3);
    await press();
    await settled(2);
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
