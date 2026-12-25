import type { Page } from 'playwright-core';
import { ReviewBrain, basic, grade, open, reviewPage } from '../review-brain.mts';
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
