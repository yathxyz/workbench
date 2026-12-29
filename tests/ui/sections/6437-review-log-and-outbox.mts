import type { Page } from 'playwright-core';
import { ReviewBrain, basic, grade, logOf, open, pickDeck, reviewPage, text, twoTabs, uuid, type FakeDeck } from '../review-brain.mts';
import { check, section, sleep, until } from '../shared.mts';

// How Review reads second-brain's review log (undo, order, bad times) and how its outbox keeps and sends reviews.
const DAY = 86400000, ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;
const pending = (p: Page) => p.locator('#rv-pending');
const online = (p: Page) => p.evaluate(() => window.dispatchEvent(new Event('online')));
const outboxKeys = (p: Page) => p.evaluate(() => Object.keys(localStorage).filter(k => k.startsWith('wb-review-outbox:')));
/* One deck per card, so that picking the deck shows that card. */
function oneEach(fronts: string[]) {
  const decks: FakeDeck[] = fronts.map((f, i) => ({ id: uuid(700 + i), title: f }));
  return { decks, cards: fronts.map((f, i) => basic(i + 1, f, 'answer', { decks: [decks[i].id] })) };
}
const stateRows = async (p: Page) => {
  const cells = await p.locator('#rv-state span').allInnerTexts(), rows: Record<string, string> = {};
  for (let i = 0; i + 1 < cells.length; i += 2) rows[cells[i]] = cells[i + 1];
  return rows;
};

await section('Each waiting review is kept on its own, and said to be unsaved when the browser cannot keep it', async () => {
  const cards = [basic(1, 'Ares', 'war'), basic(2, 'Hera', 'marriage')];
  const brain = new ReviewBrain(cards);
  const [p, q, close] = await twoTabs();
  try {
    for (const tab of [p, q]) { await brain.install(tab); await open(tab); }
    // A tab that is still loading when the other grades reads that review too, and offers the next card.
    for (const tab of [p, q]) await tab.locator('#rv-face').getByText('Ares', { exact: true }).waitFor();
    brain.writesDown = true;
    await grade(p, 'Ares');
    await grade(q, 'Ares');
    await pending(q).getByText(/^2 reviews waiting to send/).waitFor();
    check('Two tabs each keep their review, one stored key per review', (await outboxKeys(p)).length === 2, await outboxKeys(p));
    brain.writesDown = false;
    await online(q); await online(p);
    await until(() => brain.reviews.length === 2);
    await sleep(300);
    check('Both reach second-brain, each once', brain.reviews.length === 2 && new Set(brain.reviews.map(r => r.id)).size === 2 && (await outboxKeys(p)).length === 0);
  } finally { await close(); }

  const full = new ReviewBrain([basic(1, 'Ares', 'war')]);
  const r = await reviewPage(page => page.addInitScript(() => {
    const set = Storage.prototype.setItem;
    Storage.prototype.setItem = function (k: string, v: string) { if (k.startsWith('wb-review-outbox:')) throw new DOMException('full', 'QuotaExceededError'); return set.call(this, k, v); };
  }));
  try {
    await full.install(r); await open(r);
    full.writesDown = true;
    await grade(r, 'Ares');
    await pending(r).getByText(/^1 review waiting to send/).waitFor();
    check('A review the browser cannot store says it is not saved on this device', (await text(r, '#rv-pending')).includes('not saved on this device'), await text(r, '#rv-pending'));
  } finally { await r.close(); }
});

await section('Review reads the history even when the decks fail, and grades nothing without it', async () => {
  const cards = [basic(1, 'graded today', 'yes'), basic(2, 'never graded', 'no')];
  const brain = new ReviewBrain(cards);
  brain.seed({ card: cards[0].id, grade: 3, reviewed_at: new Date(Date.now() - 60000).toISOString() });
  brain.decksDown = true;
  const p = await reviewPage();
  try {
    await brain.install(p); await open(p);
    await p.locator('#rv-face').getByText('never graded', { exact: true }).waitFor();
    check('Without decks the card graded today is not due again', await text(p, '#rv-due') === '1' && (await logOf(p, cards[0].id)).length === 1 &&
      (await text(p, '#rv-source')).includes('second-brain is unavailable'), await text(p, '#rv-source'));
  } finally { await p.close(); }

  const down = new ReviewBrain(cards);
  down.reviewsDown = true;
  const q = await reviewPage();
  try {
    await down.install(q); await open(q);
    await q.locator('#rv-done-box').waitFor();
    const head = await text(q, '#rv-done-head');
    await q.locator('#v-review').focus(); await q.keyboard.press('Space'); await q.keyboard.press('3'); await sleep(200);
    check('Without the history no card is offered to grade, and the view says why',
      head.startsWith('second-brain\'s review history cannot be read, so grading is off: second-brain is unavailable') && await q.locator('#rv-reveal').isHidden() && !down.posts.length, head);
    down.reviewsDown = false;
    await q.locator('#rv-reload').click();
    await q.locator('#rv-face').getByText('graded today', { exact: true }).waitFor();
    check('Once the history reads, grading is back', await q.locator('#rv-reveal').isVisible());
  } finally { await q.close(); }
});

