import type { Page } from 'playwright-core';
import { ReviewBrain, basic, grade, open, reviewPage, twoTabs } from '../review-brain.mts';
import { check, section, sleep, until } from '../shared.mts';

const front = (p: Page, text: string) => p.locator('#rv-face').getByText(text, { exact: true }).waitFor();

await section('Undo takes back the last act of this tab, whatever it was (N107)', async () => {
  const cards = ['A', 'B', 'C', 'D'].map((name, i) => basic(i + 1, name, 'answer'));
  const brain = new ReviewBrain(cards);
  const id = (name: string) => cards.find(c => c.title === name)!.id;
  const sent = () => brain.reviews.map(r => [cards.find(c => c.id === r.card)!.title, r.grade].join(' ')).join(', ');
  const p = await reviewPage();
  /* Presses u and gives what Brain got for it, or none within a time that is ample for an answer from this page. */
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
  const hour = 3600000, made = (ms: number) => new Date(Date.now() - ms).toISOString();
  const online = (p: Page) => p.evaluate(() => window.dispatchEvent(new Event('online')));
  const waiting = (p: Page) => p.locator('#rv-pending').getByText(/^1 review waiting to send/).waitFor();
  const grades = (p: Page, card: string) => p.evaluate(card => window.__canvas.RV.hist.get(card)?.grades.map((r: ReviewLine) => r.grade).join() ?? '', card);

  // The undo waits for Brain; meanwhile another device grades the card, and this tab reads it.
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
    await until(() => brain.reads.reviews > reads); await sleep(300);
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
  } finally { await close(); }
});
