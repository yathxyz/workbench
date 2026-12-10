import { copyText } from '../board/connection';
import { DESK, dirty } from '../board/persistence';
import { inkBox } from '../board/tools';
import { SNAP } from '../canvas/arrangement';
import { animateTo, cam, fitAll, GLIDE, s2w, w2s } from '../canvas/camera';
import { activate, nodeResized, updateAllTitles } from '../canvas/cards';
import { renderEdges, renderLinks } from '../canvas/edges';
import { clearPinch, newPage, PEN, pointers } from '../canvas/input';
import { LABEL_H, moveTree, relayout, renumber, restack, setMode, stashed } from '../canvas/layout';
import { PLACE, removeNode } from '../canvas/nodes';
import { adopt, layoutSnap, layoutUndo, PICKED, SEL } from '../canvas/selection';
import { editShapeText, removeShape, renderShapes, selectShape } from '../canvas/shapes';
import { tagPrompt } from '../canvas/tags';
import { HOSTS } from '../cards/artifact';
import { newSketch } from '../cards/create';
import { $, $$, clamp, el, uid } from '../core/dom';
import { activeId, FR, live, pathOf, S, VH, viewport, VW } from '../core/state';
import { frLeave } from '../pages/edwin';
import { deskAt, deskList, deskName, deskPinned, deskTargets } from '../places/desks';
import { setModeCascade } from '../places/filesystem';
import { FOCUS } from '../places/focus';
import { perspCur } from '../places/perspectives';
import { WS } from '../places/workspace';
import { toast } from './chrome';
import { keyInterior } from './keyboard';
import { frLeaderBind, KC } from './keymap';
import { closeOverlays, CMDS, openPicker, palItems, palSel, renderPalette, setPaletteSelection } from './palette';
import { G } from '../views/graph';
import { setView, VIEW } from '../views/switch';

