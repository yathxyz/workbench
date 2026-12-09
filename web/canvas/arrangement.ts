import { dirty } from '../board/persistence';
import { cam, s2w, w2s } from './camera';
import { activate, renderTree } from './cards';
import { renderLinks } from './edges';
import { GAP, kidsOf, LABEL_H, moveTree, relayout, renumber, restack, setMode, settle, stashed } from './layout';
import { jumpNode } from './nodes';
import { layoutSnap } from './selection';
import { renderShapes } from './shapes';
import { activeId, live, S, VH, VW } from '../core/state';
import { FOCUS, focusOpen } from '../places/focus';
import { toast } from '../shell/chrome';
import { graphData, type GraphEdgeG } from '../views/graph';

// ---- i3-style neighbours: focus moves to the nearest sibling in a direction; swapping exchanges places or order
/* A direction as the vi keys name it: h left, j down, k up, l right. */
export type CardNavDir = 'h' | 'j' | 'k' | 'l';
function siblingsOf(n: BoardNode): BoardNode[] { return Object.values(S.nodes).filter(m => m !== n && (m.in || null) === (n.in || null) && !stashed(m)); }
export function neighbour(n: BoardNode | null | undefined, dir: CardNavDir): BoardNode | null {
  if (!n) return null;
  const cx = n.x + n.w / 2, cy = n.y + n.h / 2; let best: BoardNode | null = null, bd = Infinity;
  for (const m of siblingsOf(n)) {
    const dx = m.x + m.w / 2 - cx, dy = m.y + m.h / 2 - cy;
    const ok = dir === 'l' ? dx > 0 && Math.abs(dy) <= Math.abs(dx) * 1.2 : dir === 'h' ? dx < 0 && Math.abs(dy) <= Math.abs(dx) * 1.2 : dir === 'j' ? dy > 0 && Math.abs(dx) <= Math.abs(dy) * 1.2 : dy < 0 && Math.abs(dx) <= Math.abs(dy) * 1.2;
    if (!ok) continue;
    const d = Math.hypot(dx, dy); if (d < bd) { bd = d; best = m; }
  }
  return best;
}
export function focusMove(dir: CardNavDir) {
  const n = activeId && S.nodes[activeId];
  if (!n) {   // nothing selected yet: start from the card nearest the middle of the screen
    const c = s2w(VW() / 2, VH() / 2); let best: BoardNode | null = null, bd = Infinity;
    for (const m of Object.values(S.nodes)) { if (stashed(m) || m.id === 'dock' || !live[m.id]?.el?.getClientRects().length) continue; const d = Math.hypot(m.x + m.w / 2 - c.x, m.y + m.h / 2 - c.y); if (d < bd) { bd = d; best = m; } }
    if (best) activate(best.id); else toast('Nothing on the board yet.');
    return;
  }
  const m = neighbour(n, dir); if (!m) { toast('Nothing ' + ({ h: 'to the left', j: 'below', k: 'above', l: 'to the right' })[dir] + '.'); return; }
  if (FOCUS.cur) { if (m.kind !== 'frame') focusOpen(m); return; }
  activate(m.id);
  const s = w2s(m.x, m.y), s2 = w2s(m.x + m.w, m.y + m.h);
  if (s.x < 0 || s.y < 0 || s2.x > VW() || s2.y > VH()) jumpNode(m, cam().z);
}
export function swapWith(dir: CardNavDir) {
  const n = activeId && S.nodes[activeId]; if (!n) return; const m = neighbour(n, dir); if (!m) return;
  layoutSnap('swap'); settle();
  const f = n.in && S.nodes[n.in] as FrameNode;
  if (f && ['pack', 'tile'].includes(f.mode)) { renumber(f); [n.order, m.order] = [m.order, n.order]; relayout(f); }
  else { const a = { x: n.x, y: n.y }, b = { x: m.x, y: m.y }; moveTree(n, b.x - n.x, b.y - n.y); moveTree(m, a.x - m.x, a.y - m.y); if (f) relayout(f); }
  renderLinks(); renderTree(); dirty();
}

