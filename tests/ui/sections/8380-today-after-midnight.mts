import fs from 'node:fs';
import path from 'node:path';
import { check, section, until } from '../shared.mts';
import { H, dpage, settled, tidied } from '../daemon.mts';

// N100: a tab that stays open past midnight.
await section('Today in a tab left open past midnight', async () => {
  const p = await dpage(true, { isolated: true }), day = '2093-01-02', journal = path.join(H.notesDir, 'journal');
  const files = () => { try { return fs.readdirSync(journal); } catch { return []; } };
  const had = files(); let old: string[] = [];
  try {
    await until(() => p.evaluate(() => window.__perf?.frame?.online), 30000); await until(() => p.evaluate(() => Object.values<BoardNode>(window.__canvas.S.nodes).every(n => n.kind !== 'buffer' || n.buf)), 30000); await settled(p);
    old = await p.evaluate(() => Object.keys(window.__canvas.S.nodes));
    const loaded = await p.evaluate(() => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; });
    await p.clock.setFixedTime(new Date(2093, 0, 2, 0, 5));
    const seen = () => p.evaluate(() => { const C = window.__canvas, n = C.S.nodes[C.activeId!]; return { name: n?.name, buf: n?.kind === 'buffer' ? n.buf : undefined }; });
    await p.evaluate(() => window.__canvas.setView('canvas')); await p.evaluate(() => { void window.L.call('wb-open-today'); });
    await until(async () => (await seen()).buf?.startsWith('journal/') || null);
    const canvas = await seen();
    check('N100: "today" on the canvas is the day it is now', canvas.buf === `journal/${day}.md`, JSON.stringify({ loaded, now: day, opened: canvas, 'new files': files().filter(f => !had.includes(f)) }));
    const tool = await p.evaluate(async () => { const t = window.__canvas.AGENT_TOOLS.find((t: { name: string }) => t.name === 'journal')!; const r = await t.run({ day: 'today' }, {}); return JSON.stringify(r); });
    check('N100: so it is for the journal tool of an agent', tool.includes(day), JSON.stringify({ loaded, now: day, tool: tool.slice(0, 200) }));
    await p.evaluate(() => window.__canvas.openView('editor')); await p.evaluate(() => window.L.call('wb-open-today'));
    const editor = await until(() => p.evaluate(() => { const id = window.__canvas.ED.frame?.buffer.id; return id?.startsWith('journal/') ? id : null; }));
    check('N100: so it is in the Editor', editor === `journal/${day}.md`, editor);
  } finally {
    await p.evaluate(() => window.__canvas.openView('canvas'));
    await p.evaluate(old => { for (const id of Object.keys(window.__canvas.S.nodes)) if (!old.includes(id)) window.__canvas.removeNode(id); }, old);
    await tidied(p); await p.close();
    for (const f of files()) if (!had.includes(f)) fs.rmSync(path.join(journal, f), { force: true });
  }
});
