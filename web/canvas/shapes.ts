import { DESK, dirty } from '../board/persistence';
import { cam, s2w, w2s } from './camera';
import { hashSeed } from './edges';
import { setTool } from './input';
import { stashed } from './layout';
import { clamp, svgEl, uid, V } from '../core/dom';
import { inkColor, S, shapesSvg, tool, viewport } from '../core/state';
import { nodeAt } from '../pages/address';
import { deskOff, deskShapeFrame } from '../places/desks';
import { confirmBoardRemoval } from '../shell/confirm';
import { runCommand, viewCommands } from '../shell/view-commands';

// ------------------------------------------------------------------ sketch shapes (Excalidraw-style)
export const SHAPE_TOOLS = new Set(['rect', 'diamond', 'ellipse', 'arrow', 'text']);
export let rsShapes: import('roughjs/bin/svg').RoughSVG | null = null, selShape: string | null = null;
export function selectShape(value: typeof selShape): void { selShape = value; }
function anyById(id: string): BoardNode | Shape | null { return S.nodes[id] || S.shapes.find(s => s.id === id) || null; }
export function arrowEnds(s: Shape) {
  const end = (b: ShapeBinding | null | undefined, x: number, y: number) => { const o = b && anyById(b.id); return o ? [o.x! + b!.dx, o.y! + b!.dy] : [x, y]; };
  const [x1, y1] = end(s.a, s.x1!, s.y1!), [x2, y2] = end(s.b, s.x2!, s.y2!);
  return { x1, y1, x2, y2 };
}
function addLabel(g: SVGElement, text: string, cx: number, cy: number, fs: number) {
  const lines = text.split('\n'), t = svgEl('text', { 'font-size': fs, 'text-anchor': 'middle' });
  lines.forEach((ln, i) => { const sp = svgEl('tspan', { x: cx, y: cy + (i - (lines.length - 1) / 2) * fs * 1.25 + fs * 0.35 }); sp.textContent = ln; t.append(sp); });
  g.append(t);
}
function drawShape(s: Shape): SVGElement {
  const rs = rsShapes || (rsShapes = V.rough.svg(shapesSvg));
  const g = svgEl('g', { class: `shape c-${s.color}${selShape === s.id ? ' sel' : ''}` }); g.dataset.id = s.id;
  const o = { seed: s.seed, roughness: 1.1, bowing: 1, stroke: 'currentColor', strokeWidth: 1.8 };
  if (s.type === 'arrow') {
    const { x1, y1, x2, y2 } = arrowEnds(s), ang = Math.atan2(y2 - y1, x2 - x1), L = 16;
    g.append(svgEl('line', { x1, y1, x2, y2, class: 'hit-line' }));
    g.append(rs.line(x1, y1, x2, y2, o));
    g.append(rs.linearPath([[x2 - L * Math.cos(ang - .45), y2 - L * Math.sin(ang - .45)], [x2, y2], [x2 - L * Math.cos(ang + .45), y2 - L * Math.sin(ang + .45)]], o));
    if (s.text) addLabel(g, s.text, (x1 + x2) / 2, (y1 + y2) / 2 - 14, 16);
    g.append(svgEl('rect', { class: 'selbox', x: Math.min(x1, x2) - 6, y: Math.min(y1, y2) - 6, width: Math.abs(x2 - x1) + 12, height: Math.abs(y2 - y1) + 12 }));
  } else {
    const { x, y, w, h } = s;
    g.append(svgEl('rect', { x, y, width: w, height: h, class: 'hit' }));
    if (s.type === 'rect') g.append(rs.rectangle(x, y, w, h, o));
    else if (s.type === 'ellipse') g.append(rs.ellipse(x + w / 2, y + h / 2, w, h, o));
    else if (s.type === 'diamond') g.append(rs.polygon([[x + w / 2, y], [x + w, y + h / 2], [x + w / 2, y + h], [x, y + h / 2]], o));
    if (s.text) addLabel(g, s.text, x + w / 2, y + h / 2, s.type === 'text' ? 22 : 18);
    g.append(svgEl('rect', { class: 'selbox', x: x - 5, y: y - 5, width: w + 10, height: h + 10 }));
    const hd = svgEl('rect', { class: 'shandle', x: x + w - 1, y: y + h - 1, width: 9, height: 9 }); hd.dataset.handle = '1'; g.append(hd);
  }
  return g;
}
// Sketch shapes go into a deck with their folder; an arrow hides when either end is in a deck.
export function shapeHidden(s: Shape): boolean {
  if (DESK.cur) {   // on a desk: the shapes of its folders, and what is drawn there; a Board arrow shows only with both ends
    if (s.type !== 'arrow') { const f = deskShapeFrame(s); if (f ? deskOff(f) : DESK.shapeOld.has(s.id)) return true; }
    else if (DESK.shapeOld.has(s.id) && !(s.a && s.b)) return true;
  }
  if (s.in && S.nodes[s.in] && ((S.nodes[s.in] as FrameNode).mode === 'stack' || stashed(S.nodes[s.in]))) return true;
  if (s.type === 'arrow') for (const e of [s.a, s.b]) { if (!e) continue; const nd = S.nodes[e.id], sh = !nd && S.shapes.find(x => x.id === e.id); if ((nd && stashed(nd)) || (sh && shapeHidden(sh))) return true; }
  return false;
}
export function renderShapes() { if (S) shapesSvg.replaceChildren(...S.shapes.filter(s => !shapeHidden(s)).map(drawShape)); }
function fitText(s: { text?: string; w?: number; h?: number }) {
  const lines = (s.text || '').split('\n'), fs = 22;
  s.w = Math.round(Math.max(...lines.map(l => l.length), 2) * fs * 0.56 + 14); s.h = Math.round(lines.length * fs * 1.25 + 8);
}
/* What addShape takes: a shape's type and any of its fields (the rest get defaults; text shapes get their size). */
type ShapeInit = Partial<Shape> & Pick<Shape, 'type'>;
export function addShape(s: ShapeInit): Shape {
  s.id = s.id || uid('sh'); s.seed = s.seed || hashSeed(s.id); s.color = s.color || inkColor;
  if (s.type === 'text') fitText(s);
  S.shapes.push(s as Shape); renderShapes(); dirty(); return s as Shape;
}
export function removeShape(id: string) {
  for (const a of S.shapes) {   // arrows bound to the removed element keep their last position
    if (a.type !== 'arrow') continue;
    const e = arrowEnds(a);
    if (a.a?.id === id) { a.x1 = e.x1; a.y1 = e.y1; delete a.a; }
    if (a.b?.id === id) { a.x2 = e.x2; a.y2 = e.y2; delete a.b; }
  }
  S.shapes = S.shapes.filter(s => s.id !== id); if (selShape === id) selShape = null;
  renderShapes(); dirty();
}

