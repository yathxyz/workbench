import { dirty } from '../board/persistence';
import { optimise, type OptimiseFn } from './arrangement';
import { animateTo, cam, camTarget, s2w, screenAspect } from './camera';
import { activate, place, placeFrame, renderTree } from './cards';
import { renderLinks } from './edges';
import { jumpNode } from './nodes';
import { layoutSnap, renderDeck } from './selection';
import { $, clamp, MOTION, reduceMotion } from '../core/dom';
import { activeId, frameList, framesEl, live, nodesEl, S, viewport, world } from '../core/state';
import { deskOff, ovlOff } from '../places/desks';
import { WS } from '../places/workspace';
import { toast } from '../shell/chrome';
import { cmd, onCanvas } from '../shell/palette';

// ------------------------------------------------------------------ folders: containers on the canvas
// A folder is a frame that owns items through `in`. Membership is explicit, not geometric: an item belongs to the
// folder it was dropped into (the pointer decides), and moving a folder carries everything inside it, nested folders too.
// Modes:  free  = no gravity: items stay where they are dropped; the walls stretch outward to hold them, never shrink.
//         pack  = items flow left to right into rows in drop order; dropping between two items inserts there; resizing reflows.
//         stack = the folder collapses into a deck; items keep their places for when it is spread out again.
/* The way separate pushes an item: left, right, up or down. */
type SepDir = 'l' | 'r' | 'u' | 'd';
/* A tiled folder's aspect ratio: a fixed ratio r, or the screen's (counting lh, the tab row). */
interface FolderAspect { name: string; r?: number; lh?: number }
export const PAD = 28, GAP = 24, LABEL_H = 32, DECK = { w: 300, h: 230 };
export const FSHAPES: FrameNode['shape'][] = ['folder', 'box', 'round'], FICON: Record<FrameMode, string> = { free: '◻', pack: '▦', tile: '⊞', stack: '❐' };
export const KIND_GLYPH: Record<NodeKind, string> = { term: '$', buffer: '¶', acp: '✦', ref: '❝', frame: '▭', artifact: '◧', web: '⌾', sketch: '✎', image: '▣', ghost: '◌', pdf: '▤' };
export const kidsOf = (fid: string): BoardNode[] => Object.values(S.nodes).filter(m => m.in === fid);
export const byOrder = (a: BoardNode, b: BoardNode): number => (a.order ?? 0) - (b.order ?? 0) || a.y - b.y || a.x - b.x;
export function descendants(fid: string, out: BoardNode[] = []): BoardNode[] { for (const k of kidsOf(fid)) { out.push(k); if (k.kind === 'frame') descendants(k.id, out); } return out; }
export function ancestors(n: BoardNode): FrameNode[] { const out: FrameNode[] = []; let cur = n.in, g = 0; while (cur && S.nodes[cur] && g++ < 32) { out.push(S.nodes[cur] as FrameNode); cur = S.nodes[cur].in; } return out; }
export const stashed = (n: BoardNode): boolean => deskOff(n) || ovlOff(n) || ancestors(n).some(a => a.mode === 'stack');
export const visibleOf = (n: BoardNode): BoardNode => ancestors(n).reverse().find(a => a.mode === 'stack') || n;
export const depthOf = (n: BoardNode): number => ancestors(n).length;
export const folderPath = (n: BoardNode): string => ancestors(n).reverse().map(a => a.name).join('/');
export const fullPath = (f: BoardNode): string => [...ancestors(f).reverse(), f].map(a => a.name).join('/');
export const placeAny = (m: BoardNode) => (m.kind === 'frame' ? placeFrame(m) : place(m));
// The viewport's box, kept between resizes: a drag or a stroke reads it on every move, right after it has moved
// things, and getBoundingClientRect() there forced a layout of the whole board per move.
let VP_RECT: DOMRect | null = null;
export const vpRect = () => VP_RECT || (VP_RECT = viewport.getBoundingClientRect());
export function evWorld(e: { clientX: number; clientY: number }) { const r = vpRect(); return s2w(e.clientX - r.left, e.clientY - r.top); }
export function containerAt(x: number, y: number, skip?: Set<string>): FrameNode | null {
  let best: FrameNode | null = null, bd = -1;
  for (const f of frameList()) {
    if (skip?.has(f.id) || stashed(f)) continue;
    if (x >= f.x && x <= f.x + f.w && y >= f.y - LABEL_H && y <= f.y + f.h) { const d = depthOf(f); if (d > bd) { bd = d; best = f; } }
  }
  return best;
}
export function moveTree(n: BoardNode, dx: number, dy: number) {
  dx = Math.round(dx); dy = Math.round(dy);
  if (!dx && !dy) return;
  const moved = [n, ...(n.kind === 'frame' ? descendants(n.id) : [])], ids = new Set(moved.map(m => m.id));
  for (const m of moved) { m.x += dx; m.y += dy; placeAny(m); }
  for (const sh of S.shapes) if (sh.in && ids.has(sh.in)) { sh.x! += dx; sh.y! += dy; }
}
export function renumber(f: FrameNode) { kidsOf(f.id).sort(byOrder).forEach((k, i) => { k.order = i; }); }
// R3, FLIP: settle() is called before a layout change. It notes where each shown card and folder stands (First, from its
// inline style, which reads no layout); in the next frame the change has placed them at their end (Last); each one that
// moved starts there with a transform back to where it was (Invert) and the transform runs off on the compositor (Play).
// The cards are laid out once, not in every frame of a left/top/width/height transition.
export const FLIP: { first: Map<HTMLElement, number[]> | null; raf: number; t: number } = { first: null, raf: 0, t: 0 };
const boxOf = (e: HTMLElement): number[] => [parseFloat(e.style.left), parseFloat(e.style.top), parseFloat(e.style.width), parseFloat(e.style.height)];
export function settle() {
  if (reduceMotion) return;
  if (!FLIP.first) {   // the first call of a frame takes First; nested relayouts of the same change add nothing
    FLIP.first = new Map();
    for (const e of [...framesEl.children, ...nodesEl.children] as HTMLElement[]) if (e.style.left && !e.classList.contains('stashed')) FLIP.first.set(e, boxOf(e));
    FLIP.raf = requestAnimationFrame(flipPlay);
  }
  clearTimeout(FLIP.t);
  FLIP.t = setTimeout(() => { renderLinks(); for (const id in live) live[id].fitNow?.(); }, MOTION.slow + 40);
}
function flipPlay() {
  const first = FLIP.first!, moved: HTMLElement[] = []; FLIP.first = null; FLIP.raf = 0;
  for (const [e, a] of first) {
    if (!e.isConnected) continue;
    const b = boxOf(e); if (a.some(isNaN) || b.some(isNaN) || a.every((v, i) => Math.abs(v - b[i]) < 0.5)) continue;
    e.classList.remove('flip');
    e.style.transform = `translate(${a[0] - b[0]}px, ${a[1] - b[1]}px) scale(${b[2] ? a[2] / b[2] : 1}, ${b[3] ? a[3] / b[3] : 1})`;
    moved.push(e);
  }
  if (!moved.length) return;
  void world.offsetWidth;   // the start lands before the transition is on
  for (const e of moved) { e.classList.add('flip'); e.style.transform = ''; }
  setTimeout(() => { for (const e of moved) if (!e.style.transform) e.classList.remove('flip'); }, MOTION.slow + 40);
}
// ---- boundaries: items on one level never overlap (user, 10:35). After a drop, a resize, an unfold or a new item, the
// others on that level are pushed apart along the axis of least overlap, folder tabs included, and the folder grows to fit.
export const SEP = { keep: null as BoardNode | null, off: 0, on: () => S && S.noOverlap !== false && !SEP.off && !((optimise as OptimiseFn).depth > 0) };
export function footprint(k: BoardNode): BoardPoint & BoardSize {
  // world units, independent of the zoom, so layouts do not fight across zoom levels; the tab's unscaled width is its width at 100 %
  const tabH = k.kind === 'frame' ? LABEL_H : 0;
  const tabW = k.kind === 'frame' ? ($('.ftab', live[k.id]?.el || document.createElement('i'))?.offsetWidth || 0) : 0;
  return { x: k.x, y: k.y - tabH, w: Math.max(k.w, tabW), h: k.h + tabH };
}
export function separate(container: FrameNode | null, keep: BoardNode | null, depth = 0): boolean {
  if (!SEP.on() || depth > 8) return false;
  if (container && (container.mode || 'free') !== 'free') return false;
  const items = (container ? kidsOf(container.id) : Object.values(S.nodes).filter(n => !n.in || !S.nodes[n.in])).filter(n => !stashed(n));
  if (items.length < 2) return false;
  const holds = (i: BoardNode) => i === keep || (keep && i.kind === 'frame' && ancestors(keep).includes(i));
  const fixed = keep ? items.find(holds) : null;
  const later = (a: BoardNode, b: BoardNode) => (a.y - b.y || a.x - b.x) < 0 ? b : a;  // the one further down the reading order moves
  // every item moves in one direction only, so the loop cannot oscillate: a push from the kept item sets an item's direction,
  // an item with a direction passes it on to what it bumps into, and items with no direction yet move away from the earlier one
  const dir = new Map<BoardNode, SepDir>(); let moved = false;
  const shift = (m: BoardNode, d: SepDir, amt: number) => { moveTree(m, d === 'l' ? -amt : d === 'r' ? amt : 0, d === 'u' ? -amt : d === 'd' ? amt : 0); dir.set(m, d); moved = true; };
  const away = (M: BoardPoint & BoardSize, O: BoardPoint & BoardSize, ox: number, oy: number): SepDir => ox < oy ? (M.x + M.w / 2 >= O.x + O.w / 2 ? 'r' : 'l') : (M.y + M.h / 2 >= O.y + O.h / 2 ? 'd' : 'u');
  const amount = (d: SepDir, ox: number, oy: number) => (d === 'l' || d === 'r' ? ox : oy);
  for (let pass = 0; pass < 60; pass++) {
    let any = false;
    for (let i = 0; i < items.length; i++) for (let j = i + 1; j < items.length; j++) {
      const a = items[i], b = items[j], A = footprint(a), B = footprint(b);
      const ox = Math.min(A.x + A.w, B.x + B.w) - Math.max(A.x, B.x) + GAP, oy = Math.min(A.y + A.h, B.y + B.h) - Math.max(A.y, B.y) + GAP;
      if (ox <= 0 || oy <= 0) continue;
      any = true;
      if (a === fixed || b === fixed) { const m = a === fixed ? b : a, M = m === a ? A : B, F = m === a ? B : A; const d = dir.get(m) || away(M, F, ox, oy); shift(m, d, amount(d, ox, oy)); }
      else if (dir.has(a) !== dir.has(b)) { const m = dir.has(a) ? b : a, d = dir.get(m === a ? b : a)!; shift(m, d, amount(d, ox, oy)); }
      else { const m = later(a, b), o = m === a ? b : a, M = m === a ? A : B, O = m === a ? B : A; const d = dir.get(m) || away(M, O, ox, oy); shift(m, d, amount(d, ox, oy)); }
    }
    if (!any) break;
  }
  if (moved && container) { growFolder(container); placeFrame(container); if (container.in && S.nodes[container.in]) { SEP.keep = container; relayoutUp(S.nodes[container.in] as FrameNode, depth + 1); } else separate(null, container, depth + 1); }
  return moved;
}
export function separateAll() {
  // whole board, deepest folders first so each folder has its final size before its level is cleared; boards saved before boundaries existed get cleaned on load
  if (!SEP.on()) return 0;
  let moved = 0; SEP.keep = null;
  for (const f of frameList().sort((a, b) => depthOf(b) - depthOf(a))) if ((f.mode || 'free') === 'free' && !stashed(f)) { if (separate(f, null)) moved++; growFolder(f); placeFrame(f); }
  if (separate(null, null)) moved++;
  for (const f of frameList()) placeFrame(f);
  return moved;
}
function relayoutUp(f: FrameNode | undefined, depth: number) { if (!f) return; if ((f.mode || 'free') === 'free') { growFolder(f); placeFrame(f); separate(f, SEP.keep, depth); } else relayout(f); if (f.in && S.nodes[f.in]) relayoutUp(S.nodes[f.in] as FrameNode, depth + 1); else if (!f.in) separate(null, f, depth); }
export function growFolder(f: FrameNode) {
  const ks = kidsOf(f.id); if (!ks.length) return;
  const x0 = Math.min(...ks.map(k => k.x)) - PAD, y0 = Math.min(...ks.map(k => k.y - (k.kind === 'frame' ? LABEL_H : 0))) - PAD;
  const x1 = Math.max(...ks.map(k => k.x + k.w)) + PAD, y1 = Math.max(...ks.map(k => k.y + k.h)) + PAD;
  if (x0 < f.x) { f.w += f.x - x0; f.x = x0; }
  if (y0 < f.y) { f.h += f.y - y0; f.y = y0; }
  f.w = Math.max(f.w, x1 - f.x); f.h = Math.max(f.h, y1 - f.y);
}
export function packFolder(f: FrameNode) {
  const ks = kidsOf(f.id).sort(byOrder);
  ks.forEach((k, i) => { k.order = i; });
  const base = (k: BoardNode): BoardSize => k.prePack || { w: k.w, h: k.h };
  const flow = (scale: number, innerW: number): number => {   // rows in drop order at this scale; returns the height used
    let x = 0, y = 0, rowH = 0;
    for (const k of ks) {
      const b = base(k), w = Math.max(60, Math.round(b.w * scale)), h = Math.max(40, Math.round(b.h * scale)), top = k.kind === 'frame' ? LABEL_H : 0;
      if (x > 0 && x + w > innerW) { x = 0; y += rowH + GAP; rowH = 0; }
      k._pk = { x, y: y + top, w, h }; x += w + GAP; rowH = Math.max(rowH, h + top);
    }
    return ks.length ? y + rowH : 0;
  };
  let scale = 1, innerW: number, usedH: number;
  if (f.fit) {   // the user sized the folder: find the largest scale (1 … 0.35) at which everything fits it
    innerW = Math.max(f.fit.w - 2 * PAD, 100); const innerH = Math.max(f.fit.h - 2 * PAD, 40);
    for (scale = 1; scale > 0.35; scale = Math.round((scale - 0.05) * 100) / 100) { usedH = flow(scale, innerW); if (usedH <= innerH && ks.every(k => k._pk!.w <= innerW)) break; }
    if (scale <= 0.35) { scale = 0.35; usedH = flow(scale, innerW); }
    f.w = f.fit.w; f.h = f.fit.h; f.packScale = scale < 1 ? scale : undefined;
  } else {   // no size of the user's: rows wrap at the folder's width, then the folder shrinks to its widest row (user, 15:07: it stayed as wide as its last mode)
    innerW = Math.max(f.w - 2 * PAD, 160, ...ks.map(k => base(k).w)); usedH = flow(1, innerW);
    const usedW = Math.max(160, ...ks.map(k => k._pk!.x + k._pk!.w));
    f.w = usedW + 2 * PAD; f.h = Math.max(120, usedH + 2 * PAD); delete f.packScale;
  }
  for (const k of ks) {
    const p = k._pk!; delete k._pk;
    if (scale < 1) { k.prePack = k.prePack || { w: k.w, h: k.h }; } else if (k.prePack) { delete k.prePack; }
    if (k.w !== p.w || k.h !== p.h) { k.w = p.w; k.h = p.h; if (k.kind === 'frame') relayoutInner(k); else place(k); }
    moveTree(k, f.x + PAD + p.x - k.x, f.y + PAD + p.y - k.y);
  }
}
// tile = dwm's fibonacci spiral (user, 2026-10-10 13:54): the first pane takes the golden share (mfact, 0.618) of the width,
// the next takes the golden share of what is left, split the other way, and so on, the panes spiralling inwards
// (left, top, right, bottom …). Dragging a pane's edge changes its share; resizing the folder retiles into the new size.
export const TGAP = 8, PHI = 0.618;
export function tileFolder(f: FrameNode) {
  const ks = kidsOf(f.id).sort(byOrder); ks.forEach((k, i) => { k.order = i; });
  f.w = Math.max(f.w, 320); f.h = Math.max(f.h, 200);
  const put = (k: BoardNode, x: number, y: number, w: number, h: number) => { const top = k.kind === 'frame' ? LABEL_H : 0; moveTree(k, Math.round(x) - k.x, Math.round(y + top) - k.y); k.w = Math.max(80, Math.round(w)); k.h = Math.max(60, Math.round(h - top)); if (k.kind === 'frame') relayoutInner(k); else place(k); };
  let x = f.x + TGAP, y = f.y + TGAP, w = f.w - 2 * TGAP, h = f.h - 2 * TGAP;
  ks.forEach((k, i) => {
    if (i === ks.length - 1) { k.tile = i ? { axis: null, avail: 0 } : null; put(k, x, y, w, h); return; }
    let axis: 'x' | 'y' = i % 2 === 0 ? 'x' : 'y';                       // alternate, unless the remainder is far too thin for it
    if (axis === 'x' && w < h * 0.6) axis = 'y'; else if (axis === 'y' && h < w * 0.6) axis = 'x';
    const r = clamp(k.tfact || (i === 0 ? (f.mfact || PHI) : PHI), 0.15, 0.85), side = i % 4;   // 0 left, 1 top, 2 right, 3 bottom
    if (axis === 'x') { const avail = w - TGAP, a = Math.round(avail * r); k.tile = { axis, avail, first: i === 0 }; if (side === 0 || side === 1) { put(k, x, y, a, h); x += a + TGAP; } else { put(k, x + avail - a + TGAP, y, a, h); } w = avail - a; }
    else { const avail = h - TGAP, a = Math.round(avail * r); k.tile = { axis, avail, first: i === 0 }; if (side === 0 || side === 1) { put(k, x, y, w, a); y += a + TGAP; } else { put(k, x, y + avail - a + TGAP, w, a); } h = avail - a; }
  });
}
// a tiled folder has an aspect ratio: the first is the screen's own, so Enter (workspace) fills the viewport with its
// panes; ⊞ on an already tiled folder (or `wb mode F tile` again) steps to the next. Each step keeps the folder's area
// and its top-left corner, and the panes retile. 'screen' counts the tab row, as the workspace fit does.
export const ASPECTS: FolderAspect[] = [{ name: 'screen', lh: LABEL_H }, { name: '16:9', r: 16 / 9 }, { name: '3:2', r: 3 / 2 }, { name: '4:3', r: 4 / 3 }, { name: '1:1', r: 1 }, { name: '3:4', r: 3 / 4 }, { name: '9:16', r: 9 / 16 }];
export function aspectSize(f: FrameNode, a: FolderAspect) {
  const lh = a.lh || 0, r = a.r || screenAspect(), area = Math.max(f.w, 320) * (Math.max(f.h, 200) + lh);
  let w = Math.round(Math.sqrt(area * r)), h = Math.round(w / r) - lh;
  if (w < 320) { w = 320; h = Math.round(w / r) - lh; }
  if (h < 200) { h = 200; w = Math.round((h + lh) * r); }
  f.w = w; f.h = h; f.aspect = a.name;
}
export function tileAspect(f: BoardNode | null | undefined, a: FolderAspect | string | undefined, quiet?: boolean) {
  if (!f || f.kind !== 'frame') return;
  if (typeof a === 'string') a = ASPECTS.find(x => x.name === a); if (!a) return;
  const p = f.in && S.nodes[f.in] as FrameNode | undefined;
  if (p && p.mode === 'tile') { if (!quiet) toast(`${f.name} is a pane of ${p.name}: its size comes from ${p.name}. Drag its edge for a bigger share.`); return; }
  layoutSnap('aspect ' + a.name + ' ' + f.name); settle();
  if (f.mode !== 'tile') setMode(f, 'tile', true);
  aspectSize(f, a); tileFolder(f); placeFrame(f);
  SEP.keep = f; if (p) relayout(p); else separate(null, f); SEP.keep = null;
  restack(); renderLinks(); dirty();
  if (WS.cur === f.id) animateTo(camTarget(f.x, f.y - LABEL_H, f.w, f.h + LABEL_H, 1));
  const i = ASPECTS.indexOf(a);
  if (!quiet) toast(`${f.name}: ${a.name === 'screen' ? 'the screen\'s ratio (Enter fills the view with it)' : a.name} · ${i + 1} of ${ASPECTS.length}. ⊞ again for the next.`);
}
export function tileAspectCycle(f: FrameNode, quiet?: boolean) { const i = ASPECTS.findIndex(a => a.name === f.aspect); tileAspect(f, ASPECTS[(i + 1) % ASPECTS.length], quiet); }
// lay out a folder's own contents after its size was set from outside (a tile), without growing it
export function relayoutInner(f: FrameNode) {
  if (f.mode === 'tile') tileFolder(f); else if (f.mode === 'pack') packFolder(f);
  placeFrame(f);
}
export function relayout(f: BoardNode | null | undefined, anim?: boolean) {
  if (!f || f.kind !== 'frame') return;
  if (anim) settle();
  if (f.mode === 'pack') packFolder(f);
  else if (f.mode === 'tile') tileFolder(f);
  else if (f.mode === 'stack') { if (f.packed) { f.w = PKG.w; f.h = PKG.h; } else { f.w = DECK.w; f.h = DECK.h; } }
  else { growFolder(f); separate(f, SEP.keep); }
  placeFrame(f);
  if (f.in && S.nodes[f.in]) relayout(S.nodes[f.in], anim); else separate(null, SEP.keep && ancestors(SEP.keep).includes(f) ? SEP.keep : f);
}
export function setMode(f: FrameNode, m: FrameMode, quiet?: boolean) {
  const cur = f.mode || 'free';
  if (cur === 'free' && m === 'free') {  // ◻ again on a free folder pulls the walls in to fit what it holds
    const ks = kidsOf(f.id); if (!ks.length) return;
    const x0 = Math.min(...ks.map(k => k.x)) - PAD, y0 = Math.min(...ks.map(k => k.y - (k.kind === 'frame' ? LABEL_H : 0))) - PAD;
    const x1 = Math.max(...ks.map(k => k.x + k.w)) + PAD, y1 = Math.max(...ks.map(k => k.y + k.h)) + PAD;
    settle(); Object.assign(f, { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }); placeFrame(f); if (f.in) relayout(S.nodes[f.in], true);
    renderLinks(); dirty(); if (!quiet) toast(`${f.name}: walls pulled in to fit`); return;
  }
  if (cur === 'tile' && m === 'tile') return tileAspectCycle(f, quiet);   // ⊞ again: the next aspect ratio
  if (cur === m || !FICON[m]) return;
  if (m === 'tile' || cur === 'tile') layoutSnap((m === 'tile' ? 'tiling ' : 'untiling ') + f.name);
  if (m === 'stack') {
    f.openW = f.w; f.openH = f.h; f.prevMode = cur;
    for (const sh of S.shapes) if (sh.type !== 'arrow' && !sh.in && sh.x >= f.x && sh.y >= f.y && sh.x + sh.w <= f.x + f.w && sh.y + sh.h <= f.y + f.h) sh.in = f.id;
  }
  if (cur === 'stack') { f.w = f.openW || f.w; f.h = f.openH || f.h; delete f.packed; for (const sh of S.shapes) if (sh.in === f.id) delete sh.in; }
  if (m === 'pack' || m === 'tile') kidsOf(f.id).sort((a, b) => a.y - b.y || a.x - b.x).forEach((k, i) => { k.order = i; });
  if (cur === 'pack' && m !== 'pack') { delete f.fit; delete f.packScale; for (const k of kidsOf(f.id)) if (k.prePack) { k.w = k.prePack.w; k.h = k.prePack.h; delete k.prePack; placeAny(k); } }
  if (m === 'tile') { f.preTile = { w: f.w, h: f.h }; for (const k of kidsOf(f.id)) k.preTile = k.preTile || { w: k.w, h: k.h, dx: k.x - f.x, dy: k.y - f.y }; }   // size and places tile started from, restored on leaving (no ratchet)
  if (cur === 'tile' && m !== 'stack' && m !== 'tile') {
    if (f.preTile) { f.w = f.preTile.w; f.h = f.preTile.h; delete f.preTile; }
    for (const k of kidsOf(f.id)) if (k.preTile) { const t = k.preTile; k.w = t.w; k.h = t.h; if (t.dx != null) moveTree(k, f.x + t.dx - k.x, f.y + t.dy! - k.y); delete k.preTile; placeAny(k); }
  }
  if (m === 'stack' && activeId && descendants(f.id).some(d => d.id === activeId)) activate(f.id);
  if (m === 'tile') { const p = f.in && S.nodes[f.in] as FrameNode | undefined; if (!p || p.mode !== 'tile') aspectSize(f, ASPECTS[0]); } else delete f.aspect;   // a tiled folder starts at the screen's ratio
  f.mode = m;
  SEP.keep = f; relayout(f, true); SEP.keep = null; restack(); renderTree(); renderLinks(); dirty();
  if (!quiet) toast(m === 'stack' ? `${f.name} stacked: ${kidsOf(f.id).length} card(s). Drag a card out, or double-click to spread.` : m === 'tile' ? `${f.name} tiled in the screen's ratio: Enter fills the view with its panes; ⊞ again cycles 16:9, 3:2, 4:3, 1:1… Drag a pane's edge for its share.` : m === 'pack' ? `${f.name} packed: items flow into rows. Drop between two to insert.` : `${f.name} is free: items stay where you drop them.`);
}
export function restack() {
  for (const n of Object.values(S.nodes)) live[n.id]?.el!.classList.toggle('stashed', stashed(n));
  frameList().sort((a, b) => depthOf(a) - depthOf(b)).forEach(f => { if (live[f.id]) { framesEl.append(live[f.id].el!); placeFrame(f); } });
}
// ---- packages: a folded folder is just its tab (user, 10:00). Tab folds and unfolds; Shift-Tab folds the siblings for focus, then unfolds all
const PKG = { w: 180, h: 10 };
export function packFold(f: FrameNode | null | undefined, quiet = true) { if (!f || f.kind !== 'frame') return; if (f.mode !== 'stack') setMode(f, 'stack', true); f.packed = true; relayout(f); placeFrame(f); renderDeck(f); if (!quiet) toast(`${f.name} packaged. Tab opens it.`); }
export function unfold(f: FrameNode | null | undefined) { if (!f || f.kind !== 'frame' || f.mode !== 'stack') return; setMode(f, f.prevMode && f.prevMode !== 'stack' ? f.prevMode : 'free', true); }
export function foldTarget(): FrameNode | null { const n = activeId && S.nodes[activeId]; if (!n) return null; return n.kind === 'frame' ? n : (n.in && S.nodes[n.in] as FrameNode) || null; }
export function foldToggle() {
  const f = foldTarget(); if (!f) { toast('Pick a folder, or something inside one, then Tab.'); return; }
  layoutSnap('fold ' + f.name);
  if (f.mode === 'stack') { unfold(f); activate(f.id); jumpNode(f, Math.max(cam().z, 0.5)); } else { packFold(f); activate(f.id); }
  restack(); renderTree(); renderLinks(); dirty();
}
export function foldCycle() {
  // org-style global cycle over one level: fold every sibling folder except the active one, then unfold them all
  const f = foldTarget(); const parent = f ? (f.in && S.nodes[f.in]) || null : null;
  const level = frameList().filter(x => ((x.in && S.nodes[x.in]) || null) === parent && !stashed(x));
  const others = level.filter(x => x !== f);
  if (!others.length) { toast('Nothing else on this level to fold.'); return; }
  layoutSnap('fold level');
  const anyOpen = others.some(x => x.mode !== 'stack');
  for (const x of others) anyOpen ? packFold(x) : unfold(x);
  if (f && f.mode === 'stack' && !anyOpen) unfold(f);
  restack(); renderTree(); renderLinks(); dirty();
  toast(anyOpen ? `Folded ${others.length} folder(s) into packages${f ? '; ' + f.name + ' stays open' : ''}. Shift-Tab again unfolds them.` : `Unfolded ${others.length} folder(s).`);
}

export function registerLayout(): void {
  new ResizeObserver(() => { VP_RECT = null; }).observe(viewport);
  window.addEventListener('resize', () => { VP_RECT = null; });
}

export function registerLayout2(): void {
  cmd('Fold: package the active folder / unfold it', onCanvas(() => foldToggle()), '@fold.toggle');
  cmd('Layout: push apart everything that overlaps', onCanvas(() => { layoutSnap('push apart'); settle(); const n = separateAll(); restack(); renderLinks(); renderTree(); dirty(); toast(n ? 'Pushed overlapping items apart. Ctrl-Z undoes.' : 'Nothing overlaps.'); }));
  cmd('Layout: keep a boundary between items (no overlap)', () => { S.noOverlap = S.noOverlap === false ? true : false; dirty(); toast(S.noOverlap === false ? 'Items may overlap again.' : 'Items keep a boundary: the others move aside on drop, resize, unfold and new items.'); if (S.noOverlap !== false) { SEP.keep = null; for (const f of frameList()) if (!f.in) relayout(f); separate(null, null); restack(); renderLinks(); dirty(); } }, '', null);
  cmd('Fold: package the other folders on this level (focus) / unfold all', onCanvas(() => foldCycle()), '@fold.cycle');
}
