import type { Page } from 'playwright-core';
import { ReviewBrain, basic, grade, open, reviewPage, twoTabs } from '../review-brain.mts';
import { check, section, sleep, until } from '../shared.mts';

const front = (p: Page, text: string) => p.locator('#rv-face').getByText(text, { exact: true }).waitFor();
const grades = (p: Page, card: string) => p.evaluate(card => window.__canvas.RV.hist.get(card)?.grades.map((r: ReviewLine) => r.grade).join() ?? '', card);
const settled = (p: Page) => p.locator('#rv-pending').waitFor({ state: 'hidden' });
const done = (p: Page) => p.locator('#rv-done').textContent();
const online = (p: Page) => p.evaluate(() => window.dispatchEvent(new Event('online')));
/* A send was tried and failed: the line gives the reason. */
const waiting = (p: Page, n = 1) => p.locator('#rv-pending').getByText(new RegExp(`^${n} reviews? waiting to send \\(`)).waitFor();
const made = (ms: number) => new Date(Date.now() - ms).toISOString();

await section('Undo takes back the last act of this tab, whatever it was (N107)', async () => {
  const cards = ['A', 'B', 'C', 'D'].map((name, i) => basic(i + 1, name, 'answer'));
  const brain = new ReviewBrain(cards);
  const id = (name: string) => cards.find(c => c.title === name)!.id;
  const sent = () => brain.reviews.map(r => [cards.find(c => c.id === r.card)!.title, r.grade].join(' ')).join(', ');
  const p = await reviewPage();
  /* Presses u and gives what second-brain got for it, or none within a time that is ample for an answer from this page. */
  const undo = async () => {
    const before = brain.reviews.length;
    await p.locator('#v-review').focus(); await p.keyboard.press('u');
    await until(() => brain.reviews.length > before, 1500);
    return brain.reviews.slice(before).map(r => `${cards.find(c => c.id === r.card)!.title} ${r.grade}`).join() || 'none';
  };
  const reload = async () => {
    const reads = brain.reads.reviews;
    await p.locator('#rv-reload').click();
    await until(() => brain.reads.reviews > reads);
    await sleep(300);
  };
  try {
    await brain.install(p); await open(p);
    await grade(p, 'A');
    await front(p, 'B'); await p.keyboard.press('s');
    await front(p, 'C'); await p.keyboard.press('b');
    await front(p, 'D');
    await until(() => brain.reviews.length === 3);
    const undone = [await undo(), await undo(), await undo(), await undo()];
    check('Undo goes back through a bury, a suspend and a grade, one at a time', undone.join(', ') === 'C 0, B 0, A 0, none', { undone, sent: sent() });

    // Another tab or device reviews the same card after this one did.
    await reload();
    await grade(p, 'A');
    await until(() => brain.reviews.some(r => r.card === id('A') && r.grade === 3 && r === brain.reviews.at(-1)));
    brain.seed({ card: id('A'), grade: 1, reviewed_at: new Date().toISOString() });
    await reload();
    const kept = await undo();
    check('Undo leaves a card alone that was reviewed elsewhere since', kept === 'none', { kept, sent: sent() });
    check('and says why', (await p.locator('#toast').textContent())?.includes('reviewed elsewhere'), await p.locator('#toast').textContent());
  } finally { await p.close(); }
});

await section('A waiting undo takes back its own act or nothing (N107)', async () => {
  const hour = 3600000;

  // The undo waits for second-brain; meanwhile another device grades the card, and this tab reads it.
  const brain = new ReviewBrain([basic(1, 'A', 'answer'), basic(2, 'B', 'answer')]), a = brain.cards[0]!.id;
  const p = await reviewPage();
  try {
    await brain.install(p); await open(p);
    await grade(p, 'A'); await front(p, 'B');
    await until(() => brain.reviews.length === 1);
    brain.writesDown = true;
    await p.keyboard.press('u'); await waiting(p);
    check('An undo that waits is on the screen at once', await grades(p, a) === '', await grades(p, a));
    brain.seed({ card: a, grade: 1, reviewed_at: made(0) });
    const reads = brain.reads.reviews;
    await p.locator('#rv-reload').click();
    await until(() => brain.reads.reviews > reads); await settled(p);
    check('Once the tab has read a later review of the card, the undo hides neither', await grades(p, a) === '3,1', await grades(p, a));
    check('and the page says so', (await p.locator('#toast').textContent())?.includes('reviewed elsewhere'), await p.locator('#toast').textContent());
    brain.writesDown = false;
    await online(p);
    await until(() => brain.reviews.length > 2, 1500);
    check('and the undo is not sent', brain.reviews.map(r => r.grade).join() === '3,1' && await p.locator('#rv-pending').isHidden(), brain.reviews);
  } finally { await p.close(); }

  // Another tab of this browser has the undo in the storage they share, but has not read the grade it takes back.
  const shared = new ReviewBrain([basic(1, 'A', 'answer'), basic(2, 'B', 'answer')]);
  shared.seed({ card: a, grade: 2, reviewed_at: made(72 * hour) });
  const [q, r, close] = await twoTabs();
  try {
    for (const tab of [q, r]) { await shared.install(tab); await open(tab); await front(tab, 'A'); }
    await grade(q, 'A'); await front(q, 'B');
    await until(() => shared.reviews.length === 2);
    shared.writesDown = true;
    await q.keyboard.press('u'); await waiting(q);
    await online(r); await waiting(r);
    check('A tab that has not read the grade does not take back an older one on its screen', await grades(r, a) === '2', await grades(r, a));
    shared.writesDown = false;
    await online(q);
    await until(() => shared.reviews.length > 2);
    check('An undo of the newest review is sent', shared.reviews.map(x => x.grade).join() === '2,3,0', shared.reviews);
    await settled(q);
    check('and is on the screen after the answer', await grades(q, a) === '2', await grades(q, a));
  } finally { await close(); }
});