await section('An undo takes back the one event before it, in the order second-brain received them', async () => {
  const { decks, cards } = oneEach(['received out of time', 'undo of a flag', 'refused with its undo']);
  const brain = new ReviewBrain(cards, decks), base = Date.now() - 40 * DAY, at = (ms: number) => new Date(base + ms).toISOString();
  // Received: easy (day 10), again (day 0), undo (day 11). The undo takes back the again, the last received.
  brain.seed({ card: cards[0].id, grade: 4, reviewed_at: at(10 * DAY) });
  brain.seed({ card: cards[0].id, grade: 1, reviewed_at: at(0) });
  brain.seed({ card: cards[0].id, grade: 0, reviewed_at: at(11 * DAY) });
  // good, suspend, undo: the undo lifts the suspension and keeps the grade.
  brain.seed({ card: cards[1].id, grade: 3, reviewed_at: at(0) });
  brain.seed({ card: cards[1].id, grade: -1, reviewed_at: at(60000) });
  brain.seed({ card: cards[1].id, grade: 0, reviewed_at: at(120000) });
  const p = await reviewPage();
  try {
    await brain.install(p);
    await pickDeck(p, 'received out of time');
    await p.locator('#rv-state span').first().waitFor();
    const want = await p.evaluate(t => window.__canvas.FSRS.state([{ id: 'x', card: 'x', grade: 4, reviewed_at: t }]).s.toFixed(2) + ' d', at(10 * DAY));
    const rows = await stateRows(p);
    check('The undo took back the review received last, not the latest in time', rows['stability S'] === want && rows.reviews === '1', { rows, want });
    await pickDeck(p, 'undo of a flag');
    await p.locator('#rv-face').getByText('undo of a flag', { exact: true }).waitFor();
    check('An undo after a suspend lifts only the suspend', (await stateRows(p)).reviews === '1' && await text(p, '#rv-due') === '1');

    await pickDeck(p, 'refused with its undo');
    brain.writesDown = true;
    await grade(p, 'refused with its undo');
    await p.keyboard.press('u');
    await pending(p).getByText(/^2 reviews waiting to send/).waitFor();
    brain.writesDown = false;
    const tries = brain.posts.length;
    brain.refuse.push({ status: 404, body: { error: 'review 1: there is no such card' } });
    await online(p);
    await pending(p).waitFor({ state: 'hidden' });
    await sleep(300);
    const sent = brain.posts.slice(tries);
    check('A refused review takes its queued undo with it, and the undo was sent without its local link',
      !brain.reviews.some(r => r.card === cards[2].id) && sent.length === 1 && sent[0].length === 2 &&
      Object.keys(sent[0][1]).sort().join() === 'card,grade,id,reviewed_at' && (await logOf(p, cards[2].id)).length === 0, sent);
  } finally { await p.close(); }
});

await section('Only second-brain\'s answer naming a review takes it out of the outbox', async () => {
  const brain = new ReviewBrain([basic(1, 'Ares', 'war'), basic(2, 'Hera', 'marriage')]);
  const p = await reviewPage();
  try {
    await brain.install(p); await open(p);
    brain.htmlOnce = true;
    await grade(p, 'Ares');
    await pending(p).getByText(/^1 review waiting to send/).waitFor();
    check('A 200 that is not second-brain\'s answer keeps the review', !brain.reviews.length && (await outboxKeys(p)).length === 1);
    await until(() => brain.reviews.length === 1, 8000);
    await pending(p).waitFor({ state: 'hidden' });
    check('It is sent again with the same id, and counts once', brain.posts.length === 2 && brain.posts[0][0].id === brain.posts[1][0].id &&
      (await logOf(p, brain.reviews[0].card)).length === 1);
  } finally { await p.close(); }
});

await section('While sends fail, new reviews wait for the one retry; online sends at once', async () => {
  const brain = new ReviewBrain(['Ares', 'Hera', 'Zeus'].map((f, i) => basic(i + 1, f, 'a god')));
  const p = await reviewPage();
  try {
    await brain.install(p); await open(p);
    brain.writesDown = true;
    await grade(p, 'Ares');
    await until(() => brain.posts.length === 1);
    await grade(p, 'Hera');
    await sleep(500);
    check('A grade while a retry is pending does not send at once', brain.posts.length === 1 && (await text(p, '#rv-pending')).startsWith('2 reviews waiting'));
    await until(() => brain.posts.length === 2, 4000);
    check('The retry sends both together', brain.posts[1].length === 2, brain.posts);
    await grade(p, 'Zeus');
    await sleep(500);
    check('The next grade waits for the longer retry too', brain.posts.length === 2);
    brain.writesDown = false;
    await online(p);
    await until(() => brain.reviews.length === 3, 2000);
    check('Back online, all three go at once', brain.reviews.length === 3 && brain.posts.length === 3);
  } finally { await p.close(); }
});

