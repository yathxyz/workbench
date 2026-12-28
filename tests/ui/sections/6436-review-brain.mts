import { ORIGIN } from '../daemon.mts';
import { withRecordService } from '../record-service.mts';
import { ReviewBrain, basic, grade, logOf, open, pickDeck, reveal, reviewPage, text, uuid, type FakeDeck } from '../review-brain.mts';
import { check, section, shot, sleep, until } from '../shared.mts';

// Review reads its cards, decks and reviews from second-brain through wb-web, and keeps the reviews it makes
// in the browser until second-brain has them.
const DAY = 86400000;

await section('Review says plainly when second-brain cannot be read or has no cards', async () => {
  const p = await reviewPage();
  try {
    // This harness has no second-brain configured.
    await open(p);
    await p.locator('#rv-done-box').waitFor();
    const head = await text(p, '#rv-done-head');
    check('Without a second-brain the view says so', head === 'second-brain is not configured' && await text(p, '#rv-source') === head && await text(p, '#rv-due') === '0', head);
    await new ReviewBrain([]).install(p);
    await p.locator('#rv-reload').click();
    await p.locator('#rv-done-head').getByText('There are no flashcards in second-brain.', { exact: true }).waitFor();
    check('An empty second-brain says there are no cards, and no sample deck appears',
      await text(p, '#rv-source') === 'second-brain · 0 cards' && await p.locator('#rv-deck option').count() === 1);
    await p.route(ORIGIN + '/api/cards', r => r.fulfill({ status: 503, json: { code: 'cards_not_configured',
      error: 'Workbench has no address for flashcards (services.workbench.brain.cardsUrl)' } }));
    await p.locator('#rv-reload').click();
    await p.locator('#rv-done-head').getByText('services.workbench.brain.cardsUrl').waitFor();
    await p.setViewportSize({ width: 390, height: 844 });
    await p.evaluate(() => { if (document.body.classList.contains('side-open')) window.__canvas.toggleDockTerm(); });
    await p.locator('#side').waitFor({ state: 'hidden' });
    check('On a phone the name of the missing setting is all to be read', await p.locator('#rv-done-box').evaluate(box => box.scrollWidth <= box.clientWidth));
    await shot(p, 'review-no-cards-phone');
  } finally { await p.close(); }
});

await section('The deck picker lists second-brain decks, a card under each of its decks, and cards in none', async () => {
  const p = await reviewPage();
  const greekA: FakeDeck = { id: 'aaaaaaaa-0000-4000-8000-000000000001', title: 'Greek' };
  const greekB: FakeDeck = { id: 'bbbbbbbb-0000-4000-8000-000000000002', title: 'Greek' };
  const maths: FakeDeck = { id: 'cccccccc-0000-4000-8000-000000000003', title: 'Maths' };
  const brain = new ReviewBrain([
    basic(1, 'alpha', 'first letter', { decks: [greekA.id, maths.id] }),
    basic(2, 'beta', 'no deck at all'),
    basic(3, 'gamma', 'third letter', { decks: [greekB.id] }),
    basic(4, 'retired card', 'not shown', { decks: [maths.id], props: { status: 'retired' } }),
    basic(5, 'active card', 'shown', { decks: [maths.id], props: { status: 'active' } }),
  ], [greekA, greekB, maths]);
  try {
    await brain.install(p);
    await open(p);
    await p.waitForFunction(() => document.querySelectorAll('#rv-deck option').length === 5);
    const options = await p.locator('#rv-deck option').allInnerTexts();
    check('Decks are listed by title, a short id telling two of one title apart, with "no deck" last',
      options.join('|') === 'all decks|Greek (aaaaaaaa)|Greek (bbbbbbbb)|Maths|no deck', options);
    check('All decks counts each active card once, and leaves out a card that is not active', await text(p, '#rv-due') === '4');
    const due = async (deck: string) => { await p.locator('#rv-deck').selectOption(deck); await p.waitForFunction(deck => window.__canvas.RV.deck === deck, deck); return [await text(p, '#rv-due'), await text(p, '#rv-face')]; };
    const [inA, inMaths, inNone] = [await due(greekA.id), await due(maths.id), await due(':none')];
    check('A card in two decks appears under each', inA[0] === '1' && inA[1] === 'alpha' && inMaths[0] === '2', { inA, inMaths });
    check('"no deck" holds the card in none', inNone[0] === '1' && inNone[1] === 'beta', inNone);
    await pickDeck(p, 'Maths');
    check('A deck target may name the deck by title, and the view keeps its id', await p.locator('#rv-deck').inputValue() === maths.id);
    const ambiguous = await p.evaluate(() => window.__canvas.openView('review', { kind: 'deck', id: 'Greek' }).then(() => 'opened', (e: Error) => e.message));
    check('A title two decks share names neither', ambiguous.includes('Greek') && await p.locator('#rv-deck').inputValue() === maths.id, ambiguous);
    const listed = await p.evaluate(id => window.__canvas.AGENT_TOOLS.find((t: AgentTool) => t.name === 'list_due').run({ deck: id }), greekB.id);
    check('list_due takes a deck by id', listed.includes('gamma') && listed.split('\n').length === 1 && listed.includes('[Greek (bbbbbbbb)]'), listed);
  } finally { await p.close(); }
});

