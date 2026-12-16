import { check, section, until } from '../shared.mts';
import { dpage } from '../daemon.mts';
import { ReviewBrain, basic } from '../review-brain.mts';

await section('Review answer focus and visible answer time', async () => {
  const p = await dpage();
  p.setDefaultTimeout(5000);
  const open = (id: string) => p.evaluate(id => window.__canvas.openView(id), id);
  const active = () => p.evaluate(() => document.activeElement?.id);
  const frames = () => p.evaluate(() => new Promise<void>(r => requestAnimationFrame(() => requestAnimationFrame(() => r()))));
  const card = (n: number, front: string) => basic(n, front, 'Recall me', { props: { card_kind: 'type' } });
  const cards = [card(1, 'First cue'), card(2, 'Second cue')];
  const loaded = Promise.withResolvers<void>(), loading = Promise.withResolvers<void>();
  const brain = new ReviewBrain(cards);
  const writes = brain.reviews;
  const face = p.locator('#rv-face'), input = p.locator('#rv-typein'), grade = p.locator('#rv-grades [data-g="3"]');
  try {
    await p.bringToFront();
    const clock = await p.evaluateHandle(() => {
      let now = performance.now(), epoch = Date.now();
      performance.now = () => now;
      Date.now = () => epoch;
      return (ms: number) => { now += ms; epoch += ms; };
    });
    const advance = (ms: number) => clock.evaluate((add, ms) => add(ms), ms);
    brain.beforeCards = async () => { loading.resolve(); await loaded.promise; };
    await brain.install(p);
    await open('review');
    await loading.promise;
    await advance(5000); // Nothing to answer while the first card is loading.
    await open('canvas'); await open('review');
    await p.locator('#toggle-tree').focus();
    loaded.resolve();
    await input.waitFor(); await frames();
    check('Loading a typed card does not take focus from a later toolbar target', await active() === 'toggle-tree', await active());
    await open('review'); await frames();
    check('Repeated Review opens do not reclaim toolbar focus', await active() === 'toggle-tree', await active());

    const first = await face.textContent();
    await input.fill('draft');
    await advance(110);
    await open('canvas'); await advance(6000); await open('review'); await frames();
    check('Reopening Review restores the typed draft and focuses it from the Review root',
      await face.textContent() === first && await input.inputValue() === 'draft' && await active() === 'rv-typein', await active());
    await advance(210);
    await open('review'); await frames();
    await input.press('Enter');
    await advance(90);
    await open('canvas'); await advance(7000); await open('review'); await frames();
    check('A revealed card stays revealed without restoring its input focus', await grade.isVisible() && await active() === 'v-review', await active());
    await advance(220);
    await p.keyboard.press('Space'); // an already revealed card does not restart its clock
    await grade.click();
    await p.waitForFunction(first => document.querySelector('#rv-face')?.textContent !== first, first);
    await until(() => writes.length === 1);
    const firstWrite = writes[0];
    check('Review logs only the visible time of the entry, including time after reveal',
      firstWrite?.card === cards.find(c => c.props.front === first)?.id && firstWrite?.duration_ms === 630, firstWrite);
    await advance(140);
    await p.locator('#rv-reveal').click();
    await advance(35);
    await grade.click();
    await p.locator('#rv-done-box').waitFor();
    await until(() => writes.length === 2);
    check('The next card starts a fresh answer clock', writes.length === 2 && writes[1]?.card !== firstWrite?.card && writes[1]?.duration_ms === 175, writes);
  } finally { loaded.resolve(); await p.close(); }
});
