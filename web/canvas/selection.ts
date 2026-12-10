import { DESK, dirty } from '../board/persistence';
import { inkBox } from '../board/tools';
import { animateTo, camTarget, leaveFocus, pushHistory, s2w } from './camera';
import { activate, badgeOf, dragWith, renderTree, updateAllTitles } from './cards';
import { renderLinks } from './edges';
import { renderInk, scheduleLineInk, strokeWorldPts } from './ink';
import { ancestors, byOrder, containerAt, depthOf, descendants, evWorld, FICON, fullPath, GAP, kidsOf, KIND_GLYPH,
  LABEL_H, moveTree, PAD, placeAny, relayout, renumber, restack, SEP, separate, setMode, settle, stashed } from './layout';
import { addNode, removeNode, requestRemoveNodes } from './nodes';
import { arrowEnds, removeShape, renderShapes, shapeHidden } from './shapes';
import { $, el, HDR } from '../core/dom';
import { frameList, live, S, shapesSvg, viewport } from '../core/state';
import { deskColumnsAfter, deskReveal } from '../places/desks';
import { fsDrop, hostKey, hostOf } from '../places/filesystem';
import { PERSP, perspCur } from '../places/perspectives';
import { toast } from '../shell/chrome';
import { runCommand } from '../shell/view-commands';
import { tagDrop } from '../views/navigator';
import { setView, VIEW } from '../views/switch';