await section('Cloze cards ask the numbered deletion, or every deletion without a number', async () => {
  const p = await reviewPage();
  const one: FakeDeck = { id: uuid(901), title: 'numbered' }, all: FakeDeck = { id: uuid(902), title: 'unnumbered' };
  const brain = new ReviewBrain([
    basic(1, 'The {{c1::mitochondrion}} is the {{c2::powerhouse}} of the cell', '', { title: 'Cell', decks: [one.id], props: { card_kind: 'cloze', cloze: 2 } }),
    basic(2, 'Water is {{c1::H2O}} and salt is {{c2::NaCl}}', '', { title: 'Formulas', decks: [all.id], props: { card_kind: 'cloze' } }),
  ], [one, all]);
  try {
    await brain.install(p);
    const face = async (deck: string) => {
      await pickDeck(p, deck);
      await p.locator('#rv-face .blank').first().waitFor();
      const shown = { blanks: await p.locator('#rv-face .blank').allInnerTexts(), face: await text(p, '#rv-face') };
      await reveal(p);
      return { ...shown, answer: await p.locator('#rv-answer > div').first().innerText(), revealed: await p.locator('#rv-face .cloze').allInnerTexts() };
    };
    const numbered = await face('numbered');
    check('A numbered cloze blanks only its deletion and answers it',
      numbered.blanks.join() === 'powerhouse' && numbered.face.includes('mitochondrion') && numbered.answer === 'powerhouse' && numbered.revealed.join() === 'powerhouse', numbered);
    const every = await face('unnumbered');
    check('A cloze without a number blanks every deletion and answers them all',
      every.blanks.join() === 'H2O,NaCl' && every.answer === 'H2O · NaCl' && every.revealed.join() === 'H2O,NaCl', every);
  } finally { await p.close(); }
});