// ---- leader key (Ctrl-Space) with a which-key popup. Its keymap is MAPS.leader in web/keys.ts (DESIGN §6.4).
export const LEADER: { on: boolean; pass: boolean; target: HTMLElement | null; prefix: string | null } = { on: false, pass: false, target: null, prefix: null };
export const LEADERS: Record<LeaderName, { label: string; key: string }> = { 'C-SPC': { label: 'Ctrl-Space', key: 'C-SPC' }, 'C-M-SPC': { label: 'Ctrl-Alt-Space', key: 'C-M-SPC' }, 'F1': { label: 'F1', key: '<f1>' } };
export function leaderName(): LeaderName { return S?.leader && LEADERS[S.leader] ? S.leader : 'C-SPC'; }
export const leaderKeyName = () => LEADERS[leaderName()].key;
export function isLeader(e: KeyboardEvent): boolean { return WBKeys.keyName(e) === leaderKeyName(); }
export function setLeader(k: LeaderName) { if (!LEADERS[k]) return; S.leader = k; dirty(); keysToFrames(); if (FR.Ed) { FR.Ed.setLeaderKey(leaderKeyName()); frLeaderBind(); } toast('Leader key: ' + LEADERS[k].label + ' (press it twice to send it to the terminal or editor).'); }
// Open artifacts watch for the leader themselves (bridge.js); tell them when it changes.
function keysToFrames() { for (const { L } of HOSTS.values()) L.port?.postMessage({ t: 'keys', keys: { leader: leaderKeyName() } }); }
export function folderMode(m: FrameMode, cascade?: boolean) { const n = activeId && S.nodes[activeId]; const f = n && (n.kind === 'frame' ? n : n.in && S.nodes[n.in] as FrameNode); if (f) cascade ? setModeCascade(f, m) : setMode(f, m); else toast('Pick a folder or something inside one.'); }
export function toggleFullscreen() { const no = () => toast('Fullscreen is not available here.'); try { (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen())?.catch(no); } catch { no(); } }   // it rejects without a user gesture, or in a frame that does not allow it
export function leaderOpen(prefix?: string) {
  const wk = $('#which-key') as HTMLElement | null; if (!wk) return;
  if (!LEADER.on) LEADER.target = document.activeElement as HTMLElement | null;
  LEADER.on = true; LEADER.prefix = prefix || null; wk.hidden = false; wk.replaceChildren();
  const t = el('div', 'wk-title');
  const desks = '  ·  0 Board' + deskList().map(d => '  ·  ' + deskName(d)).join(''), n = deskTargets().length + ' item(s)';
  t.textContent = prefix === 'leader-v' ? 'Perspective (now: ' + perspCur() + ')'
    : prefix === 'leader-m' ? 'Send ' + n + ' to desk' + desks : prefix === 'leader-M' ? 'Send ' + n + ' to desk and go there' + desks : prefix === 'leader-da' ? 'Also on desk (' + n + ')' + desks
    : prefix === 'leader-d' ? 'Desk ' + deskName(deskAt(DESK.cur)) + (DESK.cur && !deskPinned(deskAt(DESK.cur)) ? ' (this device)' : '')
    : LEADERS[leaderName()].label + '  ·  desk ' + deskName(deskAt(DESK.cur)) + (WS.cur && S.nodes[WS.cur] ? '  ·  workspace ' + pathOf(WS.cur) : '') + (FOCUS.tabs.length ? '  ·  ' + FOCUS.tabs.length + ' tab(s)' : '') + (keyInterior(LEADER.target) ? '  ·  Esc leaves the card' : '');
  wk.append(t);
  const rows = WBKeys.rows(prefix || 'leader');
  if (!prefix) rows.push({ keys: 'leader', label: 'send the key through' } as WBKeyHelpRow);
  for (const r of rows) { const s = el('span'); const b = el('b'); b.textContent = r.keys; s.append(b, r.label); wk.append(s); }
}
function leaderClose() { LEADER.on = false; LEADER.prefix = null; const wk = $('#which-key') as HTMLElement | null; if (wk) wk.hidden = true; }
export function leaderKey(k: string, e: KeyboardEvent) {
  const prefix = LEADER.prefix; leaderClose();
  if (k === leaderKeyName()) { // leader twice: pass the key through to the terminal or editor that had it (Emacs set-mark, tmux prefix)
    const t = LEADER.target; if (t && t.isConnected) {
      // keyCode is not settable from the constructor and xterm reads it (Ctrl-Space is keyCode 32 → NUL)
      const ev = new KeyboardEvent('keydown', { key: e.key, code: e.code, ctrlKey: e.ctrlKey, altKey: e.altKey, shiftKey: e.shiftKey, metaKey: e.metaKey, bubbles: true, cancelable: true });
      for (const p of ['keyCode', 'which']) Object.defineProperty(ev, p, { get: () => e.keyCode });
      LEADER.pass = true; try { t.dispatchEvent(ev); } finally { LEADER.pass = false; }
    }
    return;
  }
  const b = WBKeys.leaderResolve(k, prefix);
  if (!b) { toast('Leader: no binding for ' + WBKeys.label(k) + '. ' + LEADERS[leaderName()].label + ' ? lists them.'); return; }
  if (b.cmd[0] === '>') return leaderOpen(b.cmd.slice(1));
  KC[b.cmd]?.(e, k, 'leader');
}
// Leave the card that has the keyboard (K3): the keyboard goes back to the board and the card stays selected.
export function leaveCard(t: HTMLElement | null | undefined = document.activeElement as HTMLElement | null) {
  const fe = t?.closest?.('.edwin-frame'); if (fe && FR.ready) { const f = FR.Ed!.E.frames.find(x => x.root === fe); if (f) return frLeave(f); }
  const id = t?.closest?.<HTMLElement>('.node')?.dataset.id || (t?.tagName === 'IFRAME' && Object.keys(live).find(i => live[i]?.frame === t || live[i]?.el?.contains(t)));
  try { t?.blur?.(); } catch {}
  if (document.activeElement && document.activeElement !== document.body) try { (document.activeElement as HTMLElement).blur(); } catch {}
  if (id && S.nodes[id]) activate(id);
}
export const activeNode = (): BoardNode | null => activeId && S.nodes[activeId] || null;
export const activeFolderOf = (): FrameNode | null => { const n = activeNode(); return n && (n.kind === 'frame' ? n : n.in && S.nodes[n.in] as FrameNode) || null; };
export function panBy(fx: number, fy: number) { const c = cam(); animateTo({ z: c.z, x: c.x + fx * VW() / 3 / c.z, y: c.y + fy * VH() / 3 / c.z }); }

