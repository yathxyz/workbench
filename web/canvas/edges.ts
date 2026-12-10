import { dirty } from '../board/persistence';
import { updateAllTitles } from './cards';
import { visibleOf } from './layout';
import { ignoreRemoval, rememberRemoval } from './removal';
import { extractOrdered, renderShapes } from './shapes';
import { svgEl, V } from '../core/dom';
import { edgesSvg, S } from '../core/state';
import { deskOff } from '../places/desks';
import { PERSP } from '../places/perspectives';
import { runCommand, viewCommands } from '../shell/view-commands';

// ------------------------------------------------------------------ edges
function edgeGeom(a: BoardNode, b: BoardNode): [BoardPoint, BoardPoint, BoardPoint, BoardPoint] {
  if (b.y >= a.y + a.h + 24 || b.y + b.h + 24 <= a.y) {
    const down = b.y > a.y;
    const p1 = { x: a.x + a.w / 2, y: down ? a.y + a.h : a.y }, p2 = { x: b.x + b.w / 2, y: down ? b.y : b.y + b.h };
    const d = Math.max(40, Math.abs(p2.y - p1.y) / 2) * (down ? 1 : -1);
    return [p1, { x: p1.x, y: p1.y + d }, { x: p2.x, y: p2.y - d }, p2];
  }
  const right = b.x > a.x;
  const p1 = { x: right ? a.x + a.w : a.x, y: a.y + Math.min(a.h / 2, 60) }, p2 = { x: right ? b.x : b.x + b.w, y: b.y + Math.min(b.h / 2, 60) };
  const d = Math.max(40, Math.abs(p2.x - p1.x) / 2) * (right ? 1 : -1);
  return [p1, { x: p1.x + d, y: p1.y }, { x: p2.x - d, y: p2.y }, p2];
}
let rsEdges: import('roughjs/bin/svg').RoughSVG | null = null;
const FLOWING = new Map<string, number>();   // pipe edge id → until (ms): its dashes flow for a moment after a send
export function flowPipe(e: Edge) {
  FLOWING.set(e.id, Date.now() + 2400);
  edgesSvg.querySelector(`.redge[data-edge="${CSS.escape(e.id)}"]`)?.classList.add('flowing');
  setTimeout(() => { if ((FLOWING.get(e.id) || 0) > Date.now()) return; FLOWING.delete(e.id); edgesSvg.querySelector(`.redge[data-edge="${CSS.escape(e.id)}"]`)?.classList.remove('flowing'); }, 2450);
}
export const hashSeed = (id: string) => { let h = 7; for (const c of String(id)) h = (h * 31 + c.charCodeAt(0)) | 0; return (Math.abs(h) % 2147483646) + 1; };
// An edge's drawing is kept while its ends, its type and its flow stay the same, so a drag redraws only the edges of
// what moves (each edge was redrawn, rough.js and all, on every pointer move).
const edgeDrawn = new WeakMap<Edge, { key: string; els: SVGGElement[] }>();   // edge → { key, els }
export function renderEdges() {
  const rs = rsEdges || (rsEdges = V.rough.svg(edgesSvg));
  const out = [];
  for (const e of [...S.edges, ...PERSP.edges]) {
    let a = S.nodes[e.from], b = S.nodes[e.to]; if (!a || !b || deskOff(a) || deskOff(b)) continue;
    a = visibleOf(a); b = visibleOf(b); if (a === b) continue;  // items in a stacked folder connect to its deck
    const [p1, c1, c2, p2] = edgeGeom(a, b);
    const key = [p1.x, p1.y, c1.x, c1.y, c2.x, c2.y, p2.x, p2.y, e.type, e.persp ? 1 : 0, (FLOWING.get(e.id) || 0) > Date.now() ? 1 : 0].join();
    const had = edgeDrawn.get(e);
    if (had?.key === key) { out.push(...had.els); continue; }
    const els: SVGGElement[] = [];
    const o = { seed: hashSeed(e.id), roughness: 0.9, bowing: 0.8, stroke: 'currentColor', strokeWidth: 1.7 };
    const g = svgEl('g', { class: 'redge e-' + e.type + ((FLOWING.get(e.id) || 0) > Date.now() ? ' flowing' : ''), 'data-edge': e.id });
    g.append(rs.path(`M${p1.x},${p1.y} C${c1.x},${c1.y} ${c2.x},${c2.y} ${p2.x},${p2.y}`, e.type === 'spawn' ? o : { ...o, strokeLineDash: e.type === 'pipe' ? [8, 6] : e.type === 'symlink' ? [6, 4] : [2, 5] }));
    const ang = Math.atan2(p2.y - c2.y, p2.x - c2.x), L = 13;
    g.append(rs.linearPath([[p2.x - L * Math.cos(ang - .5), p2.y - L * Math.sin(ang - .5)], [p2.x, p2.y], [p2.x - L * Math.cos(ang + .5), p2.y - L * Math.sin(ang + .5)]], o));
    els.push(g);
    const mx = .125 * p1.x + .375 * c1.x + .375 * c2.x + .125 * p2.x, my = .125 * p1.y + .375 * c1.y + .375 * c2.y + .125 * p2.y;
    const lg = svgEl('g', { class: `elabel e-${e.type}-l`, transform: `translate(${mx},${my})`, ...(e.persp ? {} : { 'data-edge': e.id }) });
    const w = e.type.length * 7 + 14;
    lg.append(svgEl('rect', { x: -w / 2, y: -10, width: w, height: 20 }));
    const tx = svgEl('text', { 'text-anchor': 'middle', y: 4 }); tx.textContent = e.type; lg.append(tx);
    const title = svgEl('title'); title.textContent = e.persp ? 'symlink on the host (follows the filesystem)' : 'Click to change type · Shift-click to remove'; lg.append(title);
    els.push(lg); edgeDrawn.set(e, { key, els }); out.push(...els);
    if (e.persp) continue;
    lg.addEventListener('pointerdown', ev => ev.stopPropagation());
    lg.addEventListener('click', ev => {
      ev.stopPropagation();
      runCommand(ev.shiftKey ? 'wb-edge-delete' : 'wb-edge-cycle', e.id);
    });
  }
  // put back only what changed when the list keeps its order (a drag), else rebuild it
  const kids = edgesSvg.children;
  if (kids.length === out.length && out.every((x, i) => kids[i] === x || !x.isConnected)) out.forEach((x, i) => { if (kids[i] !== x) kids[i].replaceWith(x); });
  else edgesSvg.replaceChildren(...out);
}
export function renderLinks() { renderEdges(); renderShapes(); }

