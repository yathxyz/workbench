import { dpage } from '../daemon.mts';
import { check, section } from '../shared.mts';

await section('Layout groups do not take over Edwin window keys', async () => {
  const p = await dpage(true, { isolated: true });
  try {
    await p.waitForFunction(() => window.__perf?.frame?.online);
    await p.evaluate(() => window.__canvas.openView('editor-layout', { kind: 'scratch', id: 'Window key test' }));
    const group = p.locator('#v-editor-layout .layout-group');
    const windows = () => p.evaluate(() => window.Ed.leaves(window.Ed.E.frame!.wroot).length);
    const chord = async (last: string) => { await p.keyboard.press('Control+x'); await p.keyboard.press(last); };
    await chord('2');
    const below = await windows();
    await chord('3');
    const beside = await windows();
    const selected = await p.evaluateHandle(() => window.Ed.E.frame!.sel);
    await chord('o');
    const moved = await selected.evaluate(w => w !== window.Ed.E.frame!.sel);
    await chord('0');
    const state = { below, beside, moved, remaining: await windows(), groups: await group.count() };
    check('Split below, split right, other window and delete window all act inside one frame',
      below === 2 && beside === 3 && moved && state.remaining === 2 && state.groups === 1, state);
  } finally { await p.close(); }
});