// ---- hints (f on the board, leader ; from anywhere): a label on every card on screen and on the selected card's
// buttons; typing a label picks it, as Vimium and avy do. Mode pipe picks the target of a new pipe instead.
/* A hint label on a card or a button (label and el are set once every spot is found). */
interface HintItem { x: number; y: number; node?: BoardNode; button?: HTMLButtonElement; label: string; el: HTMLElement }
export const HINTS: { on: boolean; typed: string; items: HintItem[]; mode: 'pick' | 'pipe'; from: string | null } = { on: false, typed: '', items: [], mode: 'pick', from: null };
const HINT_KEYS = 'fjdkslaghrueiwoqptyzxcvbnm';
function hintLabels(n: number): string[] { const A = [...HINT_KEYS]; if (n <= A.length) return A.slice(0, n); const out: string[] = []; for (const a of A) for (const b of A) { if (out.length === n) return out; out.push(a + b); } return out; }
export function hintsOpen(mode: 'pick' | 'pipe' = 'pick', from: string | null = null) {
  if (VIEW !== 'canvas' && VIEW !== 'graph') setView('canvas');
  const items: (Omit<HintItem, 'label' | 'el'> & Partial<HintItem>)[] = [], vr = viewport.getBoundingClientRect();
  if (VIEW === 'canvas') for (const n of Object.values(S.nodes)) {
    const L = live[n.id]; if (stashed(n) || !L?.el?.isConnected || !L.el.getClientRects().length || (mode === 'pipe' && (n.id === from || n.kind === 'frame'))) continue;
    const a = w2s(n.x, n.kind === 'frame' ? n.y - LABEL_H : n.y), b = w2s(n.x + n.w, n.y + n.h);
    if (b.x < 0 || b.y < 0 || a.x > VW() || a.y > VH()) continue;
    items.push({ x: vr.left + clamp(a.x, 0, VW() - 30), y: vr.top + clamp(a.y, 0, VH() - 20), node: n });
  }
  if (mode === 'pick') {
    const scope = VIEW === 'graph' ? $('#g-card') : activeId && live[activeId]?.hdr;
    if (scope && !scope.hidden) for (const b of $$('button', scope) as HTMLButtonElement[]) if (b.getClientRects().length && !b.disabled) { const r = b.getBoundingClientRect(); items.push({ x: r.left, y: r.top, button: b }); }
  }
  if (!items.length) { toast(mode === 'pipe' ? 'No other card on screen to pipe to.' : 'Nothing on screen to pick.'); return; }
  const labels = hintLabels(items.length), box = el('div'); box.id = 'hints';
  items.forEach((it, i) => { it.label = labels[i]; it.el = el('span', 'hint' + (it.button ? ' hint-b' : '')); it.el.textContent = it.label; Object.assign(it.el.style, { left: it.x + 'px', top: it.y + 'px' }); box.append(it.el); });
  $('#hints')?.remove(); document.body.append(box);
  Object.assign(HINTS, { on: true, typed: '', items, mode, from });
}
export function hintsClose() { HINTS.on = false; HINTS.items = []; $('#hints')?.remove(); }
export function hintsType(k: string) {
  const typed = HINTS.typed + k, left = HINTS.items.filter(it => it.label.startsWith(typed));
  if (!left.length) { toast('No hint ' + typed + '. Esc cancels.'); return; }
  HINTS.typed = typed;
  const hit = left.find(it => it.label === typed);
  if (!hit) { for (const it of HINTS.items) it.el.hidden = !it.label.startsWith(typed); return; }
  const { mode, from } = HINTS; hintsClose();
  if (hit.button) return hit.button.click();
  const n = hit.node!;
  if (mode === 'pipe') {
    if (S.edges.some(x => x.from === from && x.to === n.id)) return toast('Those nodes are already linked.');
    S.edges.push({ id: uid('e'), from, to: n.id, type: 'pipe' } as Edge); renderEdges(); dirty();
    return toast('Pipe added. Select text and press ⇢ to send it.');
  }
  activate(n.id);
}
// ---- card actions (. on the board): the selected card's buttons and commands, in the palette
const CARD_CMDS = ['Rename the active item…', 'Move the active item to a folder…', 'Branch the active shell or agent', 'Agent: start a new session in the active card (ends the current one)', 'Agent: end the active card\'s session (the card stays, ↻ revives)'];
function buttonItems(btns: HTMLButtonElement[]): PaletteItem[] {
  const items: PaletteItem[] = [], seen = new Set<string>();
  for (const b of btns) {
    if (b.hidden || b.disabled) continue;   // hidden by its state; one only out of sight (far zoom, a deck) still counts
    const l = (b.title || b.textContent || '').trim().split(/(?<=[.:;])\s/)[0].replace(/[.:;]$/, '');   // the title's first clause
    if (!l || seen.has(l)) continue; seen.add(l);
    items.push({ k: 'button', l, s: b.title ? b.textContent.trim() : '', run: () => b.click() });
  }
  return items;
}
// A card's or folder's actions: its header buttons and commands. A folder's reconnect and list buttons show only in the
// .hdown and .d-fs states (CSS). The ✕ buttons stay out (they only arm); Delete here takes two picks, as ✕ takes two
// clicks, because removing a card cannot be undone; only a session started from this page's card is ended.
function actionsFor(n: BoardNode): PaletteItem[] {
  const L = live[n.id], st = (c: string) => !!L?.el!.classList.contains(c);
  const btns = L ? ($$('button', (L.hdr || $('.flabel', L.el))!) as HTMLButtonElement[]).filter(b => !b.matches('.hdel, .fdel') && !(b.matches('.fre') && !st('hdown')) && !(b.matches('.fls') && !st('d-fs'))) : [];
  const items = buttonItems(btns);
  if (n.kind !== 'frame') items.push({ k: 'card', l: 'Pipe to… (pick the target with hints)', run: () => hintsOpen('pipe', n.id) });
  items.push({ k: 'card', l: 'Tag…', run: () => tagPrompt(n) }, { k: 'card', l: 'Arrange: move and resize with the keys', run: () => arrangeOpen() });
  for (const c of CMDS) if (CARD_CMDS.includes(c.l) && (!c.when || c.when())) items.push({ k: 'card', l: c.l, run: c.run });
  const del: PaletteItem & { armed?: boolean } = { k: 'card', l: n.kind === 'frame' ? 'Delete the folder (its items move up one level)' : 'Delete', keepOpen: true, run: () => {
    if (del.armed) { closeOverlays(); removeNode(n.id); return; }
    del.armed = true; del.l += ': pick again to confirm';
    const i = $('#pal-in') as HTMLInputElement; renderPalette(); i.focus();
    setPaletteSelection(Math.max(0, palItems.findIndex(x => x.l === del.l))); $$('#pal-list .pi').forEach((x, j) => x.classList.toggle('sel', j === palSel));
  } };
  items.push(del);
  return items;
}
export function cardActions() {
  const scope = VIEW === 'graph' ? $('#g-card') : null, n = activeNode();
  if (scope && (scope.hidden || !G.sel)) return toast('Select a node first: h j k l, or a click.');   // the hidden card keeps the last node's buttons
  if (!scope && !n) return toast('Select a card first: h j k l, or f for hints.');
  openPicker(scope ? 'Actions of ' + (G.N.get(G.sel!)?.label || 'the node') : 'Actions of ' + n!.name, scope ? buttonItems($$('button', scope) as HTMLButtonElement[]) : actionsFor(n!));
}
// ---- right-click (F-A34): the palette at the pointer with what the item under it can do. Shift+right-click, text fields and
// links keep the browser's menu (frames never send the event here); a terminal whose program tracks the mouse gets the
// button itself (tmux's own menu). The menu key and Shift-F10 open it for what has the keys (a terminal, an Edwin frame),
// else for the selected card on the canvas; a touch long-press is the same event, and it stops the pan the finger started.
// Where there is nothing to offer (the side pane, the other views) the browser's menu stays.
const MENUKEY = { t: -1e9 };
function clipRead(then: (text: string) => void) {
  const no = () => toast('The browser did not let the page read the clipboard: paste with Ctrl-Shift-V or Ctrl-V.');
  try { navigator.clipboard.readText().then(t => t && then(t), no); } catch { no(); }
}
// pt: the pointer (a mouse right-click). Ink takes no pointer events, so the selected strokes are hit by their box.
/* What a right-click is on: the selection, a shape, an edge, a node, or the canvas (inside: the viewport, not the tree). */
interface CtxMenuTarget { sel?: boolean; shape?: Shape; edge?: Edge; node?: BoardNode; canvas?: boolean; inside?: boolean }
function menuTarget(t: Element, pt: BoardPoint | null): CtxMenuTarget | null {
  const sh = t.closest<HTMLElement>('.shape[data-id]');   // shapes carry data-id too
  if (sh && SEL.shapes.has(sh.dataset.id!)) return { sel: true };
  if (sh) { const s = S.shapes.find(x => x.id === sh.dataset.id); return s ? { shape: s } : null; }
  const ed = t.closest<HTMLElement>('[data-edge]'); if (ed) { const e = S.edges.find(x => x.id === ed.dataset.edge); return e ? { edge: e } : null; }
  const b = pt && SEL.strokes.size && t.closest('#viewport') && inkBox([...SEL.strokes]);   // the selection wins over a card under it
  if (b) {
    const r = viewport.getBoundingClientRect(), w = s2w(pt.x - r.left, pt.y - r.top), pad = 6 / cam().z;
    if (w.x >= b.x0 - pad && w.x <= b.x1 + pad && w.y >= b.y0 - pad && w.y <= b.y1 + pad) return { sel: true };
  }
  let c = t.closest<HTMLElement>('.node[data-id], .frame[data-id], .tp-row[data-id], .deck-row[data-id]');
  if (c?.matches('.frame') && !t.closest('.flabel, .deck')) c = null;   // a folder's inside is canvas: New … here goes into it
  if (c?.dataset.id === '') return { canvas: true };   // the folder tree's "loose on the canvas"
  const n = c && S.nodes[c.dataset.id!];
  if (n) return PICKED.has(n.id) ? { sel: true } : { node: n };
  return t.closest('#viewport') ? { canvas: true, inside: true } : null;
}
// ---- arrange (m on the board): h j k l move the selected card by a grid step (in a pack or tile folder, by one place),
// H J K L resize it; Enter keeps it, Esc puts it back. One undo step.
export const ARR: { on: boolean; id: string | null } = { on: false, id: null };
export function arrangeOpen() {
  const n = activeNode(); if (!n) return toast('Select a card first: h j k l, or f for hints.');
  layoutSnap('arrange ' + n.name); ARR.on = true; ARR.id = n.id; live[n.id]?.el!.classList.add('arranging');
  toast('Arrange ' + n.name + ': h j k l move · H J K L resize · Enter keeps it · Esc puts it back', 5000);
}
export function arrangeMove(dx: number, dy: number) {
  const n = S.nodes[ARR.id!]; if (!n) return arrangeDone(true);
  const f = n.in && S.nodes[n.in] as FrameNode;
  if (f && ['pack', 'tile', 'stack'].includes(f.mode)) { renumber(f); n.order! += (dx || dy) * 1.5; renumber(f); relayout(f); }
  else moveTree(n, dx * SNAP, dy * SNAP);
  renderLinks();
}
export function arrangeSize(dw: number, dh: number) {
  const n = S.nodes[ARR.id!]; if (!n) return arrangeDone(true);
  if (n.kind === 'frame') return toast('Folders take their size from their cards and their mode; drag the corner, or ⊞ for a tiled folder.');
  n.w = Math.max(200, n.w + dw * SNAP); n.h = Math.max(110, n.h + dh * SNAP); nodeResized(n); renderLinks();
}
export function arrangeDone(cancel: boolean) {
  const n = S.nodes[ARR.id!]; ARR.on = false; ARR.id = null; if (!n) return;
  live[n.id]?.el!.classList.remove('arranging');
  if (cancel) { layoutUndo(); return; }
  const f = n.in && S.nodes[n.in] as FrameNode || null;
  if (!f || (f.mode || 'free') === 'free') adopt(n, f, { x: n.x + n.w / 2, y: n.y + 8 }, true); else { restack(); renderLinks(); dirty(); }
}