await section('Reviews are read page by page and scheduled by when they were made, not when second-brain got them', async () => {
  const p = await reviewPage();
  const decks = ['ordered', 'undone', 'tied', 'filler'].map((title, i) => ({ id: uuid(800 + i), title }));
  const cards = decks.map((d, i) => basic(i + 1, `card ${d.title}`, 'answer', { decks: [d.id] }));
  const brain = new ReviewBrain(cards, decks), base = Date.now() - 40 * DAY, at = (ms: number) => new Date(base + ms).toISOString();
  // Received late-first: the again (day 10) came before the easy (day 0).
  brain.seed({ card: cards[0].id, grade: 1, reviewed_at: at(10 * DAY) });
  brain.seed({ card: cards[0].id, grade: 4, reviewed_at: at(0) });
  // An undo second-brain received before any review of its card has nothing to undo, whatever its time.
  brain.seed({ card: cards[1].id, grade: 0, reviewed_at: at(120000) });
  brain.seed({ card: cards[1].id, grade: 3, reviewed_at: at(60000) });
  // Made at one time: second-brain's cursor order decides, compared as numbers (9 before 10).
  brain.next = 9;
  brain.seed({ card: cards[2].id, grade: 3, reviewed_at: at(DAY) });
  brain.seed({ card: cards[2].id, grade: 0, reviewed_at: at(DAY) });
  for (let i = 0; i < 250; i++) brain.seed({ card: cards[3].id, grade: 3, reviewed_at: at(i * 1000) });
  try {
    await brain.install(p);
    await pickDeck(p, 'ordered');
    await p.locator('#rv-state').getByText('stability S').waitFor();
    const state = await p.evaluate(card => {
      const { RV, FSRS } = window.__canvas, log = RV.log.filter((r: ReviewLine) => r.card === card);
      const shown = [...document.querySelectorAll('#rv-state span')].map(s => s.textContent);
      const byTime = [...log].sort((a: ReviewLine, b: ReviewLine) => Date.parse(a.reviewed_at) - Date.parse(b.reviewed_at));
      return { shown: shown[shown.indexOf('stability S') + 1], sorted: FSRS.state(byTime).s.toFixed(2) + ' d', received: FSRS.state(log).s.toFixed(2) + ' d', grades: log.map((r: ReviewLine) => r.grade).join() };
    }, cards[0].id);
    check('The log keeps second-brain\'s order and the scheduler reads it by reviewed_at', state.grades === '1,4' && state.shown === state.sorted && state.sorted !== state.received, state);
    const isNew = async (deck: string) => { await pickDeck(p, deck); await p.locator('#rv-state span').first().waitFor(); return (await text(p, '#rv-state')).includes('new') && await text(p, '#rv-due') === '1'; };
    check('An undo is matched in the order second-brain received it: one received first undoes nothing', !await isNew('undone'));
    check('Reviews made at one time follow second-brain\'s cursors as numbers', await isNew('tied'));
    check('Every page of reviews is read on load', (await logOf(p, cards[3].id)).length === 250 && brain.afters.length >= 2 && brain.afters[0] === '0', brain.afters);
    const last = brain.reviews.at(-1)!.cursor, reads = brain.afters.length;
    brain.seed({ card: cards[3].id, grade: 3, reviewed_at: at(300000) });
    await p.locator('#rv-reload').click();
    await until(async () => (await logOf(p, cards[3].id)).length === 251);
    check('A reload asks only for reviews after the last cursor', brain.afters[reads] === last && brain.afters.length === reads + 1, { afters: brain.afters.slice(reads), last });
  } finally { await p.close(); }
});