// ------------------------------------------------------------------ selection and compact
// Shift-drag on empty canvas draws a selection box; Shift-click a header or folder tab toggles an item.
// Compact (c, or the palette) packs the selection, or with nothing selected the whole board, into tight rows.
// Ctrl-Z undoes the last compact or tile change (layout only).
export const PICKED = new Set<string>();                                   // cards and folders
export const SEL = { strokes: new Set<string>(), shapes: new Set<string>() };     // ink and drawn shapes picked by the area tool
export function renderPicked() {
  document.querySelectorAll<SVGPathElement>('path.stroke[data-id]').forEach(p => p.classList.toggle('picked', SEL.strokes.has(p.dataset.id!)));
  shapesSvg.querySelectorAll<SVGGElement>('g.shape').forEach(g => g.classList.toggle('picked', SEL.shapes.has(g.dataset.id!)));
}
export function pickToggle(id: string, on?: boolean) {
  on = on ?? !PICKED.has(id); on ? PICKED.add(id) : PICKED.delete(id);
  live[id]?.el!.classList.toggle('picked', on); pickChip();
}
export function pickClear() { for (const id of PICKED) live[id]?.el!.classList.remove('picked'); PICKED.clear(); SEL.strokes.clear(); SEL.shapes.clear(); renderPicked(); pickChip(); }
export function pickChip() {
  const c = $('#pick-chip'); if (!c) return;
  const ids = [...PICKED].filter(id => S.nodes[id]), ns = SEL.strokes.size, nh = SEL.shapes.size;
  c.hidden = !ids.length && !ns && !nh;
  const parts = []; if (ids.length) parts.push(ids.length + (ids.length === 1 ? ' card' : ' cards')); if (ns) parts.push(ns + (ns === 1 ? ' stroke' : ' strokes')); if (nh) parts.push(nh + (nh === 1 ? ' shape' : ' shapes'));
  $('#pick-n', c)!.textContent = parts.join(' · ') + ' selected';
  const show = (act: string, on: boolean) => { const b = $(`[data-act=${act}]`, c); if (b) b.hidden = !on; };
  show('compact', ids.length > 0); show('sketch', ns > 0); show('png', ns > 0); show('svg', ns > 0);
}
// Hidden ink is not picked or erased: the Board's loose ink on a desk, a hidden card's ink.
export const inkHidden = (st: Stroke) => st.owner ? !!S.nodes[st.owner] && stashed(S.nodes[st.owner]) : !!DESK.cur;
// everything whose box lies fully inside the world rectangle a..b: cards and folders (tab included), ink strokes (board or
// folder ink; ink anchored to a page line stays), drawn shapes (an arrow needs both ends inside)
export function pickInRect(a: BoardPoint, b: BoardPoint) {
  for (const n of Object.values(S.nodes)) {
    if (stashed(n)) continue;
    const top = n.kind === 'frame' ? n.y - LABEL_H : n.y;
    if (n.x >= a.x && top >= a.y && n.x + n.w <= b.x && n.y + n.h <= b.y) pickToggle(n.id, true);
  }
  for (const st of S.strokes) {
    if (st.aid || inkHidden(st)) continue;   // ink anchored to a page line stays with it
    const pts = strokeWorldPts(st); if (!pts.length) continue;
    if (pts.every(([x, y]) => x >= a.x && y >= a.y && x <= b.x && y <= b.y)) SEL.strokes.add(st.id);
  }
  for (const sh of S.shapes) {
    if (shapeHidden(sh)) continue;
    if (sh.type === 'arrow') { const e = arrowEnds(sh); if ([[e.x1, e.y1], [e.x2, e.y2]].every(([x, y]) => x >= a.x && y >= a.y && x <= b.x && y <= b.y)) SEL.shapes.add(sh.id); }
    else if (sh.x >= a.x && sh.y >= a.y && sh.x + sh.w <= b.x && sh.y + sh.h <= b.y) SEL.shapes.add(sh.id);
  }
  renderPicked(); pickChip();
}
export let REMOVE_UNDO: { strokes: Stroke[]; shapes: Shape[] } | null = null;
export function requestRemoveSelection() { removeSelection(true); }
export function removeSelection(confirmCards = false) {
  const nodes = [...PICKED].map(id => S.nodes[id]).filter(Boolean).sort((p, q) => depthOf(q) - depthOf(p));
  const strokes = S.strokes.filter(x => SEL.strokes.has(x.id)), shapes = S.shapes.filter(x => SEL.shapes.has(x.id));
  if (!nodes.length && !strokes.length && !shapes.length) { toast('Nothing selected. Drag the ⬚ tool (S) over what to remove.'); return; }
  if (confirmCards && nodes.length) {
    requestRemoveNodes(nodes, { title: 'Delete selected cards?', confirm: 'Delete selection', valid: () =>
      VIEW === 'canvas' && PICKED.size === nodes.length &&
      nodes.every(n => PICKED.has(n.id)) &&
      SEL.strokes.size === strokes.length && strokes.every(x => SEL.strokes.has(x.id) && S.strokes.includes(x)) &&
      SEL.shapes.size === shapes.length && shapes.every(x => SEL.shapes.has(x.id) && S.shapes.includes(x)),
    },
      () => finishRemoveSelection(nodes.length, strokes, shapes));
    return;
  }
  for (const n of nodes) removeNode(n.id);   // deepest first: items before their folder
  finishRemoveSelection(nodes.length, strokes, shapes);
}
function finishRemoveSelection(cards: number, strokes: Stroke[], shapes: Shape[]) {
  REMOVE_UNDO = { strokes, shapes: shapes.map(x => ({ ...x })) };
  const owners = new Set(strokes.map(x => x.owner || null));
  const removed = new Set(strokes.map(x => x.id));
  S.strokes = S.strokes.filter(x => !removed.has(x.id)); owners.forEach(o => renderInk(o));
  for (const sh of shapes) removeShape(sh.id);
  pickClear(); dirty();
  const parts = []; if (cards) parts.push(cards + (cards === 1 ? ' card' : ' cards')); if (strokes.length) parts.push(strokes.length + ' strokes'); if (shapes.length) parts.push(shapes.length + ' shapes');
  toast(`Removed ${parts.join(', ')}.${strokes.length || shapes.length ? ' Ctrl-Z brings the ink and shapes back.' : ''}`);
}
export function removeUndo() {
  const u = REMOVE_UNDO; if (!u) return false; REMOVE_UNDO = null;
  const back = u.strokes.filter(x => !x.owner || S.nodes[x.owner]);   // ink whose card went with it stays gone
  S.strokes.push(...back); new Set(back.map(x => x.owner || null)).forEach(o => renderInk(o));
  for (const sh of u.shapes) if (!S.shapes.some(x => x.id === sh.id)) S.shapes.push(sh);
  renderShapes(); dirty(); toast(`Restored ${back.length} strokes and ${u.shapes.length} shapes.`); return true;
}
// the selected ink becomes a sketch card: it then has an address, tags and arrows, and moves as one
export function sketchFromSelection() {
  const strokes = S.strokes.filter(x => SEL.strokes.has(x.id) && !x.aid && (!x.owner || S.nodes[x.owner]?.kind === 'frame'));
  if (!strokes.length) { toast('Select some ink first: the ⬚ tool (S), or Shift-drag.'); return null; }
  const b = inkBox(strokes.map(x => x.id))!, pad = 20, owners = strokes.map(x => x.owner).filter(Boolean);
  const inId = owners.length && owners.every(o => o === owners[0]) ? owners[0] : null;
  const count = Object.values(S.nodes).filter(m => m.kind === 'sketch').length + 1;
  const n = addNode({ kind: 'sketch', name: 'sketch' + count, x: Math.round(b.x0 - pad), y: Math.round(b.y0 - pad - HDR), w: Math.max(200, Math.round(b.x1 - b.x0 + 2 * pad)), h: Math.max(140, Math.round(b.y1 - b.y0 + 2 * pad + HDR)), ...(inId ? { in: inId } : {}) });
  const olds = new Set(strokes.map(x => x.owner || null));
  for (const x of strokes) { const pts = strokeWorldPts(x); x.pts = pts.map(([px, py], i) => [px - n.x, py - n.y, x.pts[i]?.[2] ?? 0.5]); x.owner = n.id; delete x._d; }
  olds.forEach(o => renderInk(o)); renderInk(n.id);
  const L = live[n.id]; if (L) $('.sk-hint', L.body)?.remove();
  pickClear(); pickToggle(n.id, true); activate(n.id); renderTree(); dirty();
  toast(`${n.name}: a sketch card from ${strokes.length} strokes. It has an address, tags and arrows.`);
  return n;
}
export function marquee(ev: PointerEvent) {
  if (!ev.shiftKey) pickClear();   // Shift adds to the selection
  const r = viewport.getBoundingClientRect(), box = el('div', 'marquee'); viewport.append(box);
  const x0 = ev.clientX, y0 = ev.clientY; viewport.setPointerCapture(ev.pointerId);
  const rect = (e: PointerEvent) => ({ l: Math.min(x0, e.clientX), t: Math.min(y0, e.clientY), r: Math.max(x0, e.clientX), b: Math.max(y0, e.clientY) });
  const mv = (e: PointerEvent) => { const q = rect(e); Object.assign(box.style, { left: q.l - r.left + 'px', top: q.t - r.top + 'px', width: q.r - q.l + 'px', height: q.b - q.t + 'px' }); };
  const up = (e: PointerEvent) => {
    viewport.removeEventListener('pointermove', mv); viewport.removeEventListener('pointerup', up); viewport.removeEventListener('pointercancel', up); box.remove();
    const q = rect(e), a = s2w(q.l - r.left, q.t - r.top), b = s2w(q.r - r.left, q.b - r.top);
    pickInRect(a, b);
    if (PICKED.size || SEL.strokes.size || SEL.shapes.size) (document.activeElement as HTMLElement | null)?.blur?.();   // so Delete and Ctrl-Z reach the board, not a shell that still had the keyboard
  };
  viewport.addEventListener('pointermove', mv); viewport.addEventListener('pointerup', up); viewport.addEventListener('pointercancel', up);
}
type LayoutUndoSnap = { label: string; nodes: Record<string, { x: number; y: number; w: number; h: number; preTile?: BoardNodeBase['preTile'] }>; shapes: { sh: Shape; x: number; y: number }[] };
export let LAYOUT_UNDO: LayoutUndoSnap | null = null;
export function clearLayoutUndo(): void { LAYOUT_UNDO = null; }
export function layoutSnap(label: string) {
  const nodes: LayoutUndoSnap['nodes'] = {}; for (const n of Object.values(S.nodes)) nodes[n.id] = { x: n.x, y: n.y, w: n.w, h: n.h, preTile: n.preTile && { ...n.preTile } };
  LAYOUT_UNDO = { label, nodes, shapes: S.shapes.map(sh => ({ sh, x: sh.x!, y: sh.y! })) };
}
export function layoutUndo() {
  const u = LAYOUT_UNDO; if (!u) return toast('Nothing to undo.');
  LAYOUT_UNDO = null; settle();
  for (const [id, g] of Object.entries(u.nodes)) { const n = S.nodes[id]; if (!n) continue; Object.assign(n, { x: g.x, y: g.y, w: g.w, h: g.h }); if (g.preTile) n.preTile = g.preTile; else delete n.preTile; placeAny(n); }
  for (const { sh, x, y } of u.shapes) { sh.x = x; sh.y = y; }
  renderShapes(); renderLinks(); dirty(); toast('Undid ' + u.label);
}
// rows in reading order, as wide as a squarish block of the same area
function shelfPack(items: BoardNode[], x0: number, y0: number) {
  const top = (k: BoardNode) => (k.kind === 'frame' ? LABEL_H : 0);
  items.sort((a, b) => (a.y - top(a)) - (b.y - top(b)) || a.x - b.x);
  const area = items.reduce((s, k) => s + (k.w + GAP) * (k.h + top(k) + GAP), 0);
  const rowW = Math.max(Math.sqrt(area) * 1.5, ...items.map(k => k.w));
  let x = 0, y = 0, rowH = 0;
  for (const k of items) {
    if (x > 0 && x + k.w > rowW) { x = 0; y += rowH + GAP; rowH = 0; }
    moveTree(k, x0 + x - k.x, y0 + y + top(k) - k.y);
    x += k.w + GAP; rowH = Math.max(rowH, k.h + top(k));
  }
}
export function compact(which: 'selection' | 'all') {
  let ids = which === 'selection' ? [...PICKED].filter(id => S.nodes[id]) : null;
  if (which === 'selection' && !ids!.length) return toast('Select items first: Shift-drag on the canvas, or Shift-click headers.');
  layoutSnap(which === 'selection' ? 'compact selection' : 'compact all'); settle(); SEP.off++; setTimeout(() => { SEP.off = Math.max(0, SEP.off - 1); }, 0);
  if (!ids) {
    // everything: pull every free folder's walls in (deepest first), then pack what lies loose on the canvas
    for (const f of frameList().filter(f => !stashed(f)).sort((a, b) => depthOf(b) - depthOf(a))) {
      if ((f.mode || 'free') === 'free' && kidsOf(f.id).length) setMode(f, 'free', true); else relayout(f);
    }
    const roots = Object.values(S.nodes).filter(n => !n.in);
    const top = (k: BoardNode) => (k.kind === 'frame' ? LABEL_H : 0);
    shelfPack(roots, Math.min(...roots.map(k => k.x)), Math.min(...roots.map(k => k.y - top(k))));
  } else {
    // only the outermost picked items move; group them by the folder they sit in, pack each group where it starts
    const set = new Set(ids), roots = ids.map(id => S.nodes[id]).filter(n => !ancestors(n).some(a => set.has(a.id)));
    const groups = new Map<string, BoardNode[]>(); for (const n of roots) { const k = n.in || ''; groups.set(k, [...(groups.get(k) || []), n]); }
    const top = (k: BoardNode) => (k.kind === 'frame' ? LABEL_H : 0);
    for (const [fid, items] of groups) {
      const f = fid && S.nodes[fid] as FrameNode;
      if (f && (f.mode === 'pack' || f.mode === 'tile' || f.mode === 'stack')) { relayout(f); continue; }  // those folders already arrange themselves
      shelfPack(items, Math.min(...items.map(k => k.x)), Math.min(...items.map(k => k.y - top(k))));
      if (f) { setMode(f, 'free', true); }
    }
  }
  restack(); renderShapes(); renderLinks(); renderTree(); dirty();
  toast(`Compacted ${ids ? ids.length + ' item(s)' : 'the board'}. Ctrl-Z undoes.`);
}
// Show something that sits inside stacked folders: spread each enclosing deck, outermost first.
export function reveal(n: BoardNode) { deskReveal(n); for (const a of ancestors(n).reverse()) if (a.mode === 'stack') setMode(a, a.prevMode || 'free', true); }
function slotOrder(t: FrameNode, n: BoardNode, w: BoardPoint) {
  renumber(t);
  const sib = kidsOf(t.id).filter(k => k !== n).sort(byOrder);
  let i = sib.findIndex(s => s.y > w.y || (w.y >= s.y && w.y <= s.y + s.h && s.x + s.w / 2 > w.x));
  if (i < 0) i = sib.length;
  return (sib[i]?.order ?? sib.length) - 0.5;
}
// Put n into folder t (null: the bare canvas). w is the drop point; without one, n goes to the end of the folder.
export function adopt(n: BoardNode, t: FrameNode | null, w?: BoardPoint | null, quiet?: boolean) {
  const from = n.in && S.nodes[n.in] ? S.nodes[n.in] as FrameNode : null;
  if (t && (t === n || (n.kind === 'frame' && descendants(n.id).includes(t)))) return;
  if (!PERSP.building && t?.derived === 'process' && !(t.owner && S.edges.some(e => e.type === 'spawn' && e.from === t.owner && e.to === n.id))) { toast('In the process perspective a folder is a shell and what it spawned. Spawn from the shell (⑂), or switch to the manual perspective.'); return; }
  if (!PERSP.building && t?.derived === 'fs') { fsDrop(n, t); return; }
  if (!PERSP.building && (t?.derived === 'tag' || (perspCur() === 'tag' && from?.derived === 'tag'))) { tagDrop(n, t, from); return; }
  if (!PERSP.building && perspCur() === 'fs' && from?.derived === 'fs' && !(t?.derived === 'fs')) { toast('In the filesystem perspective everything lives in a directory: drop it into another directory to move it.'); return; }
  if (!PERSP.building && hostKey(hostOf(n)) !== hostKey(t ? hostOf(t) : null) && [n, ...(n.kind === 'frame' ? descendants(n.id) : [])].some(m => m.kind === 'term' && m.backend === 'pty' && live[m.id]?.backend?.ws && !live[m.id].backend!.dead && !live[m.id].backend!.parked)) { toast(`${n.name} has a running shell: a process cannot change host. Kill it, or open a new shell in the other folder.`); return; }
  if (t) n.in = t.id; else delete n.in;
  if (t && (!w || t.mode === 'stack')) {
    const ks = kidsOf(t.id).filter(k => k !== n), top = n.kind === 'frame' ? LABEL_H : 0;
    const y = ks.length ? Math.max(...ks.map(k => k.y + k.h)) + GAP + top : t.y + PAD + top;
    moveTree(n, t.x + PAD - n.x, y - n.y);
  } else if (!t && !w && from) {
    const root = [from, ...ancestors(from)].pop()!;
    moveTree(n, root.x + root.w + 80 - n.x, root.y - n.y);
  }
  if (t && (t.mode === 'pack' || t.mode === 'tile')) n.order = w ? slotOrder(t, n, w) : 1e9;
  if (t?.mode === 'tile') n.preTile = n.preTile || { w: n.w, h: n.h };
  if (from?.mode === 'tile' && from !== t && n.preTile) { n.w = n.preTile.w; n.h = n.preTile.h; delete n.preTile; placeAny(n); }
  if (t && t.mode === 'stack') n.order = -1;
  if (t) renumber(t);
  SEP.keep = n;
  if (from && from !== t) relayout(from, true);
  if (t) relayout(t, true); else separate(null, n);
  SEP.keep = null;
  restack(); renderTree(); renderLinks(); updateAllTitles(); dirty();
  if (!quiet && from !== t) toast(t ? `${n.name} → ${fullPath(t)}${t.mode === 'stack' ? ' (on top of the deck)' : ''}` : `${n.name} is loose on the canvas`);
}
let dropHint: string | null = null;
function dragSkip(n: BoardNode): Set<string> { return new Set([n.id, ...(n.kind === 'frame' ? descendants(n.id).map(d => d.id) : [])]); }
export function hoverDrop(e: PointerEvent, n: BoardNode, skip?: Set<string>) {
  const w = evWorld(e), t = containerAt(w.x, w.y, skip || dragSkip(n)), id = t ? t.id : null;
  $('#st-addr')!.textContent = t ? `drop into ${fullPath(t)}${t.mode !== 'free' ? ` (${t.mode})` : ''}` : 'drop on the canvas';
  if (id === dropHint) return;
  clearDrop(); dropHint = id; if (id) live[id]?.el!.classList.add('drop-target');
}
export function clearDrop() { if (dropHint) live[dropHint]?.el!.classList.remove('drop-target'); dropHint = null; }
export function dropInto(n: BoardNode, e: PointerEvent, skip?: Set<string>) { clearDrop(); const w = evWorld(e); adopt(n, containerAt(w.x, w.y, skip || dragSkip(n)), w); }
export function startFolderDrag(ev: PointerEvent, handle: HTMLElement, n: FrameNode) {
  ev.stopPropagation(); ev.preventDefault(); activate(n.id);
  const items = [n, ...descendants(n.id)], skip = dragSkip(n), b = { x0: n.x, y0: n.y - LABEL_H, x1: n.x + n.w, y1: n.y + n.h };
  const inside = new Set([n.id, ...descendants(n.id).map(d => d.id)]);
  const shapes = S.shapes.filter(s => s.type !== 'arrow' && (s.in ? inside.has(s.in) : n.mode !== 'stack' && s.x >= b.x0 && s.y >= b.y0 && s.x + s.w <= b.x1 && s.y + s.h <= b.y1));
  dragWith(ev, handle, [...items, ...shapes] as BoardPoint[], e => { items.forEach(placeAny); renderLinks(); hoverDrop(e, n, skip); },
    e => { if (n.x === b.x0 && n.y === b.y0 + LABEL_H) return clearDrop(); dropInto(n, e, skip); items.forEach(m => scheduleLineInk(m.id)); deskColumnsAfter(n); });
}
export function renderDeck(n: FrameNode) {
  const L = live[n.id], d = L && $('.deck', L.el) as (HTMLElement & { _sig?: string }) | null; if (!d) return;
  d.hidden = n.mode !== 'stack' || !!n.packed; if (d.hidden) { d.replaceChildren(); d._sig = ''; return; }
  const kids = kidsOf(n.id).sort(byOrder), sig = kids.map(k => k.id + k.name + ((k as FrameNode).mode || '')).join('|');
  if (d._sig === sig) return;
  d._sig = sig;
  d.className = 'deck n' + Math.min(kids.length, 3);
  const face = el('div', 'deck-face');
  const top = el('div', 'deck-top'); top.innerHTML = '<b></b><span class="badge"></span>';
  $('b', top)!.textContent = kids[0] ? kids[0].name : 'empty';
  $('.badge', top)!.textContent = kids[0] ? (kids[0].kind === 'frame' ? 'folder' : badgeOf(kids[0])) : '';
  const list = el('div', 'deck-list');
  for (const k of kids) {
    const r = el('button', 'deck-row'); r.dataset.id = k.id; r.innerHTML = '<span class="g"></span><span class="nm"></span>';
    $('.g', r)!.textContent = k.kind === 'frame' ? FICON[k.mode || 'free'] : KIND_GLYPH[k.kind] || '·'; $('.nm', r)!.textContent = k.name;
    r.title = 'Click to spread the deck and open · drag out to take it out';
    r.addEventListener('pointerdown', ev => pullCard(ev, r, n, k));
    list.append(r);
  }
  const hint = el('div', 'deck-hint'); hint.textContent = kids.length ? 'drag a card out · double-click to spread' : 'drop items here';
  face.append(top, list, hint);
  face.addEventListener('pointerdown', ev => { if (ev.button === 0 && !(ev.target as Element).closest('.deck-row')) startFolderDrag(ev, face, n); });
  d.replaceChildren(face);
}
function pullCard(ev: PointerEvent, row: HTMLElement, deck: FrameNode, k: BoardNode) {
  if (ev.button !== 0) return;
  ev.stopPropagation(); ev.preventDefault();
  row.setPointerCapture(ev.pointerId);
  const sx = ev.clientX, sy = ev.clientY, skip = new Set([deck.id, ...dragSkip(k)]); let ghost: HTMLDivElement | null = null;
  const mv = (e: PointerEvent) => {
    if (!ghost && Math.hypot(e.clientX - sx, e.clientY - sy) > 6) { ghost = el('div', 'deck-ghost'); ghost.textContent = (KIND_GLYPH[k.kind] || '') + ' ' + k.name; document.body.append(ghost); }
    if (ghost) { ghost.style.left = e.clientX + 'px'; ghost.style.top = e.clientY + 'px'; hoverDrop(e, k, skip); }
  };
  const up = (e: PointerEvent) => {
    row.removeEventListener('pointermove', mv); row.removeEventListener('pointerup', up); row.removeEventListener('pointercancel', up);
    clearDrop();
    if (!ghost) { runCommand('wb-card-jump', k.id); return; }
    ghost.remove();
    const w = evWorld(e);
    if (w.x >= deck.x && w.x <= deck.x + deck.w && w.y >= deck.y - LABEL_H && w.y <= deck.y + deck.h) return;
    moveTree(k, w.x - Math.min(k.w / 2, 120) - k.x, w.y - 14 - k.y);
    adopt(k, containerAt(w.x, w.y, skip), w);
    activate(k.id);
  };
  row.addEventListener('pointermove', mv); row.addEventListener('pointerup', up); row.addEventListener('pointercancel', up);
}
export function jumpFolder(f: FrameNode) {
  if (VIEW !== 'canvas') setView('canvas');
  leaveFocus();
  reveal(f); pushHistory(); activate(f.id);
  animateTo(camTarget(f.x, f.y - LABEL_H, f.w, f.h + LABEL_H, 1));
}
export function findFolder(p: string | null | undefined): FrameNode | null {
  if (!p) return null;
  const low = String(p).trim().toLowerCase().replace(/\s*\/\s*/g, '/');
  return frameList().find(f => fullPath(f).toLowerCase() === low) || frameList().find(f => f.name.toLowerCase() === low) || frameList().find(f => f.id === p) || null;
}
