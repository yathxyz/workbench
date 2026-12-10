import { check, section, sleep } from '../shared.mts';
import { boardState, dpage, newTerm, palLabels, settled } from '../daemon.mts';

await section('N54', async () => {
  const P = await dpage(); await P.bringToFront();
  try {
    await P.evaluate(() => window.__canvas.openView('canvas'));
    const id = await newTerm(P, 'n54');
    await P.evaluate((id: string) => { const C = window.__canvas; C.jumpNode(C.S.nodes[id]); (document.activeElement as HTMLElement | null)?.blur(); }, id); await sleep(600);
    const tree = (await boardState(P)).tree, tool = () => P.locator('#dock-draw [data-tool].on').getAttribute('data-tool');
    const originalTool = await tool();
    await P.keyboard.press('f');
    await P.keyboard.press('Alt+b');
    const keptTree = (await boardState(P)).tree === tree;
    const label = await P.evaluate((id: string) => window.__canvas.HINTS.items.find((i: { node?: BoardNode; label: string }) => i.node?.id === id)?.label, id);
    if (label) await P.keyboard.type(label);
    const picked = await P.evaluate((id: string) => ({ hints: window.__canvas.HINTS.on, sel: document.querySelector<HTMLElement>('.active[data-id]')?.dataset.id === id }), id);
    const at = () => P.evaluate((id: string) => { const n = window.__canvas.S.nodes[id]; return [n.x, n.y, n.w, n.h].join(); }, id);
    const a0 = await at();
    await P.keyboard.press('m'); await P.keyboard.press('r');
    const keptTool = await tool() === originalTool;
    await P.keyboard.press('l'); await P.keyboard.press('L');
    const a1 = await at(), on = await P.evaluate(() => window.__canvas.ARR.on);
    await P.keyboard.press('Escape'); const a2 = await at();
    await P.keyboard.press('.'); await sleep(200);
    const acts = await palLabels(P); await P.keyboard.press('Escape');
    const dock0 = (await boardState(P)).dock;
    await P.keyboard.press('Control+Shift+P'); await P.keyboard.type('fold');
    const sel = async () => P.evaluate(() => [...document.querySelectorAll('#pal-list .pi')].findIndex(x => x.classList.contains('sel')));
    const p0 = await sel(); await P.keyboard.press('Control+j'); const p1 = await sel(); await P.keyboard.press('Control+k'); const p2 = await sel();
    const dock = (await boardState(P)).dock; await P.keyboard.press('Escape');
    check('N54: hints select a card; arrange moves, resizes and cancels; both keep unrelated keys; . lists actions; C-j/k move the palette selection without toggling the dock',
      !!label && !picked.hints && picked.sel && keptTree && keptTool && on && a1 !== a0 && a2 === a0 && acts.some(l => /^Arrange/.test(l)) && p1 === p0 + 1 && p2 === p0 && dock === dock0,
      JSON.stringify({ label, picked, keptTree, keptTool, a0, a1, a2, on, acts: acts.slice(0, 6), p: [p0, p1, p2], dock, dock0 }));
    await P.evaluate((id: string) => window.__canvas.removeNode(id), id); await settled(P);
  } finally { await P.close(); }
});
