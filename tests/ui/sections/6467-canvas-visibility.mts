import { dpage, tidied } from '../daemon.mts';
import { check, section, until } from '../shared.mts';

await section('Peer views leave no canvas paint or pointer targets behind the toolbar', async () => {
  const p = await dpage(true, { isolated: true });
  let id: string | undefined;
  try {
    await p.evaluate(() => window.__canvas.openView('canvas'));
    id = await p.evaluate(() => window.__canvas.addNode({kind:'buffer', name:'Canvas visibility probe', text:'On the board', x:30,y:0,w:300,h:150}).id);
    await p.evaluate(id => window.__canvas.jumpNode(window.__canvas.S.nodes[id!], 1), id);   // near enough to show the card itself, whatever the board
    const paint = () => p.evaluate(() => {
      const viewport = document.getElementById('viewport')!;
      const painted = [viewport, ...viewport.querySelectorAll('.hdr, .body')].filter(el => el.checkVisibility({opacityProperty:true,visibilityProperty:true}));
      const hits = [2, 20, 45, 70, innerHeight/2].some(y => [1, innerWidth/2, innerWidth-5].some(x => document.elementsFromPoint(x,y).some(el => viewport.contains(el))));
      return { painted: painted.length, hits };
    });
    await until(async () => (await paint()).painted > 1);
    const before = await paint();
    check('The test canvas actually has visible content and accepts pointer hits', before.painted > 1 && before.hits, before);
    for (const view of ['editor-layout','graph','ranger']) {
      await p.evaluate(view => window.__canvas.openView(view), view);
      const state = await paint();
      check(`${view}: neither canvas nor card content is visible or hit-testable`, state.painted === 0 && !state.hits, state);
    }
    await p.evaluate(() => window.__canvas.openView('canvas'));
    const restored = await paint();
    check('Returning to Canvas restores both painting and picking', restored.painted > 1 && restored.hits, restored);
  } finally {
    if (id) await p.evaluate(id => window.__canvas.removeNode(id), id);
    await tidied(p); await p.close();
  }
});
