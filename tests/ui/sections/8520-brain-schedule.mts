import type { Page } from 'playwright-core';
import { ReviewBrain, basic, open, pickDeck, reveal, reviewPage, text, uuid } from '../review-brain.mts';
import { check, section } from '../shared.mts';

// The cases and their values are second-brain's own, from tests/test_due.py of second-brain 0.25.0.
const HOUR = 3600000, DAY = 24 * HOUR;
const START = Date.parse('2022-11-29T12:30:00Z');
const iso = (at: number) => new Date(at).toISOString();
const at4 = (at: number, days: number) => Date.parse(iso(at).slice(0, 10) + 'T04:00:00Z') + days * DAY;
const setTime = (p: Page, at: number) => p.clock.setFixedTime(at);
const list = async (p: Page, at: number): Promise<string[]> => {
  await setTime(p, at);
  const lines: string = await p.evaluate(() => window.__canvas.AGENT_TOOLS.find((t: AgentTool) => t.name === 'list_due').run({ limit: 1000 }));
  return lines.split('\n').map(line => line.split(' ')[0]!);
};

/* Cards that second-brain says come back at a time: each is not due a second before it, and due then. */
class Returns {
  brain = new ReviewBrain(); due: { id: string; what: string; at: number }[] = [];
  add(what: string, reviews: [grade: number, at: number][], at: number) {
    const c = basic(this.brain.cards.length + 1, what, 'answer');
    this.brain.cards.push(c);
    for (const [grade, made] of reviews) this.brain.seed({ card: c.id, grade, reviewed_at: iso(made) });
    this.due.push({ id: c.id, what, at });
  }
  async wrong(p: Page) {
    const out: string[] = [];
    for (const { id, what, at } of this.due) {
      const early = (await list(p, at - 1000)).includes(id), then = (await list(p, at)).includes(id);
      if (early || !then) out.push(`${what}: ${early ? 'due before' : 'not due at'} ${iso(at)}`);
    }
    return out;
  }
}

await section('Review brings a card back when second-brain does (N106)', async () => {
  const published = new Returns();
  const grades = [3, 3, 3, 3, 3, 3, 1, 1, 3, 3, 3, 3, 3], days = [0, 2, 11, 46, 163, 498, 0, 0, 2, 4, 7, 12, 21];
  let made = START;
  const reviews: [number, number][] = [];
  for (const [i, grade] of grades.entries()) {
    reviews.push([grade, made]);
    published.add(`the published intervals, review ${i + 1}`, [...reviews], grade === 1 ? made + 600000 : at4(made, days[i] || 2));
    made += days[i] ? days[i] * DAY : 600000;
  }
  const mixed: [number, number][] = []; made = START;
  for (const [grade, after, interval] of [[2, 0, 1], [3, 1, 5], [4, 4, 24], [1, 30, 0], [2, 0, 2], [2, 3, 4], [4, 5, 12], [3, 60, 36]]) {
    made += after! * DAY; mixed.push([grade!, made]);
    published.add(`hard, easy and lapses, review ${mixed.length}`, [...mixed], interval ? at4(made, interval) : made + 600000);
  }
  published.add('again at a time before there were any', [[1, Date.parse('0001-01-01T00:00:00Z')]], Date.parse('1970-01-01T00:10:00Z'));
  const p = await reviewPage(undefined, 'UTC');
  try {
    await setTime(p, START);
    await published.brain.install(p); await open(p);
    const wrong = await published.wrong(p);
    check('A card comes back after the intervals second-brain is tested with', !wrong.length, wrong);
  } finally { await p.close(); }

  const morning = new Returns();
  for (const made of ['2026-06-10T03:00:00Z', '2026-06-10T20:00:00Z', '2026-06-10T23:30:00Z', '2026-06-11T02:59:59Z']) {
    morning.add(`hard at ${made}`, [[2, Date.parse(made)]], Date.parse('2026-06-11T03:00:00Z'));
  }
  morning.add('hard as the day begins', [[2, Date.parse('2026-06-11T03:00:00Z')]], Date.parse('2026-06-12T03:00:00Z'));
  morning.add('hard before the clocks go forward', [[2, Date.parse('2026-03-28T21:00:00Z')]], Date.parse('2026-03-29T03:00:00Z'));
  morning.add('hard before the clocks go back', [[2, Date.parse('2026-10-24T20:00:00Z')]], Date.parse('2026-10-25T04:00:00Z'));
  morning.add('again before the day begins', [[1, Date.parse('2026-06-11T02:55:00Z')]], Date.parse('2026-06-11T03:05:00Z'));
  const q = await reviewPage(undefined, 'Europe/Dublin');
  try {
    await setTime(q, START);
    await morning.brain.install(q); await open(q);
    const wrong = await morning.wrong(q);
    check('A day begins at 04:00 where the owner is, also when the clocks change', !wrong.length, wrong);
  } finally { await q.close(); }
});