await section('Before an undo is sent, second-brain\'s log is read to its end (N107)', async () => {
  const cards = () => [basic(1, 'A', 'answer'), basic(2, 'B', 'answer')], a = cards()[0]!.id;
  const toast = (p: Page) => p.locator('#toast').textContent();

  // Another device grades the card, and this tab has not read that when u is pressed.
  const brain = new ReviewBrain(cards()), p = await reviewPage();
  try {
    await brain.install(p); await open(p);
    await grade(p, 'A'); await front(p, 'B'); await settled(p);
    brain.seed({ card: a, grade: 1, reviewed_at: made(0) });
    await p.keyboard.press('u');
    await until(async () => (await toast(p))?.includes('reviewed elsewhere'), 3000);
    await settled(p);
    check('An undo does not take back a review that this tab had not read', brain.reviews.map(r => r.grade).join() === '3,1', brain.reviews);
    check('and the page says so then too', (await toast(p))?.includes('reviewed elsewhere'), await toast(p));
    check('The screen has both reviews after the answer', await grades(p, a) === '3,1', await grades(p, a));
    check('and the review counts as done again', await done(p) === '1', await done(p));
  } finally { await p.close(); }

  // Two tabs grade the card, neither knowing of the other's grade, and both undos wait.
  const shared = new ReviewBrain(cards());
  shared.seed({ card: a, grade: 2, reviewed_at: made(72 * 3600000) });
  const [q, r, close] = await twoTabs();
  try {
    for (const tab of [q, r]) { await shared.install(tab); await open(tab); await front(tab, 'A'); }
    await grade(q, 'A'); await front(q, 'B'); await settled(q);
    await grade(r, 'A', '4'); await front(r, 'B'); await settled(r);
    shared.down = true;
    await q.keyboard.press('u'); await waiting(q);
    await r.keyboard.press('u'); await waiting(r, 2);
    shared.down = false;
    await online(r); await settled(r);
    check('Of two undos that wait, each takes back its own review or nothing', shared.reviews.map(x => x.grade).join() === '2,3,4,0', shared.reviews);
    check('and the screen has the review that stays', await grades(r, a) === '2,3', await grades(r, a));
  } finally { await close(); }

  // One tab reads the log for its undo, and the answer is slow. Meanwhile the other tab grades a card and undoes that.
  const slow = new ReviewBrain(cards()), b = cards()[1]!.id;
  const [t, u, end] = await twoTabs();
  try {
    for (const tab of [t, u]) await slow.install(tab);
    await open(t); await grade(t, 'A'); await front(t, 'B'); await settled(t);
    await open(u); await front(u, 'B');
    let go = () => {};
    slow.holdReviews = new Promise(done => { go = done; });
    await t.keyboard.press('u'); await until(() => !slow.holdReviews);
    await grade(u, 'B'); await until(() => slow.reviews.some(x => x.card === b)); await settled(u);
    slow.writesDown = true;
    await u.locator('#v-review').focus(); await u.keyboard.press('u'); await waiting(u);
    go(); await sleep(800);
    slow.writesDown = false;
    await online(u); await settled(u);
    check('An undo made during another tab\'s reading of the log is judged by a reading of its own', slow.reviews.map(x => `${x.card === a ? 'A' : 'B'} ${x.grade}`).join() === 'A 3,A 0,B 3,B 0', slow.reviews);
  } finally { await end(); }

  // Another device's grade is on the first page of the log, and the undo of it on the second, which fails.
  const long = new ReviewBrain(cards()), s = await reviewPage();
  try {
    await long.install(s); await open(s);
    await grade(s, 'A'); await front(s, 'B'); await settled(s);
    long.writesDown = true;
    await s.keyboard.press('u'); await waiting(s);
    long.seed({ card: a, grade: 1, reviewed_at: made(0) });
    for (let i = 0; i < 199; i++) long.seed({ card: '00000000-0000-4000-8000-00000000ffff', grade: 3, reviewed_at: made(0) });
    long.seed({ card: a, grade: 0, reviewed_at: made(0) });
    long.downAfter = 200; long.writesDown = false;
    const posts = long.posts.length;
    await s.locator('#rv-reload').click();
    await until(() => long.reads.reviews > long.afters.length); await sleep(500);
    const line = s.locator('#rv-pending');
    check('An undo stays when the log was read only in part', await line.isVisible() && (await line.textContent())!.startsWith('1 review waiting to send (second-brain is unavailable'), await line.textContent());
    check('and is not sent', long.posts.length === posts, long.posts.slice(posts));
    long.downAfter = Infinity;
    await online(s); await settled(s);
    check('It is sent once the log is read to its end', long.reviews.at(-1)!.grade === 0 && long.reviews.length === 203, long.reviews.slice(-2));
    check('and the screen agrees with second-brain', await grades(s, a) === '', await grades(s, a));
  } finally { await s.close(); }
});
