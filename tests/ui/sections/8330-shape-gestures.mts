import type { Page } from 'playwright-core';
import { check, section, sleep, until } from '../shared.mts';
import { barOf, boardFile, dpage, moveCard, settled, tidied } from '../daemon.mts';

// N95: another device saves the board while a shape is labelled, dragged or drawn here.
await section('A shape in the hand while another device saves', async () => {
  const p = await dpage(true, { isolated: true }), other = await dpage(true, { isolated: true });
  const shapes = (page: Page): Promise<Shape[]> => page.evaluate(() => window.__canvas.S.shapes.map((s: Shape) => ({ ...s, _d: undefined })));
  const old = (await shapes(p)).map(s => s.id);
  const mine = async (type: string) => (await shapes(p)).filter(s => !old.includes(s.id) && s.type === type);
  const onDisk = (type: string) => boardFile()!.shapes!.filter(s => !old.includes(s.id) && s.type === type);
  const drag = async (tool: Parameters<typeof window.__canvas.setTool>[0], x: number, y: number) => {
    await p.evaluate(tool => window.__canvas.setTool(tool), tool);
    await p.mouse.move(x, y); await p.mouse.down(); await p.mouse.move(x + 200, y + 100, { steps: 5 }); await p.mouse.up();
  };
  // The other device moves a card; resolves once this tab has it.
  const theirSave = async () => {
    await settled(p); await until(async () => await other.evaluate(() => window.__canvas.BOARD_ETAG) === await p.evaluate(() => window.__canvas.BOARD_ETAG));
    const m = await moveCard(other, 24); await settled(other);
    const taken = await until(() => p.evaluate(m => window.__canvas.S.nodes[m.id].x === m.x, m));
    if (!taken) throw new Error('this tab did not take the board: ' + JSON.stringify(await barOf(p)));
  };
  try {
    for (const t of [p, other]) { await until(() => t.evaluate(() => window.__perf?.frame?.online), 30000); await until(() => t.evaluate(() => Object.values<BoardNode>(window.__canvas.S.nodes).every(n => n.kind !== 'buffer' || n.buf)), 30000); }
    await settled(p); await settled(other);
    await p.evaluate(() => { const C = window.__canvas; Object.assign(C.S.cam, { x: -60000, y: -60000, z: 1 }); C.applyCam(); }); await sleep(300);

    await drag('rect', 400, 300); await settled(p);
    const rect = (await mine('rect'))[0];
    await until(() => other.evaluate(id => window.__canvas.S.shapes.some((s: Shape) => s.id === id), rect.id));
    await p.evaluate(id => window.L.call('wb-shape-edit-text', [id]), rect.id);
    await p.locator('textarea.text-edit').waitFor(); await p.keyboard.type('Plan for the week');
    await theirSave();
    const open = await p.locator('textarea.text-edit').inputValue();
    await p.keyboard.press('Escape'); await p.locator('textarea.text-edit').waitFor({ state: 'detached' }); await settled(p);
    check('N95: a label typed while another device saves is put on its shape', open === 'Plan for the week' && onDisk('rect')[0]?.text === open,
      JSON.stringify({ open, here: (await mine('rect'))[0]?.text, 'board file': onDisk('rect')[0]?.text, bar: await barOf(p) }));

    await p.evaluate(() => window.__canvas.setTool('text')); await p.mouse.click(420, 560);
    await p.locator('textarea.text-edit').waitFor(); await p.keyboard.type('A loose remark'); await sleep(700); await settled(p); await settled(other);
    await theirSave(); await p.keyboard.press('Escape'); await settled(p);
    check('N95: so is the text of a new text shape', onDisk('text').length === 1 && onDisk('text')[0].text === 'A loose remark', JSON.stringify(onDisk('text')));

    const box = (await p.locator(`.shape[data-id="${rect.id}"]`).boundingBox())!, from = (await mine('rect'))[0].x!;
    await settled(other);
    await p.mouse.move(box.x + 60, box.y + 40); await p.mouse.down(); await p.mouse.move(box.x + 100, box.y + 40, { steps: 4 });
    const held = (await mine('rect'))[0].x!;
    await theirSave(); const taken = (await mine('rect'))[0].x!;
    await p.mouse.move(box.x + 160, box.y + 40, { steps: 4 }); await p.mouse.up(); await settled(p);
    check('N95: a shape dragged while another device saves lands where it is let go', Math.round(onDisk('rect')[0].x! - from) === 100,
      JSON.stringify({ from, held, 'after their save': taken, 'board file': onDisk('rect')[0].x, 'asked for': from + 100 }));

    // A double click on the label's own shape, by a hand that is not quite still.
    const at = (await p.locator(`.shape[data-id="${rect.id}"]`).boundingBox())!, opened: string[] = [];
    for (const jitter of [0, 1]) {
      await p.mouse.move(at.x + 60, at.y + 40); await p.mouse.down(); await p.mouse.move(at.x + 60 + jitter, at.y + 40); await p.mouse.up();
      await p.mouse.down({ clickCount: 2 }); await p.mouse.up({ clickCount: 2 });
      await until(() => p.locator('textarea.text-edit').count(), 1000);
      opened.push(await p.evaluate(() => document.querySelector<HTMLTextAreaElement>('textarea.text-edit')?.value ?? 'nothing'));
      await p.keyboard.press('Escape'); await p.locator('textarea.text-edit').waitFor({ state: 'detached' });
    }
    check('N95: a double click on a shape opens its label', opened.every(t => t === 'Plan for the week'), JSON.stringify(opened));

    await sleep(1000); await settled(p); await settled(other);   // a save still due here would carry the half-drawn shape
    await p.evaluate(() => window.__canvas.setTool('ellipse'));
    await p.mouse.move(800, 300); await p.mouse.down(); await p.mouse.move(900, 360, { steps: 4 });
    await theirSave(); const during = (await mine('ellipse')).length;
    await p.mouse.move(1000, 420, { steps: 4 }); await p.mouse.up(); await settled(p);
    check('N95: a shape drawn while another device saves is on the board as it was drawn', onDisk('ellipse').length === 1 && Math.round(onDisk('ellipse')[0].w!) === 200 && Math.round(onDisk('ellipse')[0].h!) === 120, JSON.stringify({ 'after their save': during, here: await mine('ellipse'), 'board file': onDisk('ellipse') }));
  } finally {
    await p.mouse.up();
    await p.evaluate(old => { const C = window.__canvas; C.setTool('select'); C.S.shapes = C.S.shapes.filter((s: Shape) => old.includes(s.id)); C.dirty(); }, old);
    await tidied(p); await p.close(); await other.close();
  }
});
