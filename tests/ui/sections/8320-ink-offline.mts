import fs from 'node:fs';
import path from 'node:path';
import type { Page } from 'playwright-core';
import { check, section, shot, sleep, until } from '../shared.mts';
import { H, api, boardFile, dpage, harnessCtl, settled, tidied } from '../daemon.mts';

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
const drawn = (p: Page, sid: string) => p.locator(`.node path.stroke[data-id="${sid}"]`).count();
// The path is replaced when its anchor comes, so one measured in that moment has no place: measured again.
const place = async (p: Page, sid: string) => { const b = await until(() => p.locator(`.node path.stroke[data-id="${sid}"]`).boundingBox()); return b ? { x: Math.round(b.x), y: Math.round(b.y) } : null; };
const same = (a: { x: number; y: number } | null, b: { x: number; y: number } | null) => !!a && !!b && Math.abs(a.x - b.x) <= 1 && Math.abs(a.y - b.y) <= 1;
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
    const near = await draw(p, id, 0), at = await place(p, near);
    const connected = await until(async () => (await facts(p, id, near)).stroke?.aid && await drawn(p, near) === 1); await settled(p);
    check('N94: ink drawn on a line while edwind is there is shown and belongs to the line', connected && same(at, await place(p, near)) && !!boardFile()!.strokes!.find(s => s.id === near)?.aid, JSON.stringify({ at, now: await place(p, near), ...await facts(p, id, near) }));

    await stop(); const gone = await offline(p);
    const later = await draw(p, id, 2); await sleep(1500);
    const during = await drawn(p, later), put = await place(p, later); await settled(p);
    const saved = boardFile()!.strokes!.find(s => s.id === later);
    check('N94: ink drawn while edwind is away is shown at once and is on the saved board, on the card and without an anchor', gone && during === 1 && saved?.owner === id && !saved.aid,
      JSON.stringify({ gone, during, saved: saved && { owner: saved.owner === id, aid: saved.aid }, ...await facts(p, id, later) }));
    await start(); await online(p); await sleep(1000);
    const back = await drawn(p, later) === 1 ? await place(p, later) : null;
    check('N94: it is still shown there when edwind is back', same(put, back), JSON.stringify({ put, back, ...await facts(p, id, later) }));

    // edwind refuses an anchor.
    await p.evaluate(() => { const sync = window.Ed.sync, add = sync.anchorAdd; sync.anchorAdd = () => { sync.anchorAdd = add; return new Promise((_, no) => setTimeout(() => no(new Error('refused')), 500)); }; });
    const refused = await draw(p, id, 1), first = await place(p, refused);
    await until(async () => (await facts(p, id, refused)).toast?.includes('not on its line')); await settled(p);
    const kept = boardFile()!.strokes!.find(s => s.id === refused);
    check('N94: ink whose anchor edwind refuses stays where it was drawn', !!kept && kept.owner === id && !kept.aid && same(first, await place(p, refused)), JSON.stringify({ first, now: await place(p, refused), ...await facts(p, id, refused) }));

    // Words typed above a line before an anchor is set on it, all of it while edwind is away.
    await stop(); await offline(p);
    await p.locator(`.node[data-id="${id}"] .edwin-frame .ln`).first().click();
    await p.keyboard.type('gg'); await p.keyboard.press('Shift+O'); await p.keyboard.type('typed above'); await p.keyboard.press('Escape');
    const text = () => p.evaluate(id => window.__canvas.pageText(id), id);
    const lineOf = async () => { const at = (await facts(p, id, near)).anchors.find((a: PageAnchor) => a.label === 'here')?.pos; return at === undefined ? null : (await text()).slice(at).split('\n')[0]; };
    await p.keyboard.type('gg4j0'); await p.evaluate(id => window.L.call('wb-page-anchor', [id]), id);
    await p.locator('#ask-in').fill('here'); await p.keyboard.press('Enter');
    const before = await until(lineOf); await settled(p);
    await start(); await online(p);
    await until(async () => (await facts(p, id, near)).shared?.some((a: PageAnchor) => a.label === 'here')); await sleep(1000);
    const after = await lineOf(), shared = (await facts(p, id, near)).shared?.some((a: PageAnchor) => a.label === 'here');
    check('N94: an anchor set below words typed meanwhile stays on its line', shared && before === 'line four' && after === before, JSON.stringify({ before, after, text: await text(), ...await facts(p, id, near) }));

    // The tab is loaded again before edwind is back.
    await stop(); await offline(p);
    const lost = await draw(p, id, 3); await sleep(500); const seen = await drawn(p, lost) === 1 ? await place(p, lost) : null; await settled(p);
    await p.reload(); await booted(p);
    await p.evaluate(id => window.__canvas.jumpNode(window.__canvas.S.nodes[id], 1), id); await sleep(700);
    const without = await until(async () => await drawn(p, lost) === 1, 3000) ? await place(p, lost) : null;
    await start(); await online(p); await show(p, id);
    const reloaded = await until(async () => await drawn(p, lost) === 1, 3000) ? await place(p, lost) : null;
    await shot(p, 'ink-offline-reload');
    check('N94: ink drawn while edwind was away is still shown after the page is loaded again, before edwind is back and after', same(seen, without) && same(seen, reloaded),
      JSON.stringify({ seen, without, reloaded, 'on the board file': boardFile()!.strokes!.some(s => s.id === lost), others: [await drawn(p, near), await drawn(p, later)], file: fs.readFileSync(path.join(H.notesDir, buf), 'utf8'), ...await facts(p, id, lost) }));
    // The page is loaded again before edwind has answered for the anchor.
    await p.evaluate(() => { window.Ed.sync.anchorAdd = () => new Promise(() => {}); });
    const waiting = await draw(p, id, 1); await settled(p);
    const early = boardFile()!.strokes!.find(s => s.id === waiting);
    await p.reload(); await booted(p); await online(p); await show(p, id);
    check('N94: ink whose anchor edwind has not confirmed is on the board without it, and is shown after the page is loaded again', !!early && early.owner === id && !early.aid && !!await until(async () => await drawn(p, waiting) === 1, 3000),
      JSON.stringify({ early: early && { owner: early.owner === id, aid: early.aid }, drawn: await drawn(p, waiting), ...await facts(p, id, waiting) }));
    // Another device gives the card another file before edwind has answered for the anchor.
    const swapped = path.join(path.dirname(buf), 'n94-swapped.md'); fs.writeFileSync(path.join(H.notesDir, swapped), 'another file\nof two lines\n');
    await p.evaluate(() => { const sync = window.Ed.sync, add = sync.anchorAdd; sync.anchorAdd = async (...a) => { const r = await add.apply(sync, a); await new Promise<void>(go => { (window as unknown as { n94: () => void }).n94 = go; }); return r; }; });
    const moved = await draw(p, id, 1); await until(() => p.evaluate(() => 'n94' in window)); await settled(p);
    const now = await api('/api/board'), board: Board = await now.json(); (board.nodes[id] as PageNode).buf = swapped;
    const answer = await api('/api/board', { method: 'PUT', headers: { 'Content-Type': 'application/json', 'If-Match': now.headers.get('ETag')! }, body: JSON.stringify(board) });
    await until(() => p.evaluate(({ id, swapped }) => (window.__canvas.S.nodes[id] as PageNode).buf === swapped && !!window.__canvas.live[id]?.frame, { id, swapped }));
    await p.evaluate(() => (window as unknown as { n94: () => void }).n94()); await sleep(1000); await settled(p);
    const stays = boardFile()!.strokes!.find(s => s.id === moved);
    check('N94: a late answer for an anchor does not put the ink on a line of another file that the card has by then', answer.status === 204 && stays?.owner === id && !stays.aid && await drawn(p, moved) === 1,
      JSON.stringify({ put: answer.status, stays: stays && { owner: stays.owner === id, aid: stays.aid }, drawn: await drawn(p, moved), ...await facts(p, id, moved) }));
  } finally {
    await start(); await online(p);
    await p.evaluate(id => { if (id) window.__canvas.removeNode(id); }, id);
    await tidied(p); await p.close();
  }
});
