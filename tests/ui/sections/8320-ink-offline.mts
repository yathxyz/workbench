import fs from 'node:fs';
import path from 'node:path';
import type { Page } from 'playwright-core';
import { check, section, shot, sleep, until } from '../shared.mts';
import { H, boardFile, dpage, harnessCtl, settled, tidied } from '../daemon.mts';

// N94: ink drawn on a page while edwind is away.
const online = (p: Page) => until(() => p.evaluate(() => window.__perf?.frame?.online), 30000);
let away = false;
const stop = async () => { away = true; await harnessCtl('stop edit'); }, start = async () => { if (away) { away = false; await harnessCtl('start edit'); } };
const offline = (p: Page) => until(() => p.evaluate(() => window.__perf?.frame?.online === false), 30000);
const booted = (p: Page) => until(() => p.evaluate(() => window.__canvas?.BOOTED));
const show = async (p: Page, id: string) => {
  await p.evaluate(id => window.__canvas.jumpNode(window.__canvas.S.nodes[id], 1), id);
  await until(() => p.evaluate(id => !!window.__canvas.live[id]?.frame, id)); await sleep(700);
};
// A stroke over line N of the card, drawn with the pen tool; the id the board gave it.
async function draw(p: Page, id: string, n: number): Promise<string> {
  const before = await p.evaluate(() => window.__canvas.S.strokes.map((s: Stroke) => s.id));
  const box = (await p.locator(`.node[data-id="${id}"] .edwin-frame .ln`).nth(n).boundingBox())!;
  await p.evaluate(() => window.__canvas.setTool('pen'));
  await p.mouse.move(box.x + 20, box.y + 4); await p.mouse.down();
  await p.mouse.move(box.x + 60, box.y + 12, { steps: 4 }); await p.mouse.move(box.x + 110, box.y + 6, { steps: 4 }); await p.mouse.up();
  await p.evaluate(() => window.__canvas.setTool('select'));
  return (await p.evaluate(old => window.__canvas.S.strokes.find((s: Stroke) => !old.includes(s.id))?.id, before))!;
}
const drawn = (p: Page, sid: string) => p.locator(`.ink-lines path[data-id="${sid}"]`).count();
const facts = (p: Page, id: string, sid: string) => p.evaluate(({ id, sid }) => {
  const C = window.__canvas, n = C.S.nodes[id] as PageNode, s = C.S.strokes.find((s: Stroke) => s.id === sid);
  return { stroke: s && { owner: s.owner === id, aid: s.aid }, local: Object.keys(C.FR.localAnchors), anchors: C.pageAnchors(n), shared: (C.live[id]?.buf as EdwinBuffer | undefined)?.meta?.anchors, toast: document.querySelector('#toast')?.textContent };
}, { id, sid });

await section('Ink drawn on a page while edwind is away', async () => {
  const p = await dpage(true, { isolated: true });
  let id = '';
  try {
    await online(p); await until(() => p.evaluate(() => Object.values<BoardNode>(window.__canvas.S.nodes).every(n => n.kind !== 'buffer' || n.buf)), 30000);
    id = await p.evaluate(() => window.__canvas.addNode({ kind: 'buffer', name: 'n94-page', x: 25000, y: 21000, w: 480, h: 340, text: 'line one\nline two\nline three\nline four\n' }).id);
    const buf = await until(() => p.evaluate(id => (window.__canvas.S.nodes[id] as PageNode).buf || null, id), 15000) as string;
    await settled(p); await show(p, id);
    const near = await draw(p, id, 0); await settled(p);
    const connected = await until(async () => await drawn(p, near) === 1);
    check('N94: ink drawn on a line while edwind is there is shown', connected, JSON.stringify(await facts(p, id, near)));

    await stop(); const gone = await offline(p);
    const later = await draw(p, id, 2); await sleep(1500);
    const during = await drawn(p, later); await settled(p);
    check('N94: ink drawn while edwind is away is shown at once and is on the saved board', gone && during === 1 && boardFile()!.strokes!.some(s => s.id === later),
      JSON.stringify({ gone, during, ...await facts(p, id, later) }));
    await start(); await online(p);
    const back = await until(async () => (await facts(p, id, later)).shared?.some((a: { id: string }) => a.id === 'ink-' + later));
    check('N94: it is still shown when edwind is back, on an anchor edwind keeps', back && await drawn(p, later) === 1, JSON.stringify({ drawn: await drawn(p, later), ...await facts(p, id, later) }));

    // Words typed above the line before the stroke, all of it while edwind is away.
    await stop(); await offline(p);
    await p.locator(`.node[data-id="${id}"] .edwin-frame .ln`).first().click();
    await p.keyboard.type('gg'); await p.keyboard.press('Shift+O'); await p.keyboard.type('typed above'); await p.keyboard.press('Escape');
    const text = () => p.evaluate(id => window.__canvas.pageText(id), id);
    const lineOf = async (sid: string) => { const at = (await facts(p, id, sid)).anchors.find((a: { id: string }) => a.id === 'ink-' + sid)?.pos; return at === undefined ? null : (await text()).slice(at).split('\n')[0]; };
    const moved = await draw(p, id, 4), before = await lineOf(moved); await settled(p);
    await start(); await online(p);
    await until(async () => (await facts(p, id, moved)).shared?.some((a: { id: string }) => a.id === 'ink-' + moved)); await sleep(1000);
    const after = await lineOf(moved);
    check('N94: ink on a line below words typed meanwhile stays on its line', before === 'line four' && after === before, JSON.stringify({ before, after, text: await text(), ...await facts(p, id, moved) }));

    // The tab is loaded again before edwind is back.
    await stop(); await offline(p);
    const lost = await draw(p, id, 3); await sleep(500); const seen = await drawn(p, lost); await settled(p);
    await p.reload(); await booted(p);
    await start(); await online(p); await show(p, id);
    const reloaded = await until(async () => await drawn(p, lost) === 1, 3000);
    await shot(p, 'ink-offline-reload');
    check('N94: ink drawn while edwind was away is still shown after the page is loaded again', seen === 1 && reloaded,
      JSON.stringify({ 'shown before': seen, 'shown after': await drawn(p, lost), 'on the board file': boardFile()!.strokes!.some(s => s.id === lost), others: [await drawn(p, near), await drawn(p, later)], file: fs.readFileSync(path.join(H.notesDir, buf), 'utf8'), ...await facts(p, id, lost) }));
  } finally {
    await start(); await online(p);
    await p.evaluate(id => { if (id) window.__canvas.removeNode(id); }, id);
    await tidied(p); await p.close();
  }
});
