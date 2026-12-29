import type { Page } from 'playwright-core';
import { ReviewBrain, basic, grade, open, reviewPage, text } from '../review-brain.mts';
import { check, section, sleep, until } from '../shared.mts';

const MIN = 60000, DAY = 24 * 60 * MIN;
const typed = (n: number, front: string) => basic(n, front, 'answer', { props: { card_kind: 'type' } });
const face = (p: Page) => p.locator('#rv-face').innerText();
const shows = (p: Page, front: string) => p.locator('#rv-face').getByText(front, { exact: true }).waitFor({ timeout: 5000 }).then(() => true, () => false);
const nothing = (p: Page) => p.locator('#rv-done-box').waitFor();
const retention = (p: Page, value: string) => p.locator('#rv-ret').fill(value);
const hide = (p: Page, hidden: boolean) => p.evaluate(hidden => {
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
  document.dispatchEvent(new Event('visibilitychange'));
}, hidden);

await section('With nothing left, Review shows the next card when it comes due (N106)', async () => {
  const brain = new ReviewBrain([typed(1, 'A'), typed(2, 'B')]);
  const p = await reviewPage(page => page.clock.install());
  try {
    await brain.install(p); await open(p);
    await grade(p, 'A', '1');
    await shows(p, 'B');
    await p.locator('#rv-typein').fill('half an ans');
    await p.clock.fastForward(11 * MIN);
    check('A card that comes due does not take the place of the one being answered', await face(p) === 'B' && await p.locator('#rv-typein').inputValue() === 'half an ans', await face(p));
    await p.locator('#rv-typein').press('Enter'); await p.locator('#v-review').focus(); await p.keyboard.press('1');
    check('It is next', await shows(p, 'A'), await face(p));
    await grade(p, 'A', '1');
    await nothing(p);
    await p.clock.fastForward(9 * MIN);
    check('Nothing is shown before a card is due', await p.locator('#rv-done-box').isVisible(), await face(p));
    await p.clock.fastForward(MIN + 5000);
    check('The card appears when its ten minutes are over', await shows(p, 'B'), await face(p));
    if (await p.locator('#rv-done-box').isVisible()) await open(p); // Without the repair, go on all the same.
    await p.locator('#rv-pending').waitFor({ state: 'hidden' });
    const answer = Promise.withResolvers<void>(); brain.holdAnswer = answer.promise;
    await grade(p, 'B', '1'); await shows(p, 'A');
    await p.locator('#v-review').focus(); await p.locator('#rv-log').getByText('waiting').waitFor();
    answer.resolve(); await p.locator('#rv-log').getByText('waiting').waitFor({ state: 'detached' });
    const at = await p.evaluate(() => document.activeElement?.id);
    check('second-brain\'s answer to a grade leaves the keyboard where it is', at === 'v-review', at);
    await grade(p, 'A', '1');
    await nothing(p);
    await p.locator('#rv-pending').waitFor({ state: 'hidden' }); // second-brain's answer to a grade draws the view too.
    await hide(p, true);
    await p.clock.fastForward(12 * MIN); await sleep(300);
    check('A page that is not seen draws nothing', await p.locator('#rv-done-box').isVisible(), await face(p));
    await hide(p, false);
    check('and shows the card once it is seen again', await shows(p, 'B'), await face(p));
  } finally { await p.close(); }
});

await section('The retention slider moves the queue, not the card on the screen (N106)', async () => {
  // Good a day ago: due after two days at 0.90, after one at 0.97.
  const brain = new ReviewBrain([typed(1, 'known'), typed(2, 'learning')]);
  brain.seed({ card: brain.cards[0]!.id, grade: 3, reviewed_at: new Date(Date.now() - DAY).toISOString() });
  const p = await reviewPage();
  try {
    await brain.install(p); await open(p);
    await grade(p, 'learning');
    await nothing(p);
    await until(() => brain.reviews.length === 2);
    await retention(p, '0.97');
    check('A card that the slider makes due appears', await shows(p, 'known'), await face(p));
    check('and is counted', await text(p, '#rv-due') === '1', await text(p, '#rv-due'));
  } finally { await p.close(); }

  const other = new ReviewBrain([typed(1, 'first'), typed(2, 'second')]);
  other.seed({ card: other.cards[0]!.id, grade: 1, reviewed_at: new Date(Date.now() - 11 * MIN).toISOString() });
  other.seed({ card: other.cards[1]!.id, grade: 3, reviewed_at: new Date(Date.now() - DAY).toISOString() });
  const q = await reviewPage();
  try {
    await other.install(q); await open(q);
    await shows(q, 'first');
    await retention(q, '0.97');
    other.writesDown = true;
    await grade(q, 'first');
    await shows(q, 'second');
    await q.locator('#rv-typein').fill('half an ans');
    await retention(q, '0.9');
    check('The count follows the slider', await text(q, '#rv-due') === '0', await text(q, '#rv-due'));
    other.writesDown = false;
    await q.evaluate(() => window.dispatchEvent(new Event('online')));
    await q.locator('#rv-pending').waitFor({ state: 'hidden' });
    check('A card that the slider makes not due stays until it is answered', await face(q) === 'second' && await q.locator('#rv-typein').inputValue() === 'half an ans', await face(q));
    await q.locator('#rv-modes [data-mode="basic"]').click(); await sleep(300);
    check('also when the way to answer changes', await face(q) === 'second', await face(q));
  } finally { await q.close(); }
});

await section('The wait for the next card does not run on without a pause (N106)', async () => {
  // 02:00 for the second time on 30 September 1969: at 24:00 the clock went back a day, so that day's 04:00 is past.
  const p = await reviewPage(page => page.clock.install({ time: '1969-09-30T14:00:00Z' }), 'Pacific/Kwajalein');
  try {
    await new ReviewBrain([]).install(p);
    await p.evaluate(() => {
      const set = window.setTimeout, waits: number[] = [];
      Object.assign(window, { waits, setTimeout: (f: TimerHandler, ms?: number, ...rest: unknown[]) => { waits.push(ms ?? 0); return set(f, ms, ...rest); } });
    });
    await open(p); await nothing(p); await sleep(500);
    const past = await p.evaluate(() => (window as unknown as { waits: number[] }).waits.filter(ms => ms < 0).length);
    check('A wait is never for a time that is past', past === 0, past);
  } finally { await p.close(); }
});