export function requestRemoveShape(id?: string): void {
  const shape = S.shapes.find(s => s.id === (id ?? selShape));
  if (!shape) return;
  confirmBoardRemoval({ title: 'Delete shape?', message: shape.text || `Remove this ${shape.type} from the board.`, confirm: 'Delete shape' },
    () => S.shapes.includes(shape) && (id !== undefined || selShape === shape.id),
    () => removeShape(shape.id));
}
function bindTarget(x: number, y: number, except?: string): BoardNode | Shape | null {
  const n = nodeAt(x, y); if (n && n.id !== except) return n;
  for (let i = S.shapes.length - 1; i >= 0; i--) { const s = S.shapes[i]; if (s.type !== 'arrow' && s.id !== except && x >= s.x && x <= s.x + s.w && y >= s.y && y <= s.y + s.h) return s; }
  return null;
}
export function startShape(ev: PointerEvent) {
  const r = viewport.getBoundingClientRect(), p0 = s2w(ev.clientX - r.left, ev.clientY - r.top), pid = ev.pointerId;
  if (tool === 'text') { const s = addShape({ type: 'text', x: Math.round(p0.x), y: Math.round(p0.y - 14), text: '' }); setTool('select'); setTimeout(() => editShapeText(s), 0); return; }
  viewport.setPointerCapture(pid);
  const s = { id: uid('sh'), type: tool, color: inkColor, x: p0.x, y: p0.y, w: 1, h: 1 } as Shape; s.seed = hashSeed(s.id);
  if (tool === 'arrow') { Object.assign(s, { x1: p0.x, y1: p0.y, x2: p0.x, y2: p0.y }); const hit = bindTarget(p0.x, p0.y); if (hit) s.a = { id: hit.id, dx: p0.x - hit.x!, dy: p0.y - hit.y! }; }
  S.shapes.push(s);
  const mv = (e: PointerEvent) => {
    if (e.pointerId !== pid) return;
    const p = s2w(e.clientX - r.left, e.clientY - r.top);
    if (s.type === 'arrow') { s.x2 = p.x; s.y2 = p.y; }
    else { s.x = Math.min(p0.x, p.x); s.y = Math.min(p0.y, p.y); s.w = Math.abs(p.x - p0.x); s.h = Math.abs(p.y - p0.y); if (e.shiftKey) s.w = s.h = Math.max(s.w, s.h); }
    renderShapes();
  };
  const up = (e: PointerEvent) => {
    if (e.pointerId !== pid) return;
    viewport.removeEventListener('pointermove', mv); viewport.removeEventListener('pointerup', up);
    if (s.type === 'arrow') {
      if (Math.hypot(s.x2! - s.x1!, s.y2! - s.y1!) < 8) s.x2 = s.x1! + 120;
      const hit = bindTarget(s.x2!, s.y2!, s.a?.id); if (hit) s.b = { id: hit.id, dx: s.x2! - hit.x!, dy: s.y2! - hit.y! };
    } else if (s.w < 8 && s.h < 8) { s.w = 160; s.h = 90; s.x -= 80; s.y -= 45; }
    selShape = s.id; renderShapes(); setTool('select'); dirty();
  };
  viewport.addEventListener('pointermove', mv); viewport.addEventListener('pointerup', up);
}
export function editShapeText(s: Shape) {
  const ta = document.createElement('textarea'); ta.className = 'text-edit'; ta.setAttribute('aria-label', 'Shape label');
  ta.dataset.keymap = 'shape-label';
  const e = s.type === 'arrow' ? arrowEnds(s) : null;
  const wx = e ? (e.x1 + e.x2) / 2 - 90 : s.x!, wy = e ? (e.y1 + e.y2) / 2 - 24 : s.y!;
  const p = w2s(wx, wy), r = viewport.getBoundingClientRect(), z = cam().z;
  Object.assign(ta.style, { left: r.left + p.x + 'px', top: r.top + p.y + 'px', width: Math.max(180, (s.w || 180) * z) + 'px', height: Math.max(44, (s.type === 'text' ? s.h : Math.min(s.h || 60, 90)) * z) + 'px', fontSize: clamp(20 * z, 13, 32) + 'px' });
  ta.value = s.text || ''; document.body.append(ta); ta.focus(); ta.select();
  ta.addEventListener('blur', () => {
    ta.remove(); s.text = ta.value.trim();
    if (s.type === 'text') { if (!s.text) return removeShape(s.id); fitText(s); }
    renderShapes(); dirty();
  }, { once: true });
}

