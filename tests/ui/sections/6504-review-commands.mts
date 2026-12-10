import { dpage } from '../daemon.mts';
import { check, section, until } from '../shared.mts';

await section('Review commands preserve grading, history and typed answers', async () => {
  const p = await dpage(true, { isolated: true });
  p.setDefaultTimeout(5000);
  const cards = ['A', 'B', 'C'].map(front => ({ id: 'key-' + front, deck: 'test-keys', kind: 'basic', front, back: 'answer r2', file: 'keys.md', src: front }));
  const writes: ReviewLine[] = [];
  let loads = 0, reviewReads = 0;
  const shown = p.locator('#rv-answer'), grades = p.locator('#rv-grades'), answer = p.locator('#rv-typein');
  const press = (key: string) => p.keyboard.press(key);
  const writeKey = async (key: string, expected: number, card?: string) => {
    const posted = p.waitForResponse(r => r.url().endsWith('/api/reviews') && r.request().method() === 'POST');
    await press(key); await posted;
    check(`Review ${key} records grade ${expected}`, writes.at(-1)?.g === expected && (card === undefined || writes.at(-1)?.card === card), writes.at(-1));
  };
  try {
    await p.route('**/api/cards', r => { loads++; return r.fulfill({ json: { cards, root: 'key-fixture' } }); });
    await p.route('**/api/reviews', r => {
      if (r.request().method() === 'POST') writes.push(...r.request().postDataJSON().reviews);
      else reviewReads++;
      return r.fulfill({ json: { reviews: writes } });
    });
    await p.evaluate(() => window.__canvas.openView('review'));
    await p.locator('#rv-reveal').waitFor();
    await press('1');
    check('Review does not grade before revealing an answer', !writes.length && await shown.isHidden());
    for (const [key, reveal] of [['1', 'Space'], ['2', 'Enter'], ['3', 'Space'], ['4', 'Enter']]) {
      await press(reveal); await shown.waitFor();
      check(`${reveal} reveals the back and enables interval choices`, await shown.textContent() === 'answer r2' && await grades.isVisible());
      await writeKey(key, +key, 'key-A');
      await p.waitForFunction(() => document.querySelector('#rv-face')?.textContent === 'B');
      await writeKey('u', 0, 'key-A');
      await p.waitForFunction(() => document.querySelector('#rv-face')?.textContent === 'A');
    }
    await writeKey('s', -1, 'key-A');
    await p.waitForFunction(() => document.querySelector('#rv-face')?.textContent === 'B');
    await writeKey('b', -2, 'key-B');
    await p.waitForFunction(() => document.querySelector('#rv-face')?.textContent === 'C');
    await press('Shift+Slash'); await p.locator('#rv-ai').waitFor();
    const before = [loads, reviewReads]; await press('r');
    check('r reloads both decks and review history', !!await until(() => loads > before[0] && reviewReads > before[1], 1500, 25));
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
    await press('Space'); await writeKey('3', 3, 'key-C');
    check('Clearing a drawn answer removes its ink from the grade', writes.at(-1)?.mode === 'pen' && !writes.at(-1)?.ink);
  } finally { await p.close(); }
});
