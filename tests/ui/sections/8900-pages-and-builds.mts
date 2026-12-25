import { dpage } from '../daemon.mts';
import { withRecordService } from '../record-service.mts';
import { check, section, shot, until } from '../shared.mts';

await section('N115 pages and builds that agents made, by state', () => withRecordService(async brain => {
  const id = (n: number) => `0194a000-0000-7000-8000-0000000089${String(n).padStart(2, '0')}`, day = (n: number) => new Date(Date.now() - n * 86400000).toISOString();
  const evil = '<img src=x onerror="window.__xss=1">';
  const thing = (n: number, title: string, state: string, days: number, open: object, extra = {}) => ({
    id: id(n), title, about: `About ${title}`, type: 'page', state, question: null, why: null, remark: null, replaced_by: null, replaces: [], project: 'harbour', version: null, open, changed_at: day(days), news: null as string | null, ...extra,
  });
  brain.artifacts.push(
    thing(1, 'Two harbour maps', 'waits', 3, { url: 'https://pages.example/maps' }, { question: 'The blue one or the grey one?', news: 'new' }),
    thing(2, 'Names for the boats', 'waits', 1, { url: 'javascript:window.__xss=1' }, { question: evil }),
    thing(3, 'Tide table', 'current', 0, { url: null, held: true }, { id: brain.record.id, news: 'changed', version: '4', replaces: [{ id: id(6), title: 'First tide table' }] }),
    thing(4, 'How the pier was built', 'current', 9, { host: 'box-a', path: '/srv/films/pier.mp4' }, { type: 'film' }),
    thing(5, 'Berth plan', 'outdated', 500, { url: 'https://pages.example/berths' }, { why: 'commits to plan/ since 2026-12-20', remark: 'its folder has moved' }),
    thing(6, 'First tide table', 'replaced', 20, { url: 'https://pages.example/first' }, { why: 'replaced by Tide table' }),
    thing(7, 'Crane game', 'parked', 60, { host: 'box-b', path: '/srv/crane' }, { type: 'build', why: 'the project rests' }),
    thing(8, 'Buoy list', 'half_done', 2, { url: 'https://pages.example/buoys' }),
  );
  const page = await dpage(true, { isolated: true });
  const texts = (box: string) => page.$$eval(box + ' .made', all => all.map(r => [...r.children].filter(e => !e.matches('.fin-acts')).map(e => e.textContent).join(' | ')));
  const inBox = (n: number) => `#mesh-made .made[data-id="${id(n)}"]`, press = (sel: string, command: string) => page.click(`${sel} [data-command="${command}"]`);
  const settled = async (n: number) => { await until(async () => (await texts('#mesh-made')).length === n, 8000); return texts('#mesh-made'); };
  const toast = (say: RegExp) => until(() => page.$eval('#toast', (e, s) => new RegExp(s).test(e.textContent || ''), say.source), 8000);
  try {
    await page.evaluate(() => { window.__canvas.setView('agents'); });
    const top = await settled(3);
    check('N115: what waits for the owner is first, with its question, then the news', /^Names for the boats \| Waits for you · page · harbour · .+ \| <img/.test(top[0]!) && /^Two harbour maps \| new · Waits for you · .+ \| The blue one or the grey one\?/.test(top[1]!) && /^Tide table \| changed · Current · page · harbour · version 4 · today .+ \| About Tide table \| Replaces First tide table$/.test(top[2]!), JSON.stringify(top));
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
    check('N115: each says why, its remark, its date and where it is', /Berth plan \| Out of date · page · harbour · [^|]*20\d\d \| About Berth plan \| Commits to plan\/ since 2026-12-20 \| Its folder has moved/.test(all) && /How the pier was built \| Current · film [^|]*\| About [^|]*\| On box-a: \/srv\/films\/pier\.mp4/.test(all), all);
    check('N115: what agents wrote is text', !await page.evaluate(() => (window as { __xss?: number }).__xss) && !await page.$('.made img'));
    await page.click('.made-all [data-state="parked"] summary');
    await shot(page, 'pages-and-builds-by-state');
    await page.click('.made-all [data-state="outdated"] summary');
    // It was written to since the list was read: nothing is settled, and the new question shows.
    brain.rewrite(brain.artifacts[0]!, { question: 'Blue, grey or green?' });
    await page.focus(inBox(1) + ' [data-command="wb-made-answered"]');
    await page.keyboard.down('Enter');
    await toast(/written to since/);
    await until(async () => (await texts('#mesh-made')).some(t => /green\?/.test(t)), 8000);
    // The key is still held down, and the new question's button has the focus.
    await page.waitForFunction(sel => document.activeElement === document.querySelector(sel) && !document.querySelector('#mesh-made .busy'), inBox(1) + ' [data-command="wb-made-answered"]');
    await page.keyboard.down('Enter'); await page.keyboard.up('Enter');
    await page.waitForTimeout(500);
    check('N115: a question that changed meanwhile is shown again, and a held key does not answer it', brain.settled.length === 0, JSON.stringify(brain.settled));
    check('N115: what was folded or unfolded stays so when the list is read again', (await heads()).slice(2).join() === 'Out of date (1) folded,Half done (1),Replaced (1) folded,Parked (1)', (await heads()).join());
    await press(inBox(1), 'wb-made-answered'); await settled(2);
    await press(inBox(2), 'wb-made-not-needed'); await settled(1);
    check('N115: “Answered” and “Not needed” tell Brain, and it waits no longer', brain.settled.join() === `${id(1)} answered,${id(2)} not needed` && (await heads())[0] === 'Current (4)', brain.settled.join() + ' ' + (await heads()).join());
    await page.click('#mesh-made .made .made-title');
    await until(() => page.$eval('#records-detail', (e, id) => (e as HTMLElement).dataset.recordId === id, brain.record.id), 8000);
    check('N115: a page that Brain holds opens as its record', await page.isVisible('#v-records'));
    await page.evaluate(() => { window.__canvas.setView('agents'); });
    await press('#mesh-made', 'wb-made-seen'); await settled(0);
    check('N115: “Seen” takes it off the news, and the way to all of them stays', brain.settled.at(-1) === brain.record.id + ' seen' && await page.isVisible('#mesh-made [data-command="wb-made-all"]'), brain.settled.join());
    await page.evaluate(() => { if (document.body.classList.contains('side-open')) window.__canvas.toggleDockTerm(); });
    await page.setViewportSize({ width: 390, height: 844 });
    // The whole list is still open, so here it hides the sessions and its own button.
    await page.click('#mesh-detail .mesh-back');
    await press('#mesh-made', 'wb-made-all');
    check('N115: on a phone the list has the screen, and fits', await page.isVisible('.made-all') && !await page.isVisible('#mesh-list') && await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth && [...document.querySelectorAll('.made-all .made')].every(e => e.scrollWidth <= e.clientWidth + 1)));
    await shot(page, 'pages-and-builds-phone');
    // The button is gone when its question is answered: the keyboard goes to the group where the row is now, not to Back.
    brain.artifacts[0]!.state = 'waits';
    await page.evaluate(() => { document.dispatchEvent(new Event('visibilitychange')); });
    const answered = `.made-all [data-id="${id(1)}"] [data-command="wb-made-answered"]`;
    await page.focus(answered); await page.keyboard.press('Enter');
    await page.waitForSelector(answered, { state: 'detached' });
    const at = await page.evaluate(() => document.activeElement?.textContent);
    check('N115: after an answer the keyboard is at the group that the row moved to', at === 'Current (4)', String(at));
    await page.click('#mesh-detail .mesh-back');
    check('N115: and Back leads to the sessions', await page.isVisible('#mesh-list') && !await page.$('.made-all'));
    check('N115: which keep their height on the phone too', await roomy() === true, String(await roomy()));
    // Older pages are told of all at once: Brain counts none of them as news.
    for (let n = 10; n < 80; n++) brain.artifacts.push(thing(n, `Older page ${n}`, 'unjudged', n, { url: `https://pages.example/${n}` }));
    await page.reload(); await until(() => page.evaluate(() => window.__canvas?.BOOTED && window.__perf?.frame?.ready), 30000); await page.evaluate(() => { window.__canvas.setView('agents'); });
    await until(() => page.$eval('#mesh-made', e => /All 78 by state/.test(e.textContent || '')), 8000);
    check('N115: many that nobody has judged do not come on top', !(await texts('#mesh-made')).length, JSON.stringify(await texts('#mesh-made')));
    await press('#mesh-made', 'wb-made-all');
    check('N115: they are all in the whole list, before the folded ones', (await heads()).slice(-4).join() === 'Not judged (70),Half done (1),Replaced (1) folded,Parked (1) folded' && (await texts('.made-all')).length === 78, (await heads()).join());
    await page.click('#mesh-detail .mesh-back'); await page.waitForSelector('#mesh-made');
    brain.setArtifactsAvailable(false);
    await page.evaluate(() => { document.dispatchEvent(new Event('visibilitychange')); });
    await page.waitForSelector('#mesh-made', { state: 'hidden' });
    check('N115: with an older Brain, which has no such list, the group is not there', await page.isVisible('#mesh-list'));
  } finally { await page.close(); }
}));
