import fs from 'node:fs';
import path from 'node:path';
import { check, section, shot, sleep, until } from '../shared.mts';
import { H, barOf, dpage, harnessCtl, pageText, settled } from '../daemon.mts';

// N85: Edwin gives typed text that no longer fits the saved page to 'kept-aside'; both versions stay until the person has chosen.
await section('typed text set aside', async () => {
  const p = await dpage(); await until(() => p.evaluate(() => window.__perf?.frame?.online), 30000);
  const saved = async (what: string) => { if (!await settled(p)) throw new Error(`${what}: the board is not saved: ${(await barOf(p)).text}`); };
  // A new board's own pages move to their files first; a card added meanwhile is a rival change for the other tab.
  await until(() => p.evaluate(() => Object.values<BoardNode>(window.__canvas.S.nodes).every(n => n.kind !== 'buffer' || n.buf)), 30000);
  await saved('at the start');
  const base = '# Plan\n\nfirst line\nlast line\n', typed = '# Plan\n\nfirst line\nwritten while it was away\nlast line\n';
  const id = await p.evaluate((text: string) => window.__canvas.addNode({ kind: 'buffer', name: 'n85-page', x: 18000, y: 12000, w: 480, h: 340, text }).id, base);
  const buf = await until(() => p.evaluate((id: string) => window.__canvas.S.nodes[id]?.buf || null, id), 15000) as string; await saved('with the page');
  const file = () => fs.readFileSync(path.join(H.notesDir, buf), 'utf8');
  const aside = (text: string) => p.evaluate(({ buf, text, base }) => { (window.Ed.sync as unknown as { emit(ev: string, o: unknown): void }).emit('kept-aside', { buf, copy: { text }, why: 'snapshot', base }); }, { buf, text, base });
  const stored = () => p.evaluate(() => Object.keys(localStorage).filter(k => k.includes('kept-aside:')).length);
  const shown = async () => { const b = await barOf(p); return !b.hidden && b.key === 'kept' ? b.text : null; };
  const open = async () => { await p.click('#bar .acts button'); await p.waitForSelector('dialog.kept-aside[open]'); };
  const press = (label: string) => p.click(`dialog.kept-aside button:text-is("${label}")`);
  const gone = () => until(async () => await shown() === null && await stored() === 0, 8000);
  const show = async () => { await p.evaluate((id: string) => { const C = window.__canvas; C.jumpNode(C.S.nodes[id], 1); }, id); await until(() => p.evaluate((id: string) => !!window.__canvas.live[id]?.frame, id), 8000); };
  const undo = () => p.evaluate((buf: string) => window.Ed.undoStep(window.Ed.sync.buffers.get(buf)!), buf);

  await aside(typed);
  const first = await until(shown, 3000), kept = await stored();
  await p.reload(); await until(() => p.evaluate(() => window.__canvas?.BOOTED)); await until(() => p.evaluate(() => window.__perf?.frame?.online), 30000);
  const again = await until(shown, 5000);
  check('N85: the bar names the page whose typed text was set aside, and is there again after a reload', !!first?.includes('n85-page') && kept === 1 && again === first, JSON.stringify({ first, kept, again }));

  await p.bringToFront(); await show(); await open(); await shot(p, 'kept-aside');
  const marks = await p.evaluate(() => [...document.querySelectorAll('dialog.kept-aside section')].map(s => ({ text: s.querySelector('pre')!.textContent, mark: s.querySelector('mark')?.textContent ?? null })));
  check('N85: the comparison shows both versions and marks the lines that differ', JSON.stringify(marks) === JSON.stringify([{ text: base, mark: null }, { text: typed, mark: 'written while it was away' }]), JSON.stringify(marks));
  await press('Put my marked lines below');
  const below = base + 'written while it was away';
  const put = await until(async () => await pageText(p, id) === below && file().trimEnd() === below, 10000), cleared = await gone();
  await undo(); const undone = await until(async () => await pageText(p, id) === base, 3000);
  check('N85: the marked lines go below the page and into its file, the stored text goes, and undo works', !!put && !!cleared && !!undone, JSON.stringify({ put, cleared, undone, text: await pageText(p, id), file: file() }));

  await aside(typed); await until(shown, 3000); await open(); await press('Take my text');
  const took = await until(async () => await pageText(p, id) === typed && file() === typed, 10000), cleared2 = await gone();
  await undo(); const undone2 = await until(async () => await pageText(p, id) === base, 3000);
  check('N85: taking the typed text puts it on the page and into its file, the stored text goes, and undo works', !!took && !!cleared2 && !!undone2, JSON.stringify({ took, cleared2, undone2, text: await pageText(p, id), file: file() }));

  await aside(typed); await sleep(20); await aside(typed + 'and more\n'); await until(shown, 3000);
  const two = await stored(); await open(); await press('Decide later'); const later = await stored();
  await open(); await press('Keep the saved page');
  const one = await stored(), rest = await shown();
  await open(); const second = await p.evaluate(() => document.querySelectorAll('dialog.kept-aside pre')[1].textContent);
  check('N85: two texts are both offered, deciding later keeps them, and keeping the saved page drops one', two === 2 && later === 2 && one === 1 && !!rest && second === typed + 'and more\n' && await pageText(p, id) === base, JSON.stringify({ two, later, one, rest, second }));

  await p.evaluate((id: string) => { const C = window.__canvas; C.pageEdit(C.S.nodes[id], 0, 0, 'new top\n'); }, id);
  await press('Take my text');
  const told = await until(() => p.evaluate(() => document.querySelector('dialog.kept-aside[open] p')?.textContent?.includes('changed meanwhile') || null), 5000);
  check('N85: a page that changed while the comparison was open is not overwritten; the comparison comes again', !!told && await pageText(p, id) === 'new top\n' + base && await stored() === 1, JSON.stringify({ told, text: await pageText(p, id) }));
  await press('Keep the saved page'); await gone();

  await aside(base.replace('# Plan', '# New plan').replace('last line', 'the end')); await until(shown, 3000); await open();
  const apart = await p.evaluate(() => [...document.querySelectorAll('dialog.kept-aside section:last-child mark')].map(m => m.textContent));
  check('N85: an unchanged line between two changed ones is not marked', JSON.stringify(apart) === JSON.stringify(['# New plan', 'the end']), JSON.stringify(apart));
  await press('Keep the saved page'); await gone();

  await aside(typed); await until(shown, 3000); await open();
  const other = await dpage(); await until(async () => { const b = await barOf(other); return b.key === 'kept' || null; }, 30000);
  await other.click('#bar .acts button'); await other.waitForSelector('dialog.kept-aside[open]');
  await other.click('dialog.kept-aside button:text-is("Keep the saved page")'); await other.close();
  const closed = await until(() => p.evaluate(() => !document.querySelector('dialog.kept-aside') || null), 5000);
  check('N85: a choice made in another tab closes the comparison here', !!closed && await shown() === null && await stored() === 0, JSON.stringify({ closed, stored: await stored() }));

  // The real event: edwind comes back with another history of the page than the one this text was typed on.
  await p.evaluate((id: string) => { const C = window.__canvas; C.pageEdit(C.S.nodes[id], 0, 0, 'earlier words\n'); }, id);
  await until(() => file().startsWith('earlier words\n'), 10000); await saved('before edwind stops');
  await p.bringToFront(); await show(); await p.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await p.keyboard.press('Enter'); await until(() => p.evaluate(() => !!document.activeElement?.closest('.edwin-frame') || null), 5000);
  await harnessCtl('stop edit'); await until(() => p.evaluate(() => !window.__perf?.frame?.online), 10000);
  await p.keyboard.press('Shift+G'); await p.keyboard.press('Shift+A'); await p.keyboard.type('typed while it was away'); await p.keyboard.press('Escape');
  const local = await pageText(p, id);
  const buffers = path.join(path.dirname(H.stateDir), 'edit', 'buffers');
  const journal = fs.readdirSync(buffers).map(f => path.join(buffers, f)).find(f => f.endsWith('.jsonl') && fs.readFileSync(f, 'utf8').includes('earlier words'))!;
  fs.writeFileSync(journal, fs.readFileSync(journal, 'utf8').replaceAll('earlier words', 'another words'));
  await harnessCtl('start edit');
  const real = await until(shown, 30000); if (real) await open();
  const sides = await p.evaluate(() => [...document.querySelectorAll('dialog.kept-aside pre')].map(e => e.textContent));
  const mine = await p.evaluate(() => [...document.querySelectorAll('dialog.kept-aside section:last-child mark')].map(m => m.textContent));
  if (real) { await shot(p, 'kept-aside-real'); await press('Put my marked lines below'); }
  const both = await until(() => file().includes('another words') && file().includes('typed while it was away'), 10000);
  check('N85: text typed while edwind was away, which came back with another history, is set aside, shown and can be put below', !!real?.includes('n85-page') && !!local?.includes('typed while it was away') &&
    sides[1] === local && !!sides[0]?.startsWith('another words\n') && mine.length === 1 && mine[0].includes('typed while it was away') && !!both && !!await gone(), JSON.stringify({ real, local, sides, mine, file: file() }));

  await aside(typed); await until(shown, 3000); await open();
  const before = await pageText(p, id);
  await p.evaluate(() => { for (const k of Object.keys(localStorage)) if (k.includes('kept-aside:')) localStorage.removeItem(k); });   // another tab's choice, before its event is here
  await press('Take my text');
  const late = await until(async () => await shown() === null && await p.evaluate(() => !document.querySelector('dialog.kept-aside')), 5000);
  check('N85: a text another tab has just decided is not written any more', !!late && await pageText(p, id) === before, JSON.stringify({ late, before, text: await pageText(p, id) }));

  // A page no card shows: only the comparison holds it open.
  const loose = path.join(H.notesDir, 'n85-loose.md'); fs.writeFileSync(loose, base);
  await p.evaluate(({ text, base }) => { (window.Ed.sync as unknown as { emit(ev: string, o: unknown): void }).emit('kept-aside', { buf: 'n85-loose.md', copy: { text }, why: 'snapshot', base }); }, { text: typed, base });
  await until(shown, 3000); await open();
  await p.evaluate(() => { const b = window.Ed.sync.buffers.get('n85-loose.md')!; window.Ed.applyOps(b, [[0, '', 'new top\n']], 'local'); });
  await until(() => fs.readFileSync(loose, 'utf8').startsWith('new top'), 10000);
  await press('Take my text');
  const toldLoose = await until(() => p.evaluate(() => document.querySelector('dialog.kept-aside[open] p')?.textContent?.includes('changed meanwhile') || null), 5000);
  await press('Take my text');
  const tookLoose = await until(() => fs.readFileSync(loose, 'utf8') === typed, 10000), clearedLoose = await gone();
  check('N85: a page without a card takes the typed text also after its comparison was refreshed', !!toldLoose && !!tookLoose && !!clearedLoose, JSON.stringify({ toldLoose, tookLoose, clearedLoose, file: fs.readFileSync(loose, 'utf8') }));

  await p.evaluate(() => { Storage.prototype.setItem = () => { throw new DOMException('full', 'QuotaExceededError'); }; });
  await aside(typed);
  const refused = await until(shown, 3000);
  const asks = await p.evaluate(() => { const e = new Event('beforeunload', { cancelable: true }); dispatchEvent(e); return e.defaultPrevented; });
  check('N85: leaving the page asks first while the only copy of a text is in this tab', asks, String(asks));
  check('N85: when the browser refuses to store the text, the bar says that a reload loses it', !!refused?.includes('it is lost when this tab reloads or closes') && await stored() === 0, JSON.stringify({ refused }));
  await open(); await press('Keep the saved page');
  await p.reload(); await until(() => p.evaluate(() => window.__canvas?.BOOTED));
  await p.evaluate((id: string) => window.__canvas.removeNode(id), id); await settled(p); await p.close();
});