// Capture the original endpoints before either card is unmounted. Respect both
// kinds of collision, including two candidates in the same batch of removed links.
export function extractEdges(edges: ReadonlySet<Edge>): () => void {
  if (!edges.size) return () => {};
  const endpoints = new Map<string, BoardNode>();
  for (const e of edges) {
    endpoints.set(e.from, S.nodes[e.from]); endpoints.set(e.to, S.nodes[e.to]);
  }
  const reinsert = extractOrdered(S.edges, edges);
  return () => {
    const ids = new Set<string>(), pairs = new Map<string, Set<string>>();
    const occupy = (e: Edge) => {
      ids.add(e.id);
      const dest = pairs.get(e.from);
      if (dest) dest.add(e.to); else pairs.set(e.from, new Set([e.to]));
    };
    for (const e of S.edges) occupy(e);
    reinsert(S.edges, e => {
      if (!S.nodes[e.from] || S.nodes[e.from] !== endpoints.get(e.from) ||
          !S.nodes[e.to] || S.nodes[e.to] !== endpoints.get(e.to) ||
          ids.has(e.id) || pairs.get(e.from)?.has(e.to)) return false;
      occupy(e); return true;
    });
  };
}

export function registerEdges() {
  const selection = { optional: 'string' } as const;
  const change = (id: string | undefined, type: EdgeType | 'cycle') => {
    const e = S.edges.find(edge => edge.id === id); if (!e) return;
    e.type = type === 'cycle' ? e.type === 'spawn' ? 'pipe' : e.type === 'pipe' ? 'ref' : 'spawn' : type;
    renderEdges(); updateAllTitles(); dirty();
  };
  viewCommands.register('wb-edge-delete', 'Remove the connection under the pointer', id => {
    if (ignoreRemoval()) return;
    const edge = S.edges.find(e => e.id === id); if (!edge || edge.persp) return;
    const restore = extractEdges(new Set([edge]));
    renderEdges(); updateAllTitles();
    rememberRemoval('connection', () => { restore(); renderEdges(); updateAllTitles(); });
  }, selection, () => false, 'canvas');
  viewCommands.register('wb-edge-cycle', 'Cycle the type of the connection under the pointer', id => change(id, 'cycle'), selection, () => false, 'canvas');
  for (const type of ['spawn', 'pipe', 'ref'] as const) {
    viewCommands.register(`wb-edge-type-${type}`, `Make the connection a ${type} edge`, id => change(id, type), selection, () => false, 'canvas');
  }
}
