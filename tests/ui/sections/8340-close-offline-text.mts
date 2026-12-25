import fs from 'node:fs';
import path from 'node:path';
import type { Page } from 'playwright-core';
import { check, section, until } from '../shared.mts';
import { H, ORIGIN, harnessCtl, newDaemonContext, pageText, settled, tidied } from '../daemon.mts';

// N96: words typed while edwind is away, when the tab is loaded again and when it is closed.
await section('Closing a tab with words edwind has not got', async () => {
  const context = await newDaemonContext();   // the tabs share the browser's storage, as those of one person do
  const load = async () => {
    const p = await context.newPage(); await p.goto(ORIGIN + '/');
    await until(() => p.evaluate(() => window.__canvas?.BOOTED && window.__perf?.frame?.ready), 30000); return p;
  };
  let away = false;
  const stop = async () => { away = true; await harnessCtl('stop edit'); }, start = async () => { if (away) { away = false; await harnessCtl('start edit'); } };
  const online = (p: Page) => until(() => p.evaluate(() => window.__perf?.frame?.online), 30000);
  const show = async (p: Page) => {
    await p.evaluate(id => window.__canvas.jumpNode(window.__canvas.S.nodes[id], 1), id);
    if (!await until(() => p.evaluate(id => !!window.__canvas.live[id]?.frame, id))) throw new Error('the card has no editor: ' + await p.evaluate(id => { const { live, FR, S } = window.__canvas, L = live[id]; return JSON.stringify({ buf: L?.buf?.id, version: L?.buf?.sver, opening: !!L?.open, held: FR.hold.has(id), online: FR.online, cam: S.cam }); }, id));
  };
  const type = async (p: Page, words: string) => {
    await show(p);
    await p.locator(`.node[data-id="${id}"] .edwin-frame .ln`).first().click();
    await until(() => p.evaluate(() => !!document.activeElement?.closest('.edwin-frame')));
    await p.keyboard.press('Shift+G'); await p.keyboard.press('Shift+A'); await p.keyboard.type(words); await p.keyboard.press('Escape');
    if (!(await pageText(p, id)).includes(words)) throw new Error('the words are not on the page: ' + await pageText(p, id));
  };
  let p = await load(), id = '';
  try {
    await online(p); await until(() => p.evaluate(() => Object.values<BoardNode>(window.__canvas.S.nodes).every(n => n.kind !== 'buffer' || n.buf)), 30000);
    id = await p.evaluate(() => window.__canvas.addNode({ kind: 'buffer', name: 'n96-page', x: 27000, y: 21000, w: 480, h: 340, text: 'on the disk' }).id);
    const buf = await until(() => p.evaluate(id => (window.__canvas.S.nodes[id] as PageNode).buf || null, id), 15000) as string; await settled(p); await show(p);
    const file = () => fs.readFileSync(path.join(H.notesDir, buf), 'utf8');

    await stop(); await until(() => p.evaluate(() => window.__perf?.frame?.online === false), 30000);
    await type(p, ' and typed before a reload'); await settled(p);
    // A new editor image: the page is about to load itself again (here it never does), and the person closes it by hand first.
    const asksThen = await p.evaluate(() => {
      const later = window.setTimeout; window.setTimeout = (() => 0) as unknown as typeof setTimeout;
      (window.Ed.sync as unknown as { emit(event: string): void }).emit('epoch'); window.setTimeout = later;
      const e = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(e); return e.defaultPrevented;
    });
    check('N96: closing by hand asks too when the page is about to load itself again', asksThen);
    await p.reload(); await start(); await online(p);
    const kept = await until(() => file().includes('typed before a reload'));
    check('N96: words typed while edwind is away reach the file after a reload', kept, file());

    await p.evaluate(id => window.__canvas.jumpNode(window.__canvas.S.nodes[id], 1), id); await p.locator(`.node[data-id="${id}"] .edwin-frame .ln`).first().waitFor();
    await until(() => p.evaluate(buf => { const b = window.Ed.sync.buffers.get(buf); return !b || !b.inflight && !b.queue?.length; }, buf));
    await stop(); await until(() => p.evaluate(() => window.__perf?.frame?.online === false), 30000);
    await type(p, ' and typed before closing'); await settled(p);
    let asked = 0; p.on('dialog', d => { asked++; void d.accept(); });
    // The same tab with nothing waiting: a second one, opened while edwind is away.
    const idle = await context.newPage(); let askedIdle = 0; idle.on('dialog', d => { askedIdle++; void d.accept(); });
    await idle.goto(ORIGIN + '/'); await until(() => idle.evaluate(() => window.__canvas?.BOOTED && window.__canvas.FR.tried && !window.__canvas.FR.online), 30000); await idle.mouse.click(5, 5); await settled(idle);
    const idleClosed = idle.waitForEvent('close'); await idle.close({ runBeforeUnload: true }); await idleClosed;
    check('N96: closing a tab without such words asks nothing while edwind is away', !askedIdle, askedIdle);
    const checkpoint = await p.evaluate(buf => { const b = window.Ed.sync.buffers.get(buf)!; return { unsent: (b.queue?.length || 0) + (b.inflight ? 1 : 0) }; }, buf);
    const closed = p.waitForEvent('close'); await p.close({ runBeforeUnload: true }); await closed;
    await start(); p = await load(); await online(p);
    const recovered = await until(() => file().includes('typed before closing') || null, 4000);
    check('N96: closing the tab while edwind is away asks first, or the words are there again in the next tab', asked > 0 || recovered,
      JSON.stringify({ asked, checkpoint, file: file(), 'next tab': await pageText(p, id), localStorage: await p.evaluate(() => Object.entries(localStorage).filter(([, v]) => v.includes('typed before closing')).map(([k]) => k)) }));
  } finally {
    await start(); await online(p);
    await p.evaluate(id => { if (id) window.__canvas.removeNode(id); }, id);
    await tidied(p); await context.close();
  }
});