// ---- the optimiser: group by links, spawns, pipes, arrows and shared tags; lay each group out in flow order; pack the groups
export const SNAP = 24;
/* optimise with its recursion depth (undefined before the first run; SEP reads it). */
export type OptimiseFn = typeof optimise & { depth: number };
export function optimise(f: FrameNode | null) {
  const items = (f ? kidsOf(f.id) : Object.values(S.nodes).filter(n => !n.in || !S.nodes[n.in])).filter(n => !stashed(n));
  if (!items.length) return;
  const label = f ? 'optimise ' + f.name : 'optimise the board';
  if (!f || !(optimise as OptimiseFn).depth) { layoutSnap(label); settle(); }
  (optimise as OptimiseFn).depth = ((optimise as OptimiseFn).depth || 0) + 1;
  try {
    // inner folders first, deepest first, so each unit has its final size
    for (const k of items) if (k.kind === 'frame') { if ((k.mode || 'free') === 'free') optimise(k); else relayout(k); }
    if (f && (f.mode || 'free') !== 'free') { relayout(f); return; }
    // folder tabs keep screen size, so in world units they need LABEL_H / z; a package is only its tab, so its footprint is the tab's
    const z = Math.max(cam().z, 0.05), top = (k: BoardNode) => (k.kind === 'frame' ? Math.max(LABEL_H, LABEL_H / z) : 0), W = (k: BoardNode) => (k.kind === 'frame' && k.packed ? Math.max(k.w, 320 / z) : k.w);
    const set = new Map(items.map(n => [n.id, n]));
    const unit = (id: string) => { let cur: BoardNode | '' | null | undefined = S.nodes[id]; let g = 0; while (cur && !set.has(cur.id) && g++ < 40) cur = cur.in && S.nodes[cur.in]; return cur && set.has(cur.id) ? cur : null; };
    // relations between units
    const rel = new Map(items.map(n => [n.id, new Set<string>()])), flow = new Map(items.map(n => [n.id, new Set<string>()]));
    const link = (a: string, b: string, directed: boolean) => { const ua = unit(a), ub = unit(b); if (!ua || !ub || ua === ub) return; rel.get(ua.id)!.add(ub.id); rel.get(ub.id)!.add(ua.id); if (directed) flow.get(ua.id)!.add(ub.id); };
    let E: GraphEdgeG[] = []; try { E = graphData().E; } catch {}
    for (const e of E) if (e.type !== 'contains') link(e.a, e.b, e.type === 'spawn' || e.type === 'pipe');
    for (const e of S.edges) link(e.from, e.to, e.type === 'spawn' || e.type === 'pipe');
    for (const sh of S.shapes) if (sh.type === 'arrow' && sh.a?.id && sh.b?.id) link(sh.a.id, sh.b.id, true);
    const byTag = new Map<string, BoardNode[]>();
    for (const n of items) for (const t of (n.tags || [])) { if (!byTag.has(t)) byTag.set(t, []); byTag.get(t)!.push(n); }
    for (const list of byTag.values()) for (let i = 1; i < list.length; i++) link(list[0].id, list[i].id, false);
    // groups = connected components, kept in reading order of their first member
    const seen = new Set<string>(), groups: BoardNode[][] = [];
    for (const n of [...items].sort((a, b) => (a.y - top(a)) - (b.y - top(b)) || a.x - b.x)) {
      if (seen.has(n.id)) continue;
      const g: BoardNode[] = []; const q = [n.id]; seen.add(n.id);
      while (q.length) { const id = q.shift()!; g.push(set.get(id)!); for (const o of rel.get(id)!) if (!seen.has(o)) { seen.add(o); q.push(o); } }
      groups.push(g);
    }
    // lay out one group: levels by flow (parents above children), left to right by original x within a level
    const GX = GAP, GY = GAP;
    const layoutGroup = (g: BoardNode[]) => {
      const ids = new Set(g.map(n => n.id)), level = new Map<string, number>();
      const depth = (id: string, guard = 0): number => { if (level.has(id)) return level.get(id)!; if (guard > 40) return 0; let d = 0; for (const n of g) if (flow.get(n.id)!.has(id) && n.id !== id) d = Math.max(d, depth(n.id, guard + 1) + 1); level.set(id, d); return d; };
      for (const n of g) depth(n.id);
      const rows = new Map<number, BoardNode[]>(); for (const n of g) { const d = level.get(n.id) || 0; if (!rows.has(d)) rows.set(d, []); rows.get(d)!.push(n); }
      const area = g.reduce((s, k) => s + (W(k) + GX) * (k.h + top(k) + GY), 0), rowW = Math.max(Math.sqrt(area) * 1.6, ...g.map(k => W(k)));
      const placed: { k: BoardNode; x: number; y: number }[] = []; let y = 0;
      for (const d of [...rows.keys()].sort((a, b) => a - b)) {
        const row = rows.get(d)!.sort((a, b) => a.x - b.x); let x = 0, rowH = 0;
        for (const k of row) {
          if (x > 0 && x + W(k) > rowW) { x = 0; y += rowH + GY; rowH = 0; }
          placed.push({ k, x, y: y + top(k) }); x += W(k) + GX; rowH = Math.max(rowH, k.h + top(k));
        }
        y += rowH + GY;
      }
      const w = Math.max(...placed.map(p => p.x + W(p.k))), h = y - GY;
      return { placed, w, h };
    };
    const boxes = groups.map(layoutGroup);
    // pack the groups themselves into rows, then snap everything to the grid
    const x0 = Math.min(...items.map(k => k.x)), y0 = Math.min(...items.map(k => k.y - top(k)));
    const area = boxes.reduce((s, b) => s + (b.w + GAP * 2) * (b.h + GAP * 2), 0), rowW = Math.max(Math.sqrt(area) * 1.4, ...boxes.map(b => b.w));
    let x = 0, y = 0, rowH = 0;
    for (const b of boxes) {
      if (x > 0 && x + b.w > rowW) { x = 0; y += rowH + GAP * 2; rowH = 0; }
      for (const p of b.placed) { const nx = Math.round((x0 + x + p.x) / SNAP) * SNAP, ny = Math.round((y0 + y + p.y) / SNAP) * SNAP; moveTree(p.k, nx - p.k.x, ny - p.k.y); }
      x += b.w + GAP * 2; rowH = Math.max(rowH, b.h);
    }
    if (f) { setMode(f, 'free', true); }
  } finally {
    (optimise as OptimiseFn).depth--;
    if (!(optimise as OptimiseFn).depth) { restack(); renderShapes(); renderLinks(); renderTree(); dirty(); toast(`Optimised ${f ? f.name : 'the board'}: ${items.length} item(s). Ctrl-Z undoes.`); }
  }
}
