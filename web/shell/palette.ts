import { ask } from '../board/connection';
import { dirty, syncBuffers, toJsonCanvas } from '../board/persistence';
import { INFO } from '../board/rpc';
import { animateTo, cam, cameraHistory, camTarget, fitAll, leaveFocus, pushHistory } from '../canvas/camera';
import { placeFrame, renderTree, toggleTree, updateAllTitles } from '../canvas/cards';
import { setTool } from '../canvas/input';
import { folderPath, FSHAPES, fullPath, kidsOf, setMode, stashed } from '../canvas/layout';
import { confirmSessionKill, jumpBuffer, jumpNode, newAt, PLACE, spawnChild } from '../canvas/nodes';
import { adopt, compact, findFolder, jumpFolder, LAYOUT_UNDO, layoutUndo, pickClear, PICKED, pickToggle, REMOVE_UNDO,
  removeSelection, removeUndo, SEL, sketchFromSelection } from '../canvas/selection';
import { newAgentCard } from '../cards/agent';
import { newSketch, sketchCopy } from '../cards/create';
import { imageFromFile, pasteFromClipboard } from '../cards/images';
import { pdfFindAsk, pdfFromDevice, pdfFromPath, pdfQuote } from '../cards/pdf';
import { $, $$, clamp, el, GRID } from '../core/dom';
import { activeId, camBack, camFwd, clean, frameList, live, nodeList, pathOf, S } from '../core/state';
import { bufferAddress, colIndex, fmtAddr, resolveBufferAddress } from '../pages/address';
import { openPage, openToday } from '../pages/links';
import { pageAnchors, pageState } from '../pages/text-doc';
import { deskOff } from '../places/desks';
import { leaderName, LEADERS } from './actions';
import { setTheme, toast, toggleDock, toggleDockTerm } from './chrome';
import { edOpen } from '../views/editor';
import { setView, VIEW } from '../views/switch';
import { PANE_W, setPaneW, toggleSide } from '../views/tasks';

