import { idOf, type Body } from '../brain.mts';
import { dpage } from '../daemon.mts';
import { withRecordService } from '../record-service.mts';
import { check, section, shot, until } from '../shared.mts';

const ago = (ms: number) => new Date(Date.now() - ms).toISOString(), HOUR = 3600000, day = (n: number) => ago(n * 24 * HOUR);
/* What each row says, but for its buttons. */
const SAYS = (all: Element[]) => all.map(r => [...r.children].filter(e => !e.matches('.fin-acts')).map(e => e.textContent).join(' | '));

await section('N115 pages and builds that agents made, by state', () => withRecordService(async brain => {
  const id = (n: number) => idOf(0x8900 + n);
  const evil = '<img src=x onerror="window.__xss=1">';
  // The owner saw all that changed up to an hour ago.
  const thing = (n: number, title: string, at: string, judged: object | null, location: object, artifact: object = {}, body: Body = {}) =>
    brain.add({ title, tags: ['artifact'], ...body, artifact: { about: `About ${title}`, type: 'page', project: 'harbour', ...(judged && { judged }), location, ...artifact } }, { id: id(n), at });
  const maps = thing(1, 'Two harbour maps', ago(HOUR / 2), { state: 'waits', question: 'The blue one or the grey one?' }, { url: 'https://pages.example/maps' });
  const names = thing(2, 'Names for the boats', day(1), { state: 'waits', question: evil }, { url: 'javascript:window.__xss=1' });
  thing(6, 'First tide table', day(20), { state: 'current' }, { url: 'https://pages.example/first' });
  const tide = thing(3, 'Tide table', day(10), { state: 'current' }, {}, { version: '3' }, { supersedes: [id(6)], text: 'High at noon.' });
  thing(4, 'How the pier was built', day(9), { state: 'current' }, { host: 'box-a', path: '/srv/films/pier.mp4' }, { type: 'film' });
  thing(5, 'Berth plan', day(500), { state: 'outdated', why: 'the new berths are missing' }, { url: 'https://pages.example/berths' }, { source: { paths: ['docs/plan'] }, moved: { commit: { id: 'c0ffee', at: '2026-12-20' } } });
  thing(7, 'Crane game', day(60), { state: 'parked', why: 'the project rests' }, { host: 'box-b', path: '/srv/crane' }, { type: 'build' });
  thing(8, 'Buoy list', day(2), { state: 'half_done' }, { url: 'https://pages.example/buoys' });
  brain.edit(tide.id, { artifact: { ...tide.body.artifact, version: '4' } });
  /* Rewrites what it asks, as the agent that made it does. */
  const asks = (question: string) => brain.edit(maps.id, { artifact: { ...maps.body.artifact, judged: { state: 'waits', question } } });
  /* What the page told second-brain for the owner, refused or not. */
  const told = () => brain.saves.filter(s => s.by === 'seen').map(s => s.save);
  const page = await dpage(true, { isolated: true });
  const texts = (box: string) => page.$$eval(box + ' .made', SAYS);
  const inBox = (n: number) => `#mesh-made .made[data-id="${id(n)}"]`, press = (sel: string, command: string) => page.click(`${sel} [data-command="${command}"]`);
  const settled = async (n: number) => { await until(async () => (await texts('#mesh-made')).length === n, 8000); return texts('#mesh-made'); };
  const toast = (say: RegExp) => until(() => page.$eval('#toast', (e, s) => new RegExp(s).test(e.textContent || ''), say.source), 8000);
  try {
    await page.evaluate(() => { window.__canvas.setView('agents'); });
    const top = await settled(3);
    check('N115: what waits for the owner is first, with its question, then the news', /^Two harbour maps \| new · Waits for you · .+ \| The blue one or the grey one\?/.test(top[0]!) && /^Names for the boats \| Waits for you · page · harbour · .+ \| <img/.test(top[1]!) && /^Tide table \| changed · Current · page · harbour · version 4 · today .+ \| About Tide table \| Replaces First tide table$/.test(top[2]!), JSON.stringify(top));
    check('N115: only a web address is a link, outside this page', await page.$$eval('#mesh-made a', all => all.map(a => [(a as HTMLAnchorElement).href, (a as HTMLAnchorElement).target, (a as HTMLAnchorElement).rel].join())).then(l => l.join() === 'https://pages.example/maps,_blank,noopener noreferrer'));
    check('N115: they are not counted as finished agents', !/^\(/.test(await page.title()), await page.title());
    await shot(page, 'pages-and-builds');
    check('N115: each button says whose it is', await page.$eval(inBox(1) + ' [data-command="wb-made-answered"]', e => e.getAttribute('aria-label')) === 'Answered: Two harbour maps');
    // Measured before anything is drawn anew.
    const room = () => page.evaluate(() => {
      const box = (id: string) => document.getElementById(id)!, side = box('mesh-list').parentElement!, both = ['mesh-finished', 'mesh-made'].map(box), was = both[0]!.hidden;
      const fill = both.map(e => { const d = document.createElement('div'); d.style.height = '3000px'; e.append(d); e.hidden = false; return d; });
      const height = side.clientHeight, parts = [...both, box('mesh-list')].map(e => e.getBoundingClientRect().height / height), end = box('mesh-list').getBoundingClientRect().bottom <= side.getBoundingClientRect().bottom + 1;
      for (const d of fill) d.remove(); both[0]!.hidden = was;
      return { parts, end };
    });
    const roomy = async () => { const r = await room(); return r.end && r.parts[2]! >= .39 && r.parts[0]! > .15 && r.parts[1]! > .15 || JSON.stringify(r); };
    check('N115: however long both groups are, the sessions keep two fifths of the height', await roomy() === true, String(await roomy()));
    await press('#mesh-made', 'wb-made-all');
    const heads = () => page.$$eval('.made-all summary', all => all.map(s => s.textContent + ((s.parentElement as HTMLDetailsElement).open ? '' : ' folded')));
    check('N115: all by state, replaced and parked folded at the end, an unknown state by its own word', (await heads()).join() === 'Waits for you (2),Current (2),Out of date (1),Half done (1),Replaced (1) folded,Parked (1) folded', (await heads()).join());
    const all = (await texts('.made-all')).join('\n');
    check('N115: each says why, its remark, its date and where it is', /Berth plan \| Out of date · page · harbour · [^|]*20\d\d \| About Berth plan \| The new berths are missing \| Commits to plan since 2026-12-20/.test(all) && /How the pier was built \| Current · film [^|]*\| About [^|]*\| On box-a: \/srv\/films\/pier\.mp4/.test(all), all);
    check('N115: what agents wrote is text', !await page.evaluate(() => (window as { __xss?: number }).__xss) && !await page.$('.made img'));
    await page.click('.made-all [data-state="parked"] summary');
    await shot(page, 'pages-and-builds-by-state');
    await page.click('.made-all [data-state="outdated"] summary');
    // It was written to since the list was read: nothing is settled, and the new question shows.
    asks('Blue, grey or green?');
    await page.focus(inBox(1) + ' [data-command="wb-made-answered"]');
    await page.keyboard.down('Enter');
    await toast(/changed this since/);
    await until(async () => (await texts('#mesh-made')).some(t => /green\?/.test(t)), 8000);
    // The key is still held down, and the new question's button has the focus.
    await page.waitForFunction(sel => document.activeElement === document.querySelector(sel) && !document.querySelector('#mesh-made .busy'), inBox(1) + ' [data-command="wb-made-answered"]');
    await page.keyboard.down('Enter'); await page.keyboard.up('Enter');
    await page.waitForTimeout(500);
    check('N115: a question that changed meanwhile is shown again, and a held key does not answer it', told().length === 1 && !maps.body.answered, JSON.stringify(told()));
    check('N115: what was folded or unfolded stays so when the list is read again', (await heads()).slice(2).join() === 'Out of date (1) folded,Half done (1),Replaced (1) folded,Parked (1)', (await heads()).join());
    await press(inBox(1), 'wb-made-answered'); await settled(2);
    await press(inBox(2), 'wb-made-not-needed'); await settled(1);
    check('N115: “Answered” and “Not needed” tell second-brain which question, and it waits no longer', [maps, names].map(d => `${d.body.answered.question} ${d.body.answered.answer}`).join() === `Blue, grey or green? answered,${evil} not needed` && [maps, names].every(d => d.body.seen && d.body.answered.at) && (await heads())[0] === 'Current (4)', JSON.stringify(told()) + ' ' + (await heads()).join());
    await page.click('#mesh-made .made .made-title');
    await until(() => page.$eval('#records-detail', (e, id) => (e as HTMLElement).dataset.recordId === id, tide.id), 8000);
    check('N115: one without a web address opens as its record', await page.isVisible('#v-records') && await page.textContent('#records-body') === 'High at noon.');
    await page.evaluate(() => { window.__canvas.setView('agents'); });
    await press('#mesh-made', 'wb-made-seen'); await settled(0);
    check('N115: “Seen” takes it off the news, and the way to all of them stays', Object.keys(told().at(-1)!.set).join() === 'seen' && tide.body.seen && await page.isVisible('#mesh-made [data-command="wb-made-all"]'), JSON.stringify(told()));

    const number = async () => await page.isVisible('#mesh-unseen') ? page.textContent('#mesh-unseen span') : '', again = () => page.evaluate(() => { document.dispatchEvent(new Event('visibilitychange')); });
    await again();
    check('N115: nothing is said of changes in second-brain while all are seen, nor of what the owner did here', await until(async () => await number() === '', 8000), await number());
    // Old answers stand above their note once it changes: more of them than second-brain gives in one part.
    const third = brain.add({ title: 'A third' }, { id: idOf(0xffff), at: ago(3 * HOUR) });
    for (let n = 0; n < 205; n++) brain.add({ title: `Old answer ${n}`, of: third.id }, { id: idOf(0x9000 + n), at: ago(2 * HOUR) });
    brain.edit(third.id, { text: 'More of it.' });
    await again();
    check('N115: a change behind many that only moved with it is counted', await until(async () => await number() === '1 change in second-brain not seen yet', 8000), await number());
    const task = brain.add({ title: 'A finished task', tags: ['issue'] }, { at: ago(2 * HOUR) }), withdrawn = brain.add({ title: 'A withdrawn note' }, { at: ago(2 * HOUR) });
    brain.edit(task.id, { resolved: ago(0) }); brain.edit(withdrawn.id, {}, { gone: true });
    brain.add({ title: evil });
    const light = thing(9, 'Lighthouse sketch', ago(0), { state: 'waits', question: 'Red or white?' }, { url: 'https://pages.example/light' });
    const closing = brain.add({ title: 'pier: finished', text: '## Result\n\nThe pier stands.', tags: ['closing-record'] });
    await again();
    check('N115: when second-brain gives them in parts, the number says that there are more', await until(async () => await number() === '4+ changes in second-brain not seen yet', 8000), await number());
    await settled(1);
    const listed = () => page.$$eval('.unseen .made', SAYS), shown = async () => (await listed()).map(t => t.split(' | ')[0]).join(), words = () => page.textContent('#mesh-detail .mesh-meta'), seen = '.unseen [data-command="wb-second-brain-seen"]';
    const first = `Lighthouse sketch,${evil},A withdrawn note,A finished task`;
    brain.refusing.request = (_, path, query) => path === '/v1/find' && query.get('tag') === '-closing-record' && query.get('skip') !== '0' ? 'it broke' : undefined;
    await press('#mesh-unseen', 'wb-second-brain-unseen'); await until(async () => /not complete/.test(await words() || ''), 8000);
    check('N115: a list that was not read to its end says so, and nothing can be marked', !await page.$(seen) && await shown() === first, await words() + ' ' + await shown());
    brain.refusing.request = undefined;
    await press('#mesh-unseen', 'wb-second-brain-unseen'); await page.waitForSelector(seen);
    check('N115: “Show” lists all of them, read in parts, without the finished agents, as text', await shown() === first + ',A third' && /^5 changes/.test(await words() || '') && !await page.$('.unseen img'), await words() + ' ' + await shown());
    check('N115: each says what became of it, its tags and who did it', (await listed()).map(t => t.split(' | ')[1]!.split(' · ')[0]).join() === 'new,new,taken away,done,changed' && /^A finished task \| done · issue · fixture-agent · /.test((await listed())[3]!), JSON.stringify(await listed()));
    check('N115: beside the button stands what is not listed', /Old conversations and the diary are not listed/.test(await page.textContent('.unseen > p') || ''));
    await shot(page, 'brain-not-seen');
    brain.refusing.request = method => method === 'POST' ? 'this key may not say that' : undefined;
    await page.click(seen); await toast(/may not say that/);
    check('N115: when second-brain refuses, its reason shows and the list stays', await shown() === first + ',A third' && brain.mark.versions.length === 0);
    brain.refusing.request = undefined; brain.edit(third.id, { text: 'Still more of it.' });
    await page.click(seen + ':enabled'); await until(async () => await number() === '1 change in second-brain not seen yet', 8000);
    const left = await settled(1);
    check('N115: “Mark all as seen” covers what was listed and nothing later; what waits and the finished agents stay', brain.mark.body.seen === light.changed_at && await number() === '1 change in second-brain not seen yet' && !await page.$('.unseen') && /^Lighthouse sketch \| Waits/.test(left[0]!) && await page.isVisible('#mesh-finished .fin') && !closing.body.seen, JSON.stringify([brain.mark.body, light.changed_at, left]));
    await press('#mesh-unseen', 'wb-second-brain-unseen'); await page.click('.unseen .made-title');
    await until(() => page.$eval('#records-detail', (e, id) => (e as HTMLElement).dataset.recordId === id, third.id), 8000);
    check('N115: a change opens as its record', await page.textContent('#records-body') === 'Still more of it.');
    await page.fill('#records-query', ''); await page.press('#records-query', 'Enter');
    await page.locator(`#records-list button[data-record-id="${idOf(0x9000)}"]`).waitFor(); // The old answers moved with their note: they fill the list.
    check('N115: the mark, which changed last, is not among the records', !await page.locator(`#records-list button[data-record-id="${brain.mark.id}"]`).count());
    await page.evaluate(() => { window.__canvas.setView('agents'); });
    brain.forget(closing.id); brain.forget(light.id);
    await again(); await settled(0);
    await page.evaluate(() => { if (document.body.classList.contains('side-open')) window.__canvas.toggleDockTerm(); });
    await page.setViewportSize({ width: 390, height: 844 });
    // The list of changes is still open, so here it has the screen.
    await page.waitForSelector(seen);
    check('N115: on a phone the changes in second-brain have the screen, and fit', !await page.isVisible('#mesh-list') && await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await shot(page, 'brain-not-seen-phone');
    await page.click('#mesh-detail .mesh-back');
    await press('#mesh-made', 'wb-made-all');
    check('N115: on a phone the list has the screen, and fits', await page.isVisible('.made-all') && !await page.isVisible('#mesh-list') && await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth && [...document.querySelectorAll('.made-all .made')].every(e => e.scrollWidth <= e.clientWidth + 1)));
    await shot(page, 'pages-and-builds-phone');
    // The button is gone when its question is answered: the keyboard goes to the group where the row is now, not to Back.
    asks('Blue or green?');
    await again();
    const answered = `.made-all [data-id="${id(1)}"] [data-command="wb-made-answered"]`;
    await page.focus(answered); await page.keyboard.press('Enter');
    await page.waitForSelector(answered, { state: 'detached' });
    const at = await page.evaluate(() => document.activeElement?.textContent);
    check('N115: after an answer the keyboard is at the group that the row moved to', at === 'Current (4)', String(at));
    await page.click('#mesh-detail .mesh-back');
    check('N115: and Back leads to the sessions', await page.isVisible('#mesh-list') && !await page.$('.made-all'));
    check('N115: which keep their height on the phone too', await roomy() === true, String(await roomy()));
    for (let n = 10; n < 80; n++) thing(n, `Page ${n}`, ago(0), null, { url: `https://pages.example/${n}` });
    await page.reload(); await until(() => page.evaluate(() => window.__canvas?.BOOTED && window.__perf?.frame?.ready), 30000); await page.evaluate(() => { window.__canvas.setView('agents'); });
    await until(() => page.$eval('#mesh-made', e => /All 78 by state/.test(e.textContent || '')), 8000);
    check('N115: many that nobody has judged do not come on top', !(await texts('#mesh-made')).length, JSON.stringify(await texts('#mesh-made')));
    check('N115: but they are changes in second-brain, which are counted as soon as the page is there', await until(async () => await number() === '70+ changes in second-brain not seen yet', 8000), await number());
    await press('#mesh-made', 'wb-made-all');
    check('N115: they are all in the whole list, before the folded ones', (await heads()).slice(-4).join() === 'Not judged (70),Half done (1),Replaced (1) folded,Parked (1) folded' && (await texts('.made-all')).length === 78, (await heads()).join());
    await page.click('#mesh-detail .mesh-back'); await page.waitForSelector('#mesh-made');
    brain.forget(brain.mark.id);
    await again();
    check('N115: without the record of what the owner has seen, the line on changes is not there', await until(async () => await number() === '', 8000), await number());
    brain.setAvailable(false);
    await again();
    check('N115: when second-brain does not answer, the group says that some may be missing', await until(() => page.$eval('#mesh-made', e => /may be missing here: second-brain is unavailable/.test(e.textContent || '')), 8000) && await page.isVisible('#mesh-list'));
  } finally { await page.close(); }
}));

await section('N115 how a page or build stands is worked out from its record', () => withRecordService(async brain => {
  let n = 0;
  const id = (title: string) => [...brain.docs.values()].find(d => d.body.title === title)!.id;
  const thing = (title: string, artifact: object = { judged: { state: 'current' } }, body: Body = {}, gone = false) => brain.add({ title, tags: ['artifact'], artifact, ...body }, { id: idOf(0x8a00 + ++n), at: day(40 - n), gone });
  const after = (title: string, before: string, gone = false) => thing(title, undefined, { supersedes: [id(before)] }, gone);
  const asked = (question: string, answered: string, artifact: object = {}) => [{ judged: { state: 'waits', question }, ...artifact }, { answered: { at: day(1), question: answered, answer: 'answered' } }] as const;
  const moved = { commit: { id: 'c0ffee', at: '2026-12-20' } }, paths = ['src/tide.ts', 'log.md'];
  thing('First plan'); after('Second plan', 'First plan'); after('Third plan', 'Second plan');
  thing('First sign'); after('Second sign', 'First sign', true); after('Third sign', 'Second sign');
  thing('Lone lamp'); after('Later lamp', 'Lone lamp', true);
  thing('This door'); after('That door', 'This door'); brain.edit(id('This door'), { supersedes: [id('That door')] });
  for (const [name, state] of [['quay', 'hold'], ['mole', 'cancelled'], ['pier', 'next']]) brain.add({ title: name, tags: ['issue'], names: ['project:' + name], state });
  thing('Quay wall', { project: 'quay', judged: { state: 'waits', question: 'High?' } }); thing('Mole wall', { project: 'mole', judged: { state: 'current' } }); thing('Pier wall', { project: 'pier', judged: { state: 'current', why: 'it is what stands there' } });
  thing('Paint', ...asked('Red?', 'Red?')); thing('Paint again', ...asked('Blue?', 'Red?'));
  thing('Chart', { version: '4', judged: { state: 'current' }, moved: { version: { id: '7' } } });
  thing('Logbook', { judged: { state: 'current' }, source: { paths }, moved });
  thing('Answered and moved', ...asked('Red?', 'Red?', { source: { paths }, moved }));
  thing('Whole tree', { judged: { state: 'current' }, source: { paths, whole: true }, moved });
  thing('Newcomer', {});
  const page = await dpage(true, { isolated: true });
  try {
    await page.evaluate(() => { window.__canvas.setView('agents'); });
    await page.click('#mesh-made [data-command="wb-made-all"]');
    const rows = await page.$$eval('.made-all .made', all => all.map(r => [r.querySelector('.made-title')!.textContent, r.closest<HTMLElement>('[data-state]')!.dataset.state, ...[...r.querySelectorAll(':scope > p:not(.made-place)')].map(p => p.textContent)].join(' | ')));
    const stand = (label: string, ...want: string[]) => check('N115: ' + label, want.every(w => rows.includes(w)), rows);
    stand('what was replaced names the newest in its place, through a chain', 'First plan | replaced | Replaced by Third plan', 'Second plan | replaced | Replaced by Third plan', 'Third plan | current');
    stand('and through one that is gone', 'First sign | replaced | Replaced by Third sign', 'Third sign | current');
    stand('one whose replacement is gone stands again', 'Lone lamp | current');
    check('N115: what is gone is not in the list', rows.length === 18 && !rows.some(r => /^(Second sign|Later lamp)/.test(r)), rows);
    stand('two that name each other are not replaced', 'This door | current | Replaces That door', 'That door | current');
    stand('what belongs to a project that rests is parked, whatever it asks', 'Quay wall | parked | Its project is on hold', 'Mole wall | parked | Its project was cancelled', 'Pier wall | current | It is what stands there');
    stand('a question that was answered does not wait, and a new one does', 'Paint | current | Answered: Red?', 'Paint again | waits | Blue?');
    stand('a newer version or newer commits make it out of date', 'Chart | outdated | It is at version 7 now, and this record tells of version 4', 'Logbook | outdated | Commits to tide.ts, log.md since 2026-12-20', 'Answered and moved | outdated | Commits to tide.ts, log.md since 2026-12-20 | Answered: Red?');
    stand('but not newer commits where the whole source counts, which it says', 'Whole tree | current | Its source has changed since 2026-12-20');
    stand('what nobody judged says so', 'Newcomer | unjudged');
  } finally { await page.close(); }
}));