await section('Reviews wait in the browser until second-brain has them, and count once', async () => {
  const p = await reviewPage();
  const cards = ['Ares', 'Hera', 'Zeus', 'Leto', 'Iris'].map((front, i) => basic(i + 1, front, 'a god'));
  const brain = new ReviewBrain(cards);
  const pending = () => p.locator('#rv-pending');
  const ids = (card: number) => brain.reviews.filter(r => r.card === cards[card].id).map(r => r.id);
  try {
    await brain.install(p);
    await open(p);
    brain.writesDown = true;
    await grade(p, 'Ares');
    await pending().getByText(/^1 review waiting to send \(second-brain is unavailable\)/).waitFor();
    check('A grade shows at once while second-brain cannot take it', await text(p, '#rv-due') === '4' && !brain.reviews.length);
    const queued = brain.posts[0][0];

    await p.reload(); await p.waitForFunction(() => window.__canvas?.BOOTED);
    await open(p);
    await pending().getByText(/^1 review waiting to send/).waitFor();   // before the cards are read
    check('The waiting review survives a reload and still counts', !!await until(async () => await text(p, '#rv-due') === '4', 20000) && (await logOf(p, cards[0].id)).length === 1);
    brain.writesDown = false;
    await p.evaluate(() => window.dispatchEvent(new Event('online')));
    await pending().waitFor({ state: 'hidden' });
    check('Back online, the same review is sent once', brain.reviews.length === 1 && brain.reviews[0].id === queued.id && brain.posts.every(b => b.length === 1 && b[0].id === queued.id), brain.posts);
    await p.locator('#rv-reload').click(); await sleep(300);
    check('A sent review read back from second-brain counts once', (await logOf(p, cards[0].id)).length === 1 && await text(p, '#rv-due') === '4');

    // second-brain stores the grade, and its answer is lost only after a reload has read it back: no retry can race the reload.
    let lose!: () => void;
    brain.loseAnswer = new Promise(r => { lose = r; });
    await grade(p, 'Hera');
    await until(() => ids(1).length === 1);
    await pending().getByText(/^1 review waiting to send/).waitFor();
    await p.locator('#rv-reload').click();
    await pending().waitFor({ state: 'hidden' });
    lose();
    await sleep(2500); // past the first retry the lost answer schedules
    check('A review whose answer was lost is found in second-brain\'s log, counted once and not sent again',
      (await logOf(p, cards[1].id)).length === 1 && ids(1).length === 1 && brain.posts.filter(b => b[0].card === cards[1].id).length === 1 && await text(p, '#rv-due') === '3');

    brain.writesDown = true;
    await grade(p, 'Zeus'); await grade(p, 'Leto');
    await pending().getByText(/^2 reviews waiting to send/).waitFor();
    brain.writesDown = false;
    brain.refuse.push({ status: 404, body: { error: 'review 1: there is no such card' } });
    await p.evaluate(() => window.dispatchEvent(new Event('online')));
    await pending().waitFor({ state: 'hidden' });
    check('A refused review is dropped, the user is told, and the rest is sent',
      !ids(2).length && ids(3).length === 1 && (await text(p, '#toast')).includes('dropped') && (await logOf(p, cards[2].id)).length === 0 &&
      brain.posts.at(-1)!.length === 1 && brain.posts.at(-1)![0].card === cards[3].id, brain.posts.slice(-2));

    brain.refuse.push({ status: 403, body: { error: 'review 1: this key may not write documents' } });
    await grade(p, 'Iris');
    await pending().getByText('1 review waiting to send (second-brain cannot be written (review 1: this key may not write documents))', { exact: true }).waitFor();
    const tries = brain.posts.length;
    await sleep(2500);
    check('What the key may not write is kept and not tried again by itself', brain.posts.length === tries && !ids(4).length);
    await p.evaluate(() => window.dispatchEvent(new Event('online')));
    await pending().waitFor({ state: 'hidden' });
    check('It is sent on the next occasion', ids(4).length === 1);

    await p.keyboard.press('u');
    await until(() => brain.reviews.length === 5);
    await p.locator('#rv-face').getByText('Iris', { exact: true }).waitFor();
    const undo = brain.reviews.at(-1)!;
    check('Undo sends a review of grade 0 with its own id, and the card is back',
      undo.grade === 0 && undo.card === cards[4].id && undo.id !== ids(4)[0] && (await logOf(p, cards[4].id)).length === 2, undo);
  } finally { await p.close(); }
});

await section('Review opens a card\'s second-brain record', () => withRecordService(async f => {
  const p = await reviewPage();
  try {
    await new ReviewBrain([basic(1, 'Which record is this?', 'the fixture', { id: f.record.id })]).install(p);
    await open(p);
    await p.locator('#rv-face').getByText('Which record is this?').waitFor();
    await p.locator('#v-review').focus(); await p.keyboard.press('o');
    const detail = p.locator(`#records-detail[data-record-id="${f.record.id}"]`);
    await detail.waitFor();
    check('o opens the card in Records by its second-brain id', await p.locator('body').getAttribute('data-view') === 'records');
  } finally { await p.close(); }
}));
