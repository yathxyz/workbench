import { dirty } from '../board/persistence';
import { cam, lastLod, s2w, w2s } from './camera';
import { barrel, grabPan } from './input';
import { vpRect } from './layout';
import { ignoreRemoval, rememberRemoval } from './removal';
import { inkHidden, SEL } from './selection';
import { arrowEnds, geometryRemoval, shapeHidden, type GeometryRemoval } from './shapes';
import { clamp, HDR, svgEl, uid, V } from '../core/dom';
import { FR, inkColor, inkLive, inkWorld, live, S, viewport } from '../core/state';
import { frameAt, nodeAt } from '../pages/address';
import { frAnchorAdd } from '../pages/edwin';
import { roAnchorAdd, roLineTop } from '../pages/readonly';
import { pageAnchors, pagePosAt } from '../pages/text-doc';
import { pageText } from '../views/switch';

// ------------------------------------------------------------------ ink
export function strokeOpts(s: { size: number; sim: boolean }) {
  return { size: s.size, thinning: s.sim ? 0.5 : 0.65, smoothing: 0.5, streamline: 0.45, simulatePressure: !!s.sim, last: true };
}
export function pathD(pts: number[][]): string {
  if (pts.length < 2) return '';
  const d = ['M', pts[0][0].toFixed(1), pts[0][1].toFixed(1), 'Q'];
  for (let i = 0; i < pts.length; i++) {
    const [x0, y0] = pts[i], [x1, y1] = pts[(i + 1) % pts.length];
    d.push(x0.toFixed(1), y0.toFixed(1), ((x0 + x1) / 2).toFixed(1), ((y0 + y1) / 2).toFixed(1));
  }
  d.push('Z'); return d.join(' ');
}
function strokePath(s: Stroke): SVGPathElement {
  if (!s._d) s._d = pathD(V.getStroke(s.pts, strokeOpts(s)));
  const p = svgEl('path', { d: s._d, class: 'stroke c-' + s.color + (SEL.strokes.has(s.id) ? ' picked' : '') }); p.dataset.id = s.id; return p;
}
// Top of the anchored line, in the buffer body's own (unscaled) coordinates.
function lineTopBody(id: string, aid: string): number | null {
  const L = live[id], n = S.nodes[id] as PageNode | undefined; if (!L || n?.kind !== 'buffer') return null;
  const a = pageAnchors(n).find(x => x.id === aid); if (!a) return null;
  if (!FR.on) return roLineTop(n, a.pos);
  if (!L.frame) return null;
  const top = (L.frame as EdwinFrame).lineTop(a.pos); return top == null ? null : top + L.host!.offsetTop;   // null when the line is not drawn
}
const lineInkQueued = new Set<string>();
export function scheduleLineInk(id: string) {
  if (!live[id]?.inkLines || lineInkQueued.has(id)) return;
  lineInkQueued.add(id);
  requestAnimationFrame(() => { lineInkQueued.delete(id); renderLineInk(id); });
}
function renderLineInk(id: string) {
  const L = live[id]; if (!L?.inkLines || lastLod) return;
  const gs: SVGGElement[] = [];
  for (const s of S.strokes) {
    if (s.owner !== id || !s.aid) continue;
    const top = lineTopBody(id, s.aid); if (top == null) continue;
    const g = svgEl('g', { transform: `translate(0,${top.toFixed(1)})` }); g.append(strokePath(s)); gs.push(g);
  }
  L.inkLines.replaceChildren(...gs);
}
export function renderInk(owner: string | null | undefined) {
  if (owner == null) { inkWorld.replaceChildren(...S.strokes.filter(s => !s.owner).map(strokePath)); return; }
  const L = live[owner]; if (!L) return;
  L.ink!.replaceChildren(...S.strokes.filter(s => s.owner === owner && !s.aid).map(strokePath));
  if (L.inkLines) scheduleLineInk(owner);
}
export function strokeWorldPts(s: Stroke): [number, number, number?][] {
  const o = s.owner && S.nodes[s.owner];
  if (!o) return s.pts;
  let dy = o.y;
  if (s.aid) { const t = lineTopBody(o.id, s.aid); if (t == null) return []; dy += HDR + t; }
  return s.pts.map(([x, y]) => [x + o.x, y + dy]);
}
// The anchor AID is kept, so the stroke belongs to its line, whose top was at TOP when it was drawn. Until then it is the
// card's: a stroke on the board with an anchor that nobody has could not be drawn.
function strokeOnLine(id: string, aid: string, top: number | null) {
  const s = S.strokes.find(x => x.id === id); if (!s || s.aid || top == null) return;
  s.pts = s.pts.map(([x, y, p]) => [x, y - HDR - top, p]); s.aid = aid; delete s._d;
  renderInk(s.owner); dirty();
}
export function commitStroke(pts: [number, number, number][], sim: boolean, size: number): void {
  if (pts.length < 2) pts.push([pts[0][0] + 0.5, pts[0][1] + 0.5, pts[0][2]]);
  const xs = pts.map(p => p[0]), ys = pts.map(p => p[1]);
  const cx = (Math.min(...xs) + Math.max(...xs)) / 2, cy = (Math.min(...ys) + Math.max(...ys)) / 2;
  const s = { id: uid('s'), color: inkColor, size, sim, owner: null } as Stroke;
  const node = nodeAt(cx, cy);
  const sc = w2s(cx, cy), vr = viewport.getBoundingClientRect();
  const pos = node && node.kind === 'buffer' && cy > node.y + HDR ? pagePosAt(node, sc.x + vr.left, sc.y + vr.top) : null;
  if (node && node.kind === 'buffer' && pos != null && (FR.on ? FR.online : !node.buf)) {   // a file page's anchors are edwind's: none while it is away
    // Anchor to the line under the stroke's centre so the ink follows the text through edits and scrolling: a shared
    // marker at the line start (R9.12) drawn at the frame's line top, or the read-only page's own anchor.
    const aid = 'ink-' + s.id, text = pageText(node), ls = text.lastIndexOf('\n', pos - 1) + 1;
    Object.assign(s, { owner: node.id, pts: pts.map(([x, y, p]) => [x - node.x, y - node.y, p]) });
    S.strokes.push(s); renderInk(s.owner); dirty();
    if (FR.on) frAnchorAdd(node, ls, null, aid, () => strokeOnLine(s.id, aid, top)); else roAnchorAdd(node, ls, null, aid);
    const top = lineTopBody(node.id, aid);
    if (!FR.on) strokeOnLine(s.id, aid, top);
    return;
  } else if (node) {
    Object.assign(s, { owner: node.id, pts: pts.map(([x, y, p]) => [x - node.x, y - node.y, p]) });
  } else {
    const f = frameAt(cx, cy);
    if (f) Object.assign(s, { owner: f.id, pts: pts.map(([x, y, p]) => [x - f.x, y - f.y, p]) });
    else s.pts = pts;
  }
  S.strokes.push(s); renderInk(s.owner); dirty();
}
function eraseAt(clientX: number, clientY: number, tx: GeometryRemoval) {
  const r = vpRect(), w = s2w(clientX - r.left, clientY - r.top), thr = 9 / cam().z;
  const shapeHit = S.shapes.filter(s => {   // only what is shown: a closed deck or the scratch overlay hides the rest
    if (shapeHidden(s)) return false;
    if (s.type !== 'arrow') return w.x >= s.x - thr && w.x <= s.x + s.w + thr && w.y >= s.y - thr && w.y <= s.y + s.h + thr;
    const { x1, y1, x2, y2 } = arrowEnds(s), dx = x2 - x1, dy = y2 - y1, t = clamp(((w.x - x1) * dx + (w.y - y1) * dy) / (dx * dx + dy * dy || 1), 0, 1);
    return Math.hypot(x1 + t * dx - w.x, y1 + t * dy - w.y) < thr;
  });
  const strokeHit = S.strokes.filter(s => !inkHidden(s) && strokeWorldPts(s).some(([x, y]) => Math.hypot(x - w.x, y - w.y) < thr + s.size / 2));
  if (!shapeHit.length && !strokeHit.length) return false;
  tx.remove(strokeHit, shapeHit); return true;
}
export function startInk(ev: PointerEvent, erasing: boolean | number) {
  if (erasing && ignoreRemoval()) return;
  const pid = ev.pointerId;
  viewport.setPointerCapture(pid);
  const r = viewport.getBoundingClientRect();
  if (erasing) {
    const tx = geometryRemoval(), board = S, strokes = S.strokes, shapes = S.shapes;
    const sameBoard = () => S === board && S.strokes === strokes && S.shapes === shapes;
    let erased = eraseAt(ev.clientX, ev.clientY, tx);
    const mv = (e: PointerEvent) => {
      if (e.pointerId !== pid) return;
      if (barrel(e)) { up(e); grabPan(e); }
      else if (sameBoard() && eraseAt(e.clientX, e.clientY, tx)) erased = true;
    };
    const up = (e: PointerEvent) => {
      if (e.pointerId !== pid) return;
      viewport.removeEventListener('pointermove', mv); viewport.removeEventListener('pointerup', up); viewport.removeEventListener('pointercancel', up);
      if (erased && sameBoard()) rememberRemoval('erased ink and shapes', tx.restore);
    };
    viewport.addEventListener('pointermove', mv); viewport.addEventListener('pointerup', up); viewport.addEventListener('pointercancel', up);
    return;
  }
  const sim = ev.pointerType !== 'pen', size = clamp(3.6 / cam().z, 1.5, 24);
  const pts: [number, number, number][] = [];
  const add = (e: PointerEvent) => { const w = s2w(e.clientX - r.left, e.clientY - r.top); pts.push([w.x, w.y, sim ? 0.5 : (e.pressure || 0.5)]); };
  add(ev);
  const path = svgEl('path', { class: 'stroke c-' + inkColor }); inkLive.append(path);
  const mv = (e: PointerEvent) => {
    if (e.pointerId !== pid) return;
    if (barrel(e)) { off(); path.remove(); grabPan(e); return; }   // F-A31: the stroke became a pan; its ink goes
    for (const ce of (e.getCoalescedEvents?.() || []).length ? e.getCoalescedEvents() : [e]) add(ce);
    path.setAttribute('d', pathD(V.getStroke(pts, { ...strokeOpts({ size, sim }), last: false })));
  };
  const off = () => { viewport.removeEventListener('pointermove', mv); viewport.removeEventListener('pointerup', up); viewport.removeEventListener('pointercancel', up); };
  const up = (e: PointerEvent) => {
    if (e.pointerId !== pid) return;
    off(); path.remove(); commitStroke(pts, sim, size);
  };
  viewport.addEventListener('pointermove', mv); viewport.addEventListener('pointerup', up); viewport.addEventListener('pointercancel', up);
}