export function registerShapes(): void {
  const shapeId = { optional: 'string' } as const;
  viewCommands.register('wb-shape-edit-text', 'Edit the text of a shape', id => {
    const n = S.shapes.find(s => s.id === (id ?? selShape)); if (n) editShapeText(n);
  }, shapeId, () => !!selShape, 'canvas');
  viewCommands.register('wb-shape-remove', 'Request deletion of a shape', requestRemoveShape, shapeId, () => !!selShape, 'canvas');
  viewCommands.register('wb-shape-label-commit', 'Finish editing the shape label', () => {
    const text = document.activeElement;
    if (text instanceof HTMLTextAreaElement && text.matches('.text-edit')) text.blur();
  }, undefined, () => document.activeElement?.matches('.text-edit'));
  for (const key of ['ESC', 'C-RET', '<super-ret>']) viewCommands.bind('shape-label', key, 'wb-shape-label-commit');
  shapesSvg.addEventListener('pointerdown', (ev: PointerEvent) => {
    const g = (ev.target as Element).closest('.shape') as SVGElement | null; if (!g || tool !== 'select' || ev.button !== 0) return;
    ev.stopPropagation(); ev.preventDefault();
    const s = S.shapes.find(x => x.id === g.dataset.id); if (!s) return;
    selShape = s.id; renderShapes();
    const sx = ev.clientX, sy = ev.clientY, z = cam().z, o = { ...s }, resizing = (ev.target as SVGElement).dataset.handle;
    const mv = (e: PointerEvent) => {
      const dx = (e.clientX - sx) / z, dy = (e.clientY - sy) / z;
      if (resizing) { s.w = Math.max(20, o.w! + dx); s.h = Math.max(16, o.h! + dy); }
      else if (s.type === 'arrow') { if (!s.a) { s.x1 = o.x1! + dx; s.y1 = o.y1! + dy; } if (!s.b) { s.x2 = o.x2! + dx; s.y2 = o.y2! + dy; } }
      else { s.x = o.x! + dx; s.y = o.y! + dy; }
      renderShapes();
    };
    const up = () => { window.removeEventListener('pointermove', mv); window.removeEventListener('pointerup', up); dirty(); };
    window.addEventListener('pointermove', mv); window.addEventListener('pointerup', up);
  });
  shapesSvg.addEventListener('dblclick', (ev: MouseEvent) => {
    const g = (ev.target as Element).closest('.shape') as SVGElement | null; if (!g) return;
    ev.stopPropagation(); runCommand('wb-shape-edit-text', g.dataset.id);
  });
}