await section('Cursors compare as numbers, and a list that does not move on is an error', async () => {
  const { decks, cards } = oneEach(['zero-padded cursor']);
  const brain = new ReviewBrain(cards, decks), t = new Date(Date.now() - DAY).toISOString();
  brain.seed({ card: cards[0].id, grade: 3, reviewed_at: t, cursor: '0009' });
  brain.seed({ card: cards[0].id, grade: 0, reviewed_at: t, cursor: '10' });
  const p = await reviewPage();
  try {
    await brain.install(p); await pickDeck(p, 'zero-padded cursor');
    await p.locator('#rv-state span').first().waitFor();
    check('0009 comes before 10, so the undo takes back the grade', (await stateRows(p)).state === 'new');
  } finally { await p.close(); }

  const stuck = new ReviewBrain([basic(1, 'Ares', 'war')]);
  stuck.seed({ card: stuck.cards[0].id, grade: 3, reviewed_at: t });
  stuck.stallCursor = '0';
  const q = await reviewPage();
  try {
    await stuck.install(q); await open(q);
    await q.locator('#rv-done-box').waitFor();
    const head = await text(q, '#rv-done-head');
    check('A page whose cursor does not move on stops the read and says so', head.includes('did not move past cursor 0') && stuck.reads.reviews === 1, head);
  } finally { await q.close(); }
});

await section('A review time that does not parse is left out once; times sent are ISO', async () => {
  const { decks, cards } = oneEach(['bad time']);
  const brain = new ReviewBrain(cards, decks), good = new Date(Date.now() - 30 * DAY).toISOString();
  const bad = crypto.randomUUID();
  brain.seed({ id: bad, card: cards[0].id, grade: 1, reviewed_at: 'last Tuesday' });
  brain.seed({ card: cards[0].id, grade: 4, reviewed_at: good });
  const p = await reviewPage(), warnings: string[] = [];
  p.on('console', m => { if (m.type() === 'warning' && m.text().includes(bad)) warnings.push(m.text()); });
  try {
    await brain.install(p); await pickDeck(p, 'bad time');
    await p.locator('#rv-state span').first().waitFor();
    const want = await p.evaluate(t => window.__canvas.FSRS.state([{ id: 'x', card: 'x', grade: 4, reviewed_at: t }]).s.toFixed(2) + ' d', good);
    await p.locator('#rv-reload').click(); await sleep(300);
    const rows = await stateRows(p);
    check('The card is scheduled from its other review, with one warning', rows['stability S'] === want && rows.reviews === '1' && warnings.length === 1, { rows, want, warnings });
    await grade(p, 'bad time');
    await until(() => brain.reviews.length === 3);
    check('A review sent carries reviewed_at as toISOString gives it', ISO.test(brain.reviews[2].reviewed_at), brain.reviews[2]);
  } finally { await p.close(); }
});

await section('Decks titled all, none or no deck are decks; :all and :none are the built-in filters', async () => {
  const all: FakeDeck = { id: 'dddddddd-0000-4000-8000-000000000001', title: 'all' };
  const noDeck: FakeDeck = { id: 'eeeeeeee-0000-4000-8000-000000000002', title: 'no deck' };
  const none: FakeDeck = { id: 'ffffffff-0000-4000-8000-000000000003', title: 'none' };
  const brain = new ReviewBrain([
    basic(1, 'in all', 'a', { decks: [all.id] }), basic(2, 'in no deck', 'b', { decks: [noDeck.id] }),
    basic(3, 'in none', 'c', { decks: [none.id] }), basic(4, 'in nothing', 'd'),
  ], [all, noDeck, none]);
  const p = await reviewPage();
  try {
    await brain.install(p); await open(p);
    await p.waitForFunction(() => document.querySelectorAll('#rv-deck option').length === 5);
    const options = await p.locator('#rv-deck option').evaluateAll(os => os.map(o => [(o as HTMLOptionElement).value, o.textContent]));
    check('The picker keeps the built-ins apart from decks of the same name',
      options.map(o => o[1]).join('|') === 'all decks|all|no deck (eeeeeeee)|none|no deck' && new Set(options.map(o => o[0])).size === 5 &&
      options[0][0] === ':all' && options[4][0] === ':none', options);
    const face = async (deck: string) => { await pickDeck(p, deck); return [await p.evaluate(() => window.__canvas.RV.deck), await text(p, '#rv-face'), await text(p, '#rv-due')]; };
    check('A title is a deck: "all" and "none" name the decks of that title',
      (await face('all')).join() === `${all.id},in all,1` && (await face('none')).join() === `${none.id},in none,1` && (await face('no deck')).join() === `${noDeck.id},in no deck,1`);
    check(':all and :none are every card and the cards in no deck', (await face(':none')).join() === ':none,in nothing,1' && (await face(':all'))[2] === '4');
    await p.locator('#rv-deck').selectOption(noDeck.id);
    await p.waitForFunction(id => window.__canvas.RV.deck === id, noDeck.id);
    const listed = await p.evaluate(() => window.__canvas.AGENT_TOOLS.find((t: AgentTool) => t.name === 'list_due').run({ deck: 'all' }));
    check('The picker and list_due reach the same decks', await text(p, '#rv-face') === 'in no deck' && listed.split('\n').length === 1 && listed.includes('in all'), listed);
  } finally { await p.close(); }
});
