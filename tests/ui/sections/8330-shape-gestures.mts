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
  const asking = () => p.evaluate(() => { const e = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(e); return e.defaultPrevented; });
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
    check('N95: closing the page asks while a label has words that are not on the board', await asking());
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

    // The other device changes a label that is open here.
    const both = async (typed: string | null, theirs: string, id = rect.id, meanwhile = async () => {}) => {
      const here = async () => (await shapes(p)).find(s => s.id === id)?.text;
      await p.evaluate(id => window.L.call('wb-shape-edit-text', [id]), id); await p.locator('textarea.text-edit').waitFor();
      if (typed === null) await p.keyboard.press('Delete'); else if (typed) await p.keyboard.type(typed);
      await settled(p); await until(async () => await other.evaluate(() => window.__canvas.BOARD_ETAG) === await p.evaluate(() => window.__canvas.BOARD_ETAG));
      await other.evaluate(({ id, theirs }) => { const C = window.__canvas; C.S.shapes.find((s: Shape) => s.id === id)!.text = theirs; C.dirty(); }, { id, theirs });
      await until(async () => await here() === theirs); await settled(p); await meanwhile();
      await p.keyboard.press('Escape'); await p.locator('textarea.text-edit').waitFor({ state: 'detached' }); await sleep(700); await settled(p);
      return { here: await here(), 'board file': boardFile()!.shapes!.find(s => s.id === id)?.text, toast: await p.locator('#toast').textContent() };
    };
    const untouched = await both('', 'Named over there');
    check('N95: closing a label without typing leaves the other device\'s label', untouched['board file'] === 'Named over there' && untouched.here === 'Named over there', JSON.stringify(untouched));
    const clash = await both('Named here', 'Named there again');
    check('N95: when both changed the label, the one typed here is kept and a message shows the other', clash['board file'] === 'Named here' && !!clash.toast?.includes('Named there again'), JSON.stringify(clash));
    let same = true;
    await both('Named alike', 'Named alike', rect.id, async () => { same = await asking(); });
    check('N95: closing the page does not ask while the board has the words of the label', !same);
    const remark = (await mine('text'))[0].id, cleared = await both(null, 'A remark from there', remark);
    await p.evaluate(() => window.__canvas.removeUndo()); const undone = (await mine('text'))[0]?.text; await settled(p);
    check('N95: clearing a text that the other device changed meanwhile shows that text, and undo brings it back', cleared.here === undefined && cleared['board file'] === undefined && !!cleared.toast?.includes('A remark from there') && undone === 'A remark from there', JSON.stringify({ cleared, undone }));

    // The browser takes the pointer away in the middle of a gesture; another pointer moves meanwhile.
    await p.evaluate(() => window.addEventListener('pointerdown', e => { document.body.dataset.pointer = String(e.pointerId); }, true));
    const pointer = (type: string, other = false) => p.evaluate(({ type, other }) => document.querySelector('#viewport')!.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId: Number(document.body.dataset.pointer) + (other ? 50 : 0), clientX: 30, clientY: 30 })), { type, other });
    const b = (await p.locator(`.shape[data-id="${rect.id}"]`).boundingBox())!, x0 = (await mine('rect'))[0].x!;
    await p.mouse.move(b.x + 60, b.y + 40); await p.mouse.down(); await p.mouse.move(b.x + 100, b.y + 40, { steps: 3 });
    await pointer('pointermove', true); await pointer('pointerup', true); const steady = (await mine('rect'))[0].x!;
    await pointer('pointercancel'); const back = (await mine('rect'))[0].x!;
    await p.mouse.move(b.x + 160, b.y + 90, { steps: 3 }); await p.mouse.up(); await sleep(700); await settled(p);
    check('N95: a drag follows only its own pointer, and goes back when the browser cancels it', Math.round(steady - x0) === 40 && back === x0 && onDisk('rect')[0].x === x0, JSON.stringify({ x0, steady, back, 'board file': onDisk('rect')[0].x }));
    await p.evaluate(() => window.__canvas.setTool('diamond'));
    await p.mouse.move(700, 300); await p.mouse.down(); await p.mouse.move(800, 360, { steps: 3 }); const begun = (await mine('diamond')).length;
    await pointer('pointercancel'); await p.mouse.move(900, 400, { steps: 3 }); await p.mouse.up(); await sleep(700); await settled(p);
    check('N95: a new shape goes away when the browser cancels its gesture', begun === 1 && !(await mine('diamond')).length && !onDisk('diamond').length, JSON.stringify({ begun, here: await mine('diamond') }));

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