await section('Review counts the days between reviews as second-brain does (N106)', async () => {
  const first = '2026-06-10T20:00:00Z', spring = '2026-03-28T04:00:00Z';
  const cases = [
    ['the same evening', first, '2026-06-11T02:00:00Z', 0], ['the next morning', first, '2026-06-11T07:00:00Z', 1],
    ['the morning after that', first, '2026-06-12T07:00:00Z', 2], ['the morning after the clocks went forward', spring, '2026-03-29T03:00:00Z', 1],
  ] as const;
  const decks = cases.map(([title], i) => ({ id: uuid(700 + i), title }));
  const brain = new ReviewBrain(cases.map(([title], i) => basic(i + 1, title, 'answer', { decks: [decks[i]!.id] })), decks);
  for (const [i, [, a, b]] of cases.entries()) for (const made of [a, b]) brain.seed({ card: brain.cards[i]!.id, grade: 3, reviewed_at: made });
  const p = await reviewPage(undefined, 'Europe/Dublin');
  try {
    await setTime(p, Date.parse('2026-12-01T12:00:00Z'));
    await brain.install(p);
    const shown: Record<string, string> = {};
    for (const [title] of cases) {
      await pickDeck(p, title);
      await p.locator('#rv-face').getByText(title, { exact: true }).waitFor();
      shown[title] = await p.evaluate(() => { const s = [...document.querySelectorAll('#rv-state span')].map(x => x.textContent); return s[s.indexOf('stability S') + 1]!; });
    }
    // What second-brain's remember() makes of good after good at 0, 1 and 2 days.
    const stability = ['2.31 d', '7.32 d', '10.96 d'];
    check('Good after good is worth what the owner\'s days say', cases.every(([title, , , days]) => shown[title] === stability[days]), shown);
  } finally { await p.close(); }
});

await section('Review lifts, orders and counts as second-brain does (N106)', async () => {
  const now = Date.parse('2026-06-10T12:00:00Z'), ago = (ms: number) => now - ms, MIN = 60000;
  const names = ['new', 'later', 'two days', 'one day', 'slightly', 'very', 'learning', 'waiting', 'second'];
  const ordered = new ReviewBrain(names.map((name, i) => basic(i + 1, name, 'answer')));
  const id = (name: string) => ordered.cards.find(c => c.title === name)!.id;
  for (const [name, grade, made] of [['later', 3, ago(DAY)], ['two days', 3, ago(2 * DAY)], ['one day', 2, ago(DAY)], ['slightly', 4, ago(11 * DAY)],
    ['very', 2, ago(3 * DAY)], ['learning', 1, ago(11 * MIN)], ['waiting', 1, ago(5 * MIN)]] as const) ordered.seed({ card: id(name), grade, reviewed_at: iso(made) });
  const p = await reviewPage(undefined, 'UTC');
  try {
    await setTime(p, now);
    await ordered.install(p); await open(p);
    const order = (await list(p, now)).map(x => ordered.cards.find(c => c.id === x)?.title);
    check('Learning cards come first, then the most overdue for their interval, then new ones',
      order.join() === 'learning,very,slightly,one day,two days,new,second', order);
  } finally { await p.close(); }

  const cases: [name: string, due: boolean, reviews: [number, number, received?: number][]][] = [
    ['suspended, then graded', true, [[-1, ago(60 * MIN)], [1, ago(30 * MIN)]]],
    ['suspended after a grade that came late', false, [[-1, ago(30 * MIN)], [1, ago(60 * MIN)]]],
    ['buried after a grade that came late', false, [[-2, ago(30 * MIN)], [1, ago(60 * MIN)]]],
    ['suspended, buried', false, [[2, ago(5 * DAY)], [-1, ago(40 * MIN)], [-2, ago(30 * MIN)]]],
    ['buried this morning', false, [[-2, ago(3 * HOUR)]]],
    ['buried last night', true, [[-2, ago(9 * HOUR)]]],
    ['again yesterday and good today', false, [[1, ago(DAY)], [3, ago(5 * MIN)]]],
    ['again and good an hour ago', false, [[1, ago(70 * MIN)], [3, ago(60 * MIN)]]],
    ['a time after second-brain received it', true, [[3, Date.parse('9999-12-31T23:59:59Z'), ago(3 * DAY)]]],
  ];
  const brain = new ReviewBrain(cases.map(([name], i) => basic(i + 1, name, 'answer')));
  for (const [i, [, , reviews]] of cases.entries()) for (const [grade, made, received] of reviews) {
    brain.seed({ card: brain.cards[i]!.id, grade, reviewed_at: iso(made), ...(received && { received_at: iso(received) }) });
  }
  const q = await reviewPage(undefined, 'UTC');
  try {
    await setTime(q, now);
    await brain.install(q); await open(q);
    const due = await list(q, now), wrong = cases.filter(([, want], i) => due.includes(brain.cards[i]!.id) !== want).map(([name, want]) => `${name}: ${want ? 'not due' : 'due'}`);
    check('A later grade ends a suspension, a burial ends with the day, and no grade but again comes back the same day', !wrong.length, wrong);
  } finally { await q.close(); }

  const known = new ReviewBrain([basic(1, 'well known', 'answer', { decks: [uuid(801)] }), basic(2, 'never seen', 'answer', { decks: [uuid(802)] })],
    [{ id: uuid(801), title: 'known' }, { id: uuid(802), title: 'unseen' }]);
  known.seed({ card: known.cards[0]!.id, grade: 4, reviewed_at: iso(ago(80 * DAY)) });
  known.seed({ card: known.cards[0]!.id, grade: 3, reviewed_at: iso(ago(70 * DAY)) });
  const r = await reviewPage(undefined, 'UTC');
  try {
    await setTime(r, now);
    await known.install(r);
    const buttons = async (deck: string) => { await pickDeck(r, deck); await reveal(r); return Promise.all([1, 2, 3, 4].map(g => text(r, '#rv-iv' + g))); };
    const unseen = await buttons('unseen');
    check('The buttons of a new card say ten minutes, one, two and eight days', unseen.join() === '10 min,1d,2d,8d', unseen);
    const lapse = await buttons('known').catch(() => ['not due']);
    check('Again on a well-known card says ten minutes too', lapse[0] === '10 min', lapse);
  } finally { await r.close(); }
});