export function registerActions(): void {
  window.addEventListener('keydown', e => { if (!e.defaultPrevented && (e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey))) MENUKEY.t = e.timeStamp; });
  window.addEventListener('contextmenu', ev => {
    const kb = ev.timeStamp - MENUKEY.t < 1000, t = kb ? document.activeElement : ev.target; MENUKEY.t = -1e9;   // one key, one menu
    if ((ev.shiftKey && !kb) || !(t instanceof Element)) return;
    if (!kb && performance.now() - PEN.at < 600) return;   // a pen's barrel pans (F-A31): the viewport's guard takes the native menu
    const xt = t.closest('.xterm'), TL = xt && Object.values(live).find(L => L?.term?.element === xt);
    if (!xt && t.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"]), a[href]') && !t.closest('.edwin-frame')) return;
    if (TL && !kb && TL.term!.modes.mouseTrackingMode !== 'none') return ev.preventDefault();   // the program gets the button (xterm's mousedown sent it)
    const pan = [...pointers.values()].find(p => p.x0 !== undefined);
    if (pan && Math.hypot(pan.x - pan.x0!, pan.y - pan.y0!) > 10) { ev.preventDefault(); ev.stopPropagation(); return; }   // a long-press whose finger moved is panning
    // the keys: what has them (a terminal, an Edwin frame, the dock's or the Editor view's too), else the selected card on the canvas
    const fe = t.closest('.edwin-frame'), act = kb && !xt && !fe && VIEW === 'canvas' && activeNode(), from = act ? live[act.id]?.el || t : t;
    let at = { x: ev.clientX, y: ev.clientY };
    if (kb) { const r = (xt || fe || from).getBoundingClientRect(); at = { x: r.left + 12, y: r.top + 12 }; }
    const tg: CtxMenuTarget | null = act ? { node: act } : menuTarget(from, kb ? null : at), n = tg?.node, items: PaletteItem[] = [];
    const term = n ? live[n.id]?.term : TL?.term;
    if (term) items.push({ k: 'terminal', l: 'Copy', s: term.hasSelection() ? '' : 'nothing selected', run: () => { const s = term.getSelection(); s ? copyText(s) : toast('Select some text in the terminal first.'); term.focus(); } },
      { k: 'terminal', l: 'Paste', run: () => clipRead(s => { term.paste(s); term.focus(); }) });
    const ef = FR.ready && (n && FR.byFrame.has(live[n.id]?.frame as EdwinFrame) ? live[n.id].frame as EdwinFrame : fe && FR.Ed!.E.frames.find(f => f.root === fe));
    if (ef) {
      const Ed = FR.Ed!, here = fe && !kb ? at : null;
      items.push({ k: 'edwin', l: 'Copy the region', run: () => { ef.focus(); Ed.selectFrame(ef); Ed.feedKey('<cmd:kill-ring-save>'); } },
        { k: 'edwin', l: here ? 'Paste here' : 'Paste', run: () => clipRead(s => {
          ef.focus(); Ed.selectFrame(ef);
          const w = here && Ed.windowAt(here.x, here.y), p = w ? Ed.posFromPoint(here.x, here.y, w) : null;   // point to the click, as a click puts it
          if (p !== null) { if (w !== Ed.E.sel) Ed.selectWindow(w!); w!.buffer.pt = p; w!.buffer.markActive = false; }
          Ed.E.pasteText = s; Ed.feedKey('<cmd:clipboard-yank>');
        }) });
    }
    let title = term ? 'Terminal' : ef ? 'Edwin' : 'Actions';
    if (tg?.sel) { title = 'Selection'; for (const c of CMDS) if ((c.l.startsWith('Selection') || c.l.endsWith('the selection')) && (!c.when || c.when())) items.push({ ...c, k: 'selection' }); }
    else if (n) { title = 'Actions of ' + n.name; items.push(...actionsFor(n)); }
    else if (tg?.edge) {
      const e = tg.edge, done = () => { renderEdges(); updateAllTitles(); dirty(); }; title = 'Edge (' + e.type + ')';
      for (const ty of ['spawn', 'pipe', 'ref'] as EdgeType[]) if (ty !== e.type) items.push({ k: 'edge', l: 'Make it a ' + ty + ' edge', run: () => { e.type = ty; done(); } });
      items.push({ k: 'edge', l: 'Delete the edge', run: () => { S.edges = S.edges.filter(x => x !== e); done(); } });
    } else if (tg?.shape) {
      const s = tg.shape; title = 'Shape';
      items.push({ k: 'shape', l: 'Edit the text…', run: () => editShapeText(s) }, { k: 'shape', l: 'Remove', run: () => removeShape(s.id) });
    } else if (tg?.canvas) {
      const r = viewport.getBoundingClientRect(), w = tg.inside && !kb ? s2w(at.x - r.left, at.y - r.top) : null;
      const mk = (l: string, fn: () => void): PaletteItem => ({ k: 'new', l: l.replace('…', '') + (w ? ' here' : '') + (l.endsWith('…') ? '…' : ''), run: () => {
        PLACE.at = w; fn(); if (!$$('.overlay').some(o => !o.hidden)) PLACE.at = null;   // kept only while a picker or prompt is still asking
      } });
      title = 'Canvas';
      items.push(mk('New page', () => newPage()), mk('New shell', () => $('#add-shell')!.click()), mk('New folder', () => $('#add-frame')!.click()),
        mk('New sketch', () => newSketch()), mk('New browser window…', () => $('#add-web')!.click()), { k: 'command', l: 'Fit everything', run: () => fitAll() });
    }
    if (!items.length) return;   // nothing here to offer (a side pane, another view): the browser's menu
    ev.preventDefault(); ev.stopPropagation();   // stopping it also keeps xterm from moving its textarea under the pointer
    if (pan) {   // a long-press on a finger that rested: the menu instead of the pan
      for (const id of pointers.keys()) try { viewport.releasePointerCapture(id); } catch {}
      pointers.clear(); clearPinch(); viewport.classList.remove('panning'); GLIDE.ok = false;
    }
    if (n) activate(n.id);
    if (tg?.shape) { selectShape(tg.shape.id); renderShapes(); }
    openPicker(title, items, at);
  }, true);
}