// ------------------------------------------------------------------ palette
// ------------------------------------------------------------------ command palette: fuzzy search over everything you can open or do
const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent || '');
export const keyLabel = (k: string | undefined) => (k || '').replace(/Mod-/g, IS_MAC ? '⌘' : 'Ctrl-').replace(/Alt-/g, IS_MAC ? '⌥' : 'Alt-');
// fzf-style: every query character must appear in order; runs, word starts and prefixes score higher.
export function fuzzy(q: string, s: string): { score: number; idx: number[] } | null {
  if (!q) return { score: 0, idx: [] };
  const t = s.toLowerCase(); let qi = 0, score = 0, last = -2; const idx: number[] = [];
  for (let i = 0; i < t.length && qi < q.length; i++) {
    if (t[i] !== q[qi]) continue;
    let b = 1; if (i === last + 1) b += 5; if (i === 0 || /[\s\/\-_›.:#@(]/.test(t[i - 1])) b += 8;
    score += b; idx.push(i); last = i; qi++;
  }
  if (qi < q.length) return null;
  if (t.startsWith(q)) score += 12;
  return { score: score - t.length * 0.03 - idx[0] * 0.2, idx };
}
export const CMDS: PaletteItem[] = [];
// keys: a label, or @command to show where web/keys.ts binds that command (so the palette follows the keymaps)
export function cmd(title: string, run: () => unknown, keys = '', when: (() => unknown) | null = null) {
  const kc = keys[0] === '@' ? keys.slice(1) : null;
  CMDS.push({ k: 'command', l: title, get keys() { return kc ? WBKeys.whereIs(kc, LEADERS[leaderName()].key) : keys; }, run, when, cmd: true });
}
const activeFolder = () => { const a = S.nodes[activeId!]; return a ? (a.kind === 'frame' ? a : (a.in && S.nodes[a.in]) as FrameNode | null) : null; };
export function onCanvas(fn: () => unknown): () => void { return () => { if (VIEW !== 'canvas') setView('canvas'); fn(); }; }
/* What the palette shows while a picker is open: its prompt and items, where it opened as a menu, and what had the keys. */
interface PalettePick { prompt: string; items: PaletteItem[]; at: BoardPoint | null; ret: HTMLElement | null }
export let PICK: PalettePick | null = null;  // a sub-list the palette shows instead of everything (pick a folder, a page name…)
export function clearPalettePick(): void { PICK = null; }
// at {x, y}: the palette opens there as a menu (the right-click menu), clamped to the window, with no scrim. The menu
// remembers what had the keys (a terminal, an Edwin frame) and closing it gives them back, unless the pick moved them
export function openPicker(prompt: string, items: PaletteItem[], at: BoardPoint | null = null) {
  const a = document.activeElement as HTMLElement | null, ret = at && a && a !== document.body && !a.closest('#palette') ? a : null;
  PICK = { prompt, items, at, ret }; openPalette(''); ($('#pal-in') as HTMLInputElement).placeholder = prompt;
}
export function palSearch(q: string): PaletteItem[] {
  const out: PaletteItem[] = [], raw = q.trim(), ql = raw.toLowerCase();
  if (PICK) return rank(PICK.items, ql);
  if (q.startsWith('>save')) {
    const name = q.slice(5).trim();
    return [{ k: 'view', l: name ? `Save this view as “${name}”` : 'Type a name for this view', run: () => { if (!name) return; S.views[name] = { ...cam() }; dirty(); toast(`View “${name}” saved. Find it in the palette.`); } }];
  }
  if (q.startsWith('>')) return rank(CMDS.filter(c => !c.when || c.when()), ql.slice(1).trim(), true);
  // exact addresses first: page › heading ¶n, Folder/B3, @x,y
  if (q.includes('›') || /¶\s*\d/.test(q)) { const r = resolveBufferAddress(q); if (r) out.push({ k: 'position', l: fmtAddr(bufferAddress(r.node, pageState(r.node)!, r.pos)), s: 'buffer address', run: () => jumpBuffer(r.node, r.pos), score: 1e6 }); }
  let m = raw.match(/^(.+)\/([A-Za-z]{1,2})(\d{1,3})$/);
  if (m) { const f = findFolder(m[1]); if (f) { const cx = f.x + colIndex(m[2]) * GRID, cy = f.y + (+m[3] - 1) * GRID; out.push({ k: 'cell', l: `${f.name}/${m[2].toUpperCase()}${m[3]}`, s: 'folder cell', score: 1e6, run: onCanvas(() => { pushHistory(); animateTo(camTarget(cx, cy, GRID, GRID, 1.6)); }) }); } }
  m = raw.match(/^@\s*(-?\d+)\s*,\s*(-?\d+)$/);
  if (m) out.push({ k: 'point', l: `@${m[1]},${m[2]}`, s: 'world coordinates', score: 1e6, run: onCanvas(() => { leaveFocus(); pushHistory(); animateTo(camTarget(+m[1] - 200, +m[2] - 150, 400, 300, cam().z)); }) });
  const cands: PaletteItem[] = [];
  for (const n of nodeList()) cands.push({ k: n.kind === 'term' ? 'shell' : n.kind === 'buffer' ? 'page' : n.kind, l: pathOf(n.id), s: (folderPath(n) ? folderPath(n) + '/' : '') + (deskOff(n) ? ' (not on this desk)' : stashed(n) ? ' (in a deck)' : ''), run: () => (n.kind === 'buffer' && VIEW === 'editor' ? edOpen(n) : jumpNode(n)) });
  for (const f of frameList()) cands.push({ k: 'folder', l: fullPath(f) + '/', s: `${f.mode || 'free'} · ${kidsOf(f.id).length} item(s)`, run: () => jumpFolder(f) });
  for (const n of nodeList()) {
    const pst = n.kind === 'buffer' && pageState(n); if (!pst) continue;
    for (const a of pageAnchors(n)) if (a.label) cands.push({ k: 'anchor', l: `${n.name}#${a.label}`, s: fmtAddr(bufferAddress(n, pst, a.pos)), run: () => jumpBuffer(n, a.pos) });
  }
  for (const [name, v] of Object.entries(S.views)) cands.push({ k: 'view', l: name, s: `saved view · ${Math.round(v.z * 100)}%`, run: onCanvas(() => { leaveFocus(); pushHistory(); animateTo(v); }) });
  if (!ql) {
    const recent = (S.recentCmds || []).map(t => CMDS.find(c => c.l === t)).filter(c => c && (!c.when || c.when())) as PaletteItem[];
    return [...recent.map(c => ({ ...c, s: 'recent' })), ...cands.slice(0, 30)];
  }
  const ranked = rank([...cands, ...CMDS.filter(c => !c.when || c.when())], ql);
  if (ql.length >= 3) {
    for (const n of nodeList()) {
      if (n.kind === 'buffer' && pageState(n)) {
        const st = pageState(n)!, low = st.doc.toString().toLowerCase(); let i = low.indexOf(ql), c = 0;
        while (i >= 0 && c++ < 3) { ranked.push({ k: 'text', l: fmtAddr(bufferAddress(n, st, i)), s: 'match in page', run: (p => () => jumpBuffer(n, p))(i) }); i = low.indexOf(ql, i + 1); }
      } else if (live[n.id]?.term) {
        const L = live[n.id], b = L.term!.buffer.active;
        for (let i = b.length - 1, c = 0; i >= 0 && c < 2; i--) {
          const t = b.getLine(i)?.translateToString(true) || '';
          if (t.toLowerCase().includes(ql)) { c++; ranked.push({ k: 'output', l: `${pathOf(n.id)} › L${i + 1}`, s: t.trim().slice(0, 60), run: (line => () => jumpNode(n, 1, () => L.term!.scrollToLine(Math.max(0, line - 3))))(i) }); }
        }
      }
    }
  }
  return [...out, ...ranked].slice(0, 60);
}
function rank(list: PaletteItem[], ql: string, keepOrder?: boolean): PaletteItem[] {
  if (!ql) return keepOrder ? list.slice() : list.slice(0, 60);
  const scored: (PaletteItem & { score: number })[] = [];
  for (const it of list) { const f = fuzzy(ql, it.l); if (f) scored.push({ ...it, idx: f.idx, score: f.score + (it.cmd ? 0 : 0.5) }); }
  return scored.sort((a, b) => b.score - a.score).slice(0, 60);
}
export function openPalette(prefill: string) {
  const P = $('#palette')!, box = $('.pal', P)!, at = PICK?.at;
  P.hidden = false; const i = $('#pal-in') as HTMLInputElement; i.value = prefill; i.placeholder = PICK ? PICK.prompt : 'Search pages, shells, folders… or > for commands';
  i.focus(); i.setSelectionRange(prefill.length, prefill.length); renderPalette();
  P.classList.toggle('at', !!at); box.style.left = box.style.top = '';
  if (at) { const r = box.getBoundingClientRect(); box.style.left = clamp(at.x + 2, 16, innerWidth - r.width - 16) + 'px'; box.style.top = clamp(at.y + 2, 16, innerHeight - r.height - 16) + 'px'; }
}
export function closeOverlays() {
  const ret = PICK?.ret;
  document.querySelector<HTMLDialogElement>('#grant[open], #navigation-dialog[open]')?.close();   // dismissal settles the open decision as denial
  $$('.overlay').forEach(o => o.hidden = true); PICK = null;
  if (ret) setTimeout(() => {   // after the press that closed it (its mousedown moves focus) and after the pick's own run
    const a = document.activeElement;
    if (!ret.isConnected || $$('.overlay').some(o => !o.hidden) || (a && a !== document.body && a !== $('#pal-in'))) return;   // a picker or prompt the pick opened keeps them
    const L = ret.closest('.xterm') && Object.values(live).find(L => L?.term?.element?.contains(ret));
    L ? L.term!.focus() : ret.focus({ preventScroll: true });
  });
  const p = PLACE.at; if (p) setTimeout(() => { if (PLACE.at === p) PLACE.at = null; });   // a pick made from the closing palette runs first
}
function hl(text: string, idx?: number[]): DocumentFragment {
  const f = document.createDocumentFragment(); if (!idx?.length) { f.append(text); return f; }
  const set = new Set(idx); let buf = '';
  for (let i = 0; i < text.length; i++) {
    if (set.has(i)) { if (buf) f.append(buf); buf = ''; const b = document.createElement('mark'); b.textContent = text[i]; f.append(b); } else buf += text[i];
  }
  if (buf) f.append(buf); return f;
}
export function renderPalette() {
  palItems = palSearch(($('#pal-in') as HTMLInputElement).value); palSel = 0;
  const list = $('#pal-list')!; list.replaceChildren();
  palItems.forEach((it, i) => {
    const d = el('div', 'pi' + (i === palSel ? ' sel' : '')); d.setAttribute('role', 'option');
    d.innerHTML = '<span class="k"></span><span class="l"></span><span class="s"></span><kbd class="pk"></kbd>';
    $('.k', d)!.textContent = it.k!; $('.l', d)!.append(hl(it.l, it.idx)); $('.s', d)!.textContent = it.s || ''; $('.pk', d)!.textContent = keyLabel(it.keys);
    d.onclick = () => runItem(it);
    list.append(d);
  });
  if (!palItems.length) list.append(Object.assign(el('div', 'pal-hint'), { innerHTML: 'No match. Type <code>&gt;</code> for commands, or a path, <code>Folder/B3</code>, <code>page › heading ¶2</code>, <code>page#anchor</code>, <code>@x,y</code>.' }));
}
async function runItem(it: PaletteItem) {
  if (it.cmd) { const r = S.recentCmds = (S.recentCmds || []).filter(t => t !== it.l); r.unshift(it.l); r.length = Math.min(r.length, 5); dirty(); }
  if (!it.keepOpen) closeOverlays();
  try { await it.run(); }
  catch (e) { toast(e instanceof Error ? e.message : String(e), 6000); }
}
export let palItems: PaletteItem[] = [], palSel = 0;
export function setPaletteSelection(value: typeof palSel): void { palSel = value; }
export function askName(label: string, value: string, cb: (v: string) => unknown) { ask(label, value, cb); }
function pickFolder(prompt: string, cb: (f: FrameNode | null) => unknown) {
  openPicker(prompt, [{ k: 'canvas', l: '(loose on the canvas)', run: () => cb(null) }, ...frameList().map(f => ({ k: 'folder', l: fullPath(f) + '/', s: f.mode || 'free', run: () => cb(f) }))]);
}

export function registerPalette(): void {
  $('#palette')!.addEventListener('pointerdown', (e: PointerEvent) => { if (e.target === e.currentTarget && (e.currentTarget as HTMLElement).classList.contains('at')) closeOverlays(); });   // a menu closes on a press outside it
  $('#pal-in')!.addEventListener('input', renderPalette);
  $('#pal-in')!.addEventListener('keydown', (e: KeyboardEvent) => {
    const move = (d: number) => { palSel = clamp(palSel + d, 0, palItems.length - 1); $$('#pal-list .pi').forEach((x, i) => x.classList.toggle('sel', i === palSel)); $$('#pal-list .pi')[palSel]?.scrollIntoView({ block: 'nearest' }); };
    if (e.key === 'ArrowDown' || (e.ctrlKey && ['n', 'j'].includes(e.key.toLowerCase()))) { e.preventDefault(); move(1); }
    else if (e.key === 'ArrowUp' || (e.ctrlKey && ['p', 'k'].includes(e.key.toLowerCase()))) { e.preventDefault(); move(-1); }
    else if (e.key === 'Enter') { e.preventDefault(); const it = palItems[palSel]; if (it) runItem(it); else closeOverlays(); }
  });

  // Every action in the app is a command here. Keys show what is bound; the palette is the way to find the rest.
  {
    const VN: Record<string, string> = { canvas: 'Canvas', ranger: 'Navigator (ranger)', graph: 'Graph', editor: 'Editor', outline: 'Outline', tasks: 'Tasks', agents: 'Agents' };
    ['canvas', 'ranger', 'graph', 'editor', 'outline', 'tasks', 'agents'].forEach(v => cmd(`View: ${VN[v]}`, () => setView(v), '@view.' + v));  // Review is registered with its view
  }
  cmd('Toggle folder tree', () => toggleTree(), '@tree.toggle');
  cmd('Toggle the docked terminal', () => toggleDockTerm(), '@dock.toggle');
  cmd('Side pane: wider', () => { toggleSide(true); setPaneW((S.paneW || PANE_W) + 80, true); }, '@pane.wider');
  cmd('Side pane: narrower', () => { toggleSide(true); setPaneW((S.paneW || PANE_W) - 80, true); }, '@pane.narrower');
  cmd('Side pane: reset width', () => setPaneW(PANE_W, true));
  for (const [t, name, key] of [['select', 'select and move', 'V'], ['area', 'select an area (ink, shapes, cards)', 'S'], ['rect', 'rectangle', 'R'], ['diamond', 'diamond', 'D'], ['ellipse', 'ellipse', 'O'], ['arrow', 'arrow', 'A'], ['pen', 'pen', 'P'], ['text', 'text', 'T'], ['erase', 'eraser', 'E']])
    cmd(`Tool: ${name}`, onCanvas(() => setTool(t)), '@tool.' + t);
  cmd('Selection: remove it (ink, shapes, cards)', onCanvas(() => removeSelection()), '@selection.remove', () => PICKED.size > 0 || SEL.strokes.size > 0 || SEL.shapes.size > 0);
  cmd('Selection → sketch card', onCanvas(() => sketchFromSelection()), '', () => SEL.strokes.size > 0);
  cmd('Undo the last removal', () => removeUndo(), '', () => !!REMOVE_UNDO);
  for (const c of ['ink', 'red', 'blue']) cmd(`Ink colour: ${c}`, onCanvas(() => { $(`.sw[data-color="${c}"]`)!.click(); }));
  cmd('Show or hide drawing tools', () => toggleDock('draw'));
  cmd('Show or hide the add bar', () => toggleDock('new'));
  cmd('New agent card…', onCanvas(() => newAgentCard()), '', () => (INFO?.agents || []).length);
  {
    const acpActive = () => S.nodes[activeId!]?.kind === 'acp' ? live[activeId!]?.backend : null;
    cmd('Agent: start a new session in the active card (ends the current one)', () => acpActive()?.restart!(), '', () => !!acpActive());
    cmd('Agent: end the active card\'s session (the card stays, ↻ revives)', () => { const n = S.nodes[activeId!], L = live[activeId!]; if (n && L) confirmSessionKill(n, L); }, '', () => !!acpActive()?.sum?.alive);
  }
  cmd('New browser window…', onCanvas(() => $('#add-web')!.click()));
  cmd('New sketch (write on it with the pen)', onCanvas(() => newSketch()));
  cmd('Paste onto the canvas: an image, text or copied cards', onCanvas(() => pasteFromClipboard()), '@clip.paste');
  cmd('New image from a file…', onCanvas(() => imageFromFile()));
  cmd('Open a PDF from this device…', onCanvas(() => pdfFromDevice()));
  cmd('Open a PDF on the host…', () => askName('Path of the PDF on the host', '', p => pdfFromPath(p.trim())));
  cmd('Ink: copy as PNG (the selected strokes, or the active sketch card)', () => sketchCopy('png', SEL.strokes.size ? null : S.nodes[activeId!]), '', () => SEL.strokes.size > 0 || S.nodes[activeId!]?.kind === 'sketch');
  cmd('Ink: copy as SVG (the selected strokes, or the active sketch card)', () => sketchCopy('svg', SEL.strokes.size ? null : S.nodes[activeId!]), '', () => SEL.strokes.size > 0 || S.nodes[activeId!]?.kind === 'sketch');
  cmd('PDF: find in the active PDF…', () => pdfFindAsk(S.nodes[activeId!] as PdfNode), '', () => S.nodes[activeId!]?.kind === 'pdf');
  cmd('PDF: quote the selection', () => pdfQuote(S.nodes[activeId!] as PdfNode), '', () => S.nodes[activeId!]?.kind === 'pdf');
  cmd('New shell', onCanvas(() => $('#add-shell')!.click()));
  cmd('New page…', () => askName('New page name', '', name => openPage(name)));
  cmd('New folder…', () => askName('New folder name', '', name => { if (VIEW !== 'canvas') setView('canvas'); const n = newAt('frame', { mode: 'free', shape: 'folder' }) as FrameNode; n.name = clean(name); placeFrame(n); renderTree(); dirty(); }));
  cmd('Open today’s journal', () => openToday());
  cmd('Move the active item to a folder…', () => { const n = S.nodes[activeId!]; pickFolder(`Move ${n.name} to…`, f => adopt(n, f, null)); }, '', () => !!S.nodes[activeId!]);
  cmd('Rename the active item…', () => { const n = S.nodes[activeId!]; askName('Rename ' + n.name, n.name, v => { n.name = clean(v); n.kind === 'frame' ? placeFrame(n) : updateAllTitles(); renderTree(); dirty(); }); }, '', () => !!S.nodes[activeId!]);
  cmd('Branch the active shell or agent', () => spawnChild(S.nodes[activeId!]), '', () => ['term', 'agent', 'acp'].includes(S.nodes[activeId!]?.kind as string));
  cmd('Compact everything', onCanvas(() => compact('all')), '@compact', () => !PICKED.size);
  cmd('Compact the selection', onCanvas(() => compact('selection')), '@compact', () => PICKED.size > 0);
  cmd('Select all items in the view', onCanvas(() => { for (const n of Object.values(S.nodes)) if (!stashed(n) && !n.in) pickToggle(n.id, true); }));
  cmd('Clear the selection', () => pickClear(), '@esc', () => PICKED.size > 0);
  cmd('Undo layout change', () => layoutUndo(), '@undo.layout', () => !!LAYOUT_UNDO);
  for (const m of ['free', 'pack', 'tile', 'stack'] as FrameMode[]) cmd(`Folder: ${m}`, () => setMode(activeFolder()!, m), '', () => !!activeFolder());
  cmd('Folder: pull the walls in to fit', () => setMode(activeFolder()!, 'free'), '', () => activeFolder()?.mode === 'free' || !activeFolder()?.mode && !!activeFolder());
  cmd('Folder: change shape', () => { const f = activeFolder()!; f.shape = FSHAPES[(FSHAPES.indexOf(f.shape || 'folder') + 1) % FSHAPES.length]; placeFrame(f); dirty(); }, '', () => !!activeFolder());
  cmd('Fit everything', onCanvas(() => fitAll()), '@fit');
  cmd('Save this view as…', () => setTimeout(() => openPalette('>save '), 0));
  cmd('Back to the previous view', onCanvas(() => cameraHistory(camBack, camFwd)), '@camera.back');
  cmd('Export as JSON Canvas', async () => { syncBuffers(); ($('#ex-text') as HTMLTextAreaElement).value = await toJsonCanvas(); $('#export-box')!.hidden = false; });
  cmd('Theme: Modus Operandi (light)', () => setTheme('light'));
  cmd('Theme: Modus Vivendi (dark)', () => setTheme('dark'));
  cmd('Theme: follow the system', () => setTheme('auto'));
  cmd('Help: keys and gestures', () => { $('#help')!.hidden = false; }, '@help');
}
