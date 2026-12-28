import { dpage } from '../daemon.mts';
import { ReviewBrain, basic } from '../review-brain.mts';
import { check, section, until } from '../shared.mts';

await section('Review commands preserve grading, history and typed answers', async () => {
  const p = await dpage(true, { isolated: true });
  const cards = ['A', 'B', 'C'].map((front, i) => basic(i + 1, front, 'answer r2'));
  const id = (front: string) => cards.find(c => c.props.front === front)!.id;
  const brain = new ReviewBrain(cards), writes = brain.reviews;
  const shown = p.locator('#rv-answer'), grades = p.locator('#rv-grades'), answer = p.locator('#rv-typein');
  const press = (key: string) => p.keyboard.press(key);
  const writeKey = async (key: string, expected: number, card?: string) => {
    const posted = p.waitForResponse(r => r.url().endsWith('/api/reviews') && r.request().method() === 'POST');
    await press(key); await posted;
    check(`Review ${key} records grade ${expected}`, writes.at(-1)?.grade === expected && (card === undefined || writes.at(-1)?.card === id(card)), writes.at(-1));
  };
  try {
    await brain.install(p);
    await p.evaluate(() => window.__canvas.openView('review'));
    await p.waitForFunction(() => document.querySelector('#rv-face')?.textContent === 'A');   // the button shows before the cards are read
    await press('1');
    check('Review does not grade before revealing an answer', !writes.length && await shown.isHidden());
    for (const [key, reveal] of [['1', 'Space'], ['2', 'Enter'], ['3', 'Space'], ['4', 'Enter']]) {
      await press(reveal); await shown.waitFor();
      check(`${reveal} reveals the back and enables interval choices`, await shown.textContent() === 'answer r2' && await grades.isVisible());
      await writeKey(key, +key, 'A');
      await p.waitForFunction(() => document.querySelector('#rv-face')?.textContent === 'B');
      await writeKey('u', 0, 'A');
      await p.waitForFunction(() => document.querySelector('#rv-face')?.textContent === 'A');
    }
    await writeKey('s', -1, 'A');
    await p.waitForFunction(() => document.querySelector('#rv-face')?.textContent === 'B');
    await writeKey('b', -2, 'B');
    await p.waitForFunction(() => document.querySelector('#rv-face')?.textContent === 'C');
    await press('Shift+Slash'); await p.locator('#rv-ai').waitFor();
    const before = { ...brain.reads }; await press('r');
    check('r reloads cards, decks and review history', !!await until(() => brain.reads.cards > before.cards && brain.reads.decks > before.decks && brain.reads.reviews > before.reviews, 1500, 25));
    await p.locator('#rv-ret').press('ArrowLeft');
    check('The native retention slider updates review intervals without grading', await p.locator('#rv-retv').textContent() === '0.89' && writes.length === 10);
    await p.locator('#rv-modes [data-mode="type"]').click();
    await answer.waitFor(); await answer.pressSequentially('answer r2');
    check('Typing an answer leaves spaces, grades and command letters in the field', await answer.inputValue() === 'answer r2' && await shown.isHidden() && writes.length === 10);
    await answer.press('Enter');
    check('Enter in a typed answer reveals its diff and leaves the field', await p.locator('#rv-diff').isVisible() && await answer.evaluate(e => e !== document.activeElement));
    await p.locator('#rv-modes [data-mode="pen"]').click();
    const ink = p.locator('#rv-ink'); await ink.waitFor();
    const box = (await ink.boundingBox())!;
    await p.mouse.move(box.x + 10, box.y + 10); await p.mouse.down();
    await p.mouse.move(box.x + 30, box.y + 30, { steps: 3 }); await p.mouse.up();
    await p.locator('#rv-clearink').click(); await p.locator('#v-review').focus();
    await press('Space'); await writeKey('3', 3, 'C');
    check('A drawn answer sends only second-brain\'s review fields', writes.at(-1)?.mode === 'pen' &&
      Object.keys(brain.posts.at(-1)![0]).sort().join() === 'card,duration_ms,grade,id,mode,reviewed_at', brain.posts.at(-1));
  } finally { await p.close(); }
});
