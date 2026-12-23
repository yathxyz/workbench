import { ask, cancelAsk } from '../board/connection';
import { dirty, recentCommandNames, rememberCommand } from '../board/persistence';
import { animateTo, cam, camTarget, leaveFocus, pushHistory } from '../canvas/camera';
import { folderPath, fullPath, kidsOf, stashed } from '../canvas/layout';
import { jumpBuffer, jumpNode, PLACE } from '../canvas/nodes';
import { findFolder, jumpFolder } from '../canvas/selection';
import { $, $$, clamp, el, GRID } from '../core/dom';
import { readNumber } from '../core/number';
import { frameList, live, nodeList, pathOf, S } from '../core/state';
import { bufferAddress, colIndex, fmtAddr, resolveBufferAddress } from '../pages/address';
import { openPage } from '../pages/links';
import { pageAnchors, pageState } from '../pages/text-doc';
import { toast } from './chrome';
import { type ClipboardTarget, clipboardTargetAt, withClipboardTarget } from './clipboard-actions';
import { rows, shortcuts } from './host-keys';
import { viewCommands } from './view-commands';
import { agentItems } from '../views/agents';
import { askEditorPage, edOpen } from '../views/editor';
import { setView, VIEW } from '../views/switch';

// ------------------------------------------------------------------ palette
// ------------------------------------------------------------------ command palette: fuzzy search over everything you can open or do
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
// Several words narrow a search: each must match the label, or for less the item's facts.
function fuzzyItem(q: string, it: PaletteItem): ReturnType<typeof fuzzy> {
  const whole = fuzzy(q, it.l);
  if (whole) return whole;
  const words = q.split(/\s+/), out = { score: 0, idx: [] as number[] };
  if (words.length === 1 && !it.facts) return null;
  for (const word of words) {
    const m = fuzzy(word, it.l), fact = m || !it.facts ? null : fuzzy(word, it.facts);
    if (!m && !fact) return null;
    out.score += m ? m.score : fact!.score / 2; out.idx.push(...m?.idx ?? []);
  }
  return out;
}
export function cmd(name: `wb-${string}`, title: string, run: () => unknown, when?: () => unknown): void {
  viewCommands.register(name, title, run, undefined, when);
}
export function onCanvas(fn: () => unknown): () => unknown {
  return () => { if (VIEW !== 'canvas') setView('canvas'); return fn(); };
}
/* What the palette shows while a picker is open: its prompt and items, where it opened as a menu, and what had the keys. */
interface PalettePick { prompt: string; items: PaletteItem[]; at: BoardPoint | null; ret: HTMLElement | null; clipboard: ClipboardTarget | null }
export let PICK: PalettePick | null = null;  // a sub-list the palette shows instead of everything (pick a folder, a page name…)
let paletteClipboard: ClipboardTarget | null = null;
export function clearPalettePick(): void { PICK = null; }
// at {x, y}: the palette opens there as a menu (the right-click menu), clamped to the window, with no scrim. The menu
// remembers what had the keys (a terminal, an Edwin frame) and closing it gives them back, unless the pick moved them
export function openPicker(prompt: string, items: PaletteItem[], at: BoardPoint | null = null, clipboard: ClipboardTarget | null = null) {
  const a = document.activeElement as HTMLElement | null, ret = at && a && a !== document.body && !a.closest('#palette') ? a : null;
  paletteClipboard = null;
  PICK = { prompt, items, at, ret, clipboard }; openPalette(''); ($('#pal-in') as HTMLInputElement).placeholder = prompt;
}
export function palSearch(q: string, includeCommands = true): PaletteItem[] {
  const out: PaletteItem[] = [], raw = q.trim(), ql = raw.toLowerCase();
  if (includeCommands && PICK) return rank(PICK.items, ql);
  if (includeCommands && /^>save(?:\s|$)/.test(q)) {
    const name = q.slice(5).trim();
    return [{ k: 'view', name: 'wb-view-save', argument: name, l: name ? `Save this view as “${name}”` : 'Type a name for this view' }];
  }
  if (includeCommands && q.startsWith('>')) return rank(viewCommands.items(true), ql.slice(1).trim(), true);
  const commands = includeCommands ? viewCommands.items() : [];
  // exact addresses first: page › heading ¶n, Folder/B3, @x,y
  if (q.includes('›') || /¶\s*\d/.test(q)) { const r = resolveBufferAddress(q); if (r) out.push({ k: 'position', l: fmtAddr(bufferAddress(r.node, pageState(r.node)!, r.pos)), s: 'buffer address', run: () => jumpBuffer(r.node, r.pos), score: 1e6 }); }
  let m = raw.match(/^(.+)\/([A-Za-z]{1,2})(\d{1,3})$/);
  if (m) { const f = findFolder(m[1]); if (f) { const cx = f.x + colIndex(m[2]) * GRID, cy = f.y + (+m[3] - 1) * GRID; out.push({ k: 'cell', l: `${f.name}/${m[2].toUpperCase()}${m[3]}`, s: 'folder cell', score: 1e6, run: onCanvas(() => { pushHistory(); animateTo(camTarget(cx, cy, GRID, GRID, 1.6)); }) }); } }
  m = raw.match(/^@\s*(-?\d+)\s*,\s*(-?\d+)$/);
  if (m) out.push({ k: 'point', l: `@${m[1]},${m[2]}`, s: 'world coordinates', score: 1e6, run: onCanvas(() => { leaveFocus(); pushHistory(); animateTo(camTarget(+m[1] - 200, +m[2] - 150, 400, 300, cam().z)); }) });
  const cands: PaletteItem[] = [];
  for (const n of nodeList()) cands.push({ k: n.kind === 'term' ? 'shell' : n.kind === 'buffer' ? 'page' : n.kind, l: pathOf(n.id), s: (folderPath(n) ? folderPath(n) + '/' : '') + (stashed(n) ? ' (in a deck)' : ''), run: () => (n.kind === 'buffer' && VIEW === 'editor' ? edOpen(n) : jumpNode(n)) });
  for (const f of frameList()) cands.push({ k: 'folder', l: fullPath(f) + '/', s: `${f.mode || 'free'} · ${kidsOf(f.id).length} item(s)`, run: () => jumpFolder(f) });
  for (const n of nodeList()) {
    const pst = n.kind === 'buffer' && pageState(n); if (!pst) continue;
    for (const a of pageAnchors(n)) if (a.label) cands.push({ k: 'anchor', l: `${n.name}#${a.label}`, s: fmtAddr(bufferAddress(n, pst, a.pos)), run: () => jumpBuffer(n, a.pos) });
  }
  for (const [name, v] of Object.entries(S.views)) cands.push({ k: 'view', l: name, s: `saved view · ${Math.round(v.z * 100)}%`, run: onCanvas(() => { leaveFocus(); pushHistory(); animateTo(v); }) });
  cands.push(...agentItems());
  if (!ql) {
    const recent: PaletteItem[] = [];
    if (commands.length) for (const name of recentCommandNames()) {
      const item = commands.find(c => c.name === name);
      if (item) recent.push({ ...item, s: 'recent' });
    }
    return [...recent, ...cands.slice(0, 30)];
  }
  const ranked = rank([...cands, ...commands], ql);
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
function rank(list: PaletteItem[], ql: string, searchNames = false): PaletteItem[] {
  if (!ql) return list.slice(0, 60);
  const scored: (PaletteItem & { score: number })[] = [], number = readNumber(ql);
  // "12" and "twelve alpha" are an address: that agent or none. "ten" may also be a word of a title.
  const address = number && (/^\d/.test(ql) || /[a-z]/.test(number));
  for (const it of list) {
    if (number && it.number === number) { scored.push({ ...it, score: 1e6 }); continue; }
    if (address && it.number !== undefined) continue;
    const title = fuzzyItem(ql, it);
    const name = searchNames && it.name && it.name !== it.l ? fuzzy(ql, it.name) : null;
    const nameScore = name ? name.score + (ql === it.name ? 30 : -1) : -Infinity;
    if (nameScore > (title?.score ?? -Infinity)) scored.push({ ...it, s: it.s ?? it.name, score: nameScore });
    else if (title) scored.push({ ...it, idx: title.idx, score: title.score + (it.name ? 0 : 0.5) + (it.score ?? 0) });
  }
  return scored.sort((a, b) => b.score - a.score).slice(0, 60);
}
export function openPalette(prefill: string) {
  const P = $('#palette')!, box = $('.pal', P)!, at = PICK?.at;
  if (!PICK && !P.contains(document.activeElement)) paletteClipboard = clipboardTargetAt(document.activeElement);
  P.hidden = false; const i = $('#pal-in') as HTMLInputElement; i.value = prefill; i.placeholder = PICK ? PICK.prompt : 'Search pages, shells, folders… or > for commands';
  i.focus(); i.setSelectionRange(prefill.length, prefill.length); renderPalette();
  P.classList.toggle('at', !!at); box.style.left = box.style.top = '';
  if (at) { const r = box.getBoundingClientRect(); box.style.left = clamp(at.x + 2, 16, innerWidth - r.width - 16) + 'px'; box.style.top = clamp(at.y + 2, 16, innerHeight - r.height - 16) + 'px'; }
}

export function refreshPaletteKeys(labels?: Map<string, string>): void {
  if ($('#palette')!.hidden) return;
  const items = $$<HTMLElement>('#pal-list .pi[data-command]');
  const keyOf = labels ?? shortcuts(items.map(item => item.dataset.command!));
  for (const item of items) $('.pk', item)!.textContent = keyOf.get(item.dataset.command!) || '';
  const hint = $('#pal-keys')!, bindings = rows('palette');
  hint.replaceChildren();
  for (const [names, text] of [
    [['wb-palette-next', 'wb-palette-previous'], 'choose'],
    [['wb-palette-accept'], 'run'],
    [['wb-palette-close'], 'close'],
  ] as const) {
    const keys = bindings.filter(r => names.some(name => name === r.cmd)).map(r => r.keys).join(' / ');
    if (keys) hint.append(el('kbd', null, keys), ` ${text} · `);
  }
}
export function closeOverlays() {
  const ret = PICK?.ret;
  document.querySelector<HTMLDialogElement>('#grant[open], #navigation-dialog[open]')?.close();   // dismissal settles the open decision as denial
  cancelAsk();
  // Hiding a focused control can defer its blur until the next rendering step,
  // which would cancel a prefix already started on the newly exposed surface.
  const active = document.activeElement;
  if (active instanceof HTMLElement && active.closest('.overlay')) active.blur();
  $$('.overlay').forEach(o => o.hidden = true); PICK = null; paletteClipboard = null;
  if (ret) setTimeout(() => {   // after the press that closed it (its mousedown moves focus) and after the pick's own run
    const a = document.activeElement;
    if (!ret.isConnected || $$('.overlay').some(o => !o.hidden) || (a && a !== document.body && a !== $('#pal-in'))) return;   // a picker or prompt the pick opened keeps them
    const L = ret.closest('.xterm') && Object.values(live).find(L => L?.term?.element?.contains(ret));
    L ? L.term!.focus() : ret.focus({ preventScroll: true });
  });
  const p = PLACE.at; if (p) setTimeout(() => { if (PLACE.at === p) PLACE.at = null; });   // a pick made from the closing palette runs first
}
export function hl(text: string, idx?: number[]): DocumentFragment {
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
    $('.k', d)!.textContent = it.k || ''; $('.l', d)!.append(...(it.number ? [el('span', 'num', it.number)] : []), hl(it.l, it.idx)); $('.s', d)!.textContent = it.s || '';
    if (it.name) d.dataset.command = it.name;
    d.onclick = () => runItem(it);
    list.append(d);
  });
  const number = PICK?.items.some(it => it.number !== undefined) && readNumber(($('#pal-in') as HTMLInputElement).value);
  if (!palItems.length && number) list.append(el('div', 'pal-hint', `No such session: ${number}.`));
  else if (!palItems.length) list.append(Object.assign(el('div', 'pal-hint'), { innerHTML: 'No match. Type <code>&gt;</code> for commands, or a path, <code>Folder/B3</code>, <code>page › heading ¶2</code>, <code>page#anchor</code>, <code>@x,y</code>.' }));
  refreshPaletteKeys();
}
async function runItem(it: PaletteItem) {
  const picking = PICK !== null, clipboard = PICK ? PICK.clipboard : paletteClipboard;
  const { name, argument } = it;
  if (!it.keepOpen) closeOverlays();
  if (it.place) PLACE.at = it.place;
  try {
    if (name) {
      await withClipboardTarget(clipboard, () => viewCommands.run(name, argument));
      if (!picking) rememberCommand(name);
    } else await it.run?.();
  } catch (e) { toast(e instanceof Error ? e.message : String(e), 6000); }
  finally {
    if (it.place && PLACE.at === it.place && !$$('.overlay').some(o => !o.hidden)) PLACE.at = null;
  }
}
export let palItems: PaletteItem[] = [], palSel = 0;
export function setPaletteSelection(value: typeof palSel): void {
  palSel = clamp(value, 0, Math.max(0, palItems.length - 1));
  const items = $$('#pal-list .pi');
  items.forEach((item, i) => item.classList.toggle('sel', i === palSel));
  items[palSel]?.scrollIntoView({ block: 'nearest' });
}
export function askName(label: string, value: string, cb: (v: string) => unknown) { ask(label, value, cb); }

export function registerPalette(): void {
  $('#palette')!.addEventListener('pointerdown', (e: PointerEvent) => { if (e.target === e.currentTarget && (e.currentTarget as HTMLElement).classList.contains('at')) closeOverlays(); });   // a menu closes on a press outside it
  $('#pal-in')!.addEventListener('input', renderPalette);

  const next = 'wb-palette-next', previous = 'wb-palette-previous', accept = 'wb-palette-accept', close = 'wb-palette-close';
  // The palette’s navigation commands belong to its keymap, not its result list.
  const navigation = () => false, visible = () => !$('#palette')!.hidden;
  cmd(next, 'Palette: next result', () => { if (visible()) setPaletteSelection(palSel + 1); }, navigation);
  cmd(previous, 'Palette: previous result', () => { if (visible()) setPaletteSelection(palSel - 1); }, navigation);
  cmd(accept, 'Palette: choose the selected result', () => {
    if (!visible()) return;
    const item = palItems[palSel];
    if (item) return runItem(item);
    closeOverlays();
  }, navigation);
  cmd(close, 'Palette: close', () => { if (visible()) closeOverlays(); }, navigation);
  for (const key of ['<down>', 'C-j']) viewCommands.bind('palette', key, next);
  for (const key of ['<up>', 'C-p', 'C-k']) viewCommands.bind('palette', key, previous);
  viewCommands.bind('palette', 'RET', accept);
  viewCommands.bind('palette', 'ESC', close);

  cmd('wb-new-page', 'New page…', () => VIEW === 'editor' ? askEditorPage() : askName('New page name', '', name => openPage(name)));
  viewCommands.register('wb-view-save', 'Save this view as…', (input?: string) => {
    const name = input?.trim();
    if (!name) { openPalette('>save '); return; }
    Object.defineProperty(S.views, name, { value: { ...cam() }, configurable: true, enumerable: true, writable: true });
    dirty(); toast(`View “${name}” saved. Find it in the palette.`);
  }, { optional: 'string' });
}
