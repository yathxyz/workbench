import { dirty } from '../board/persistence';
import { cam, s2w, w2s } from './camera';
import { hashSeed } from './edges';
import { renderInk } from './ink';
import { setTool } from './input';
import { stashed } from './layout';
import { ignoreRemoval, rememberRemoval } from './removal';
import { pickChip, SEL } from './selection';
import { clamp, svgEl, uid, V } from '../core/dom';
import { inkColor, S, shapesSvg, tool, viewport } from '../core/state';
import { nodeAt } from '../pages/address';
import { toast } from '../shell/chrome';
import { runCommand, viewCommands } from '../shell/view-commands';

// ------------------------------------------------------------------ sketch shapes (Excalidraw-style)
export const SHAPE_TOOLS = new Set(['rect', 'diamond', 'ellipse', 'arrow', 'text']);
export let rsShapes: import('roughjs/bin/svg').RoughSVG | null = null, selShape: string | null = null;
export function selectShape(value: typeof selShape): void { selShape = value; }
function anyById(id: string): BoardNode | Shape | null { return S.nodes[id] || S.shapes.find(s => s.id === id) || null; }
function nodeOwner(id: string): BoardNode | undefined { return S.nodes[id] || S.manual?.frames[id]; }
function bindingTarget(id: string): BoardNode | Shape | undefined { return anyById(id) ?? S.manual?.frames[id]; }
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
  const g = svgEl('g', { class: `shape c-${s.color}${selShape === s.id ? ' sel' : ''}${SEL.shapes.has(s.id) ? ' picked' : ''}` }); g.dataset.id = s.id;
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
// Keep ordered runs and their neighbours, not a copy of the list. An inverse does not replace later additions.
export function extractOrdered<T>(list: T[], remove: ReadonlySet<T>): (list: T[], allow?: (record: T) => boolean) => void {
  const runs: { at: number; before: T | undefined; after: T | undefined; items: T[] }[] = [];
  let kept = 0, i = 0;
  while (i < list.length) {
    const item = list[i];
    if (!remove.has(item)) { list[kept++] = item; i++; continue; }
    const at = i, items = [item];
    while (++i < list.length && remove.has(list[i])) items.push(list[i]);
    runs.push({ at, before: list[kept - 1], after: list[i], items });
  }
  list.length = kept;
  return (list, allow) => {
    for (const { at, before, after, items } of runs) {
      const next = after === undefined ? -1 : list.indexOf(after);
      const prev = next < 0 && before !== undefined ? list.indexOf(before) : -1;
      const back = allow ? items.filter(allow) : items;
      list.splice(next >= 0 ? next : prev >= 0 ? prev + 1 : at, 0, ...back);
    }
  };
}

// Leave each detached end at its live position. Undo must not clobber another edit to that end.
type AllowBinding = (id: string) => boolean;
export function detachArrowEnds(ids: ReadonlySet<string>, removedShapes?: ReadonlySet<Shape>): (allow?: AllowBinding) => void {
  const restore: ((allow?: AllowBinding) => void)[] = [];
  for (const a of S.shapes) {
    if (a.type !== 'arrow' || removedShapes?.has(a)) continue;
    const { a: start, b: end, x1, y1, x2, y2 } = a;
    const head = start && ids.has(start.id) ? start : null, tail = end && ids.has(end.id) ? end : null;
    if (!(head || tail)) continue;
    const headTarget = head && bindingTarget(head.id), tailTarget = tail && bindingTarget(tail.id);
    const ends = arrowEnds(a);
    if (head) {
      restore.push(allow => {
        if (headTarget && bindingTarget(head.id) === headTarget && a.a === undefined && a.x1 === ends.x1 && a.y1 === ends.y1 && S.shapes.includes(a) && allow?.(head.id) !== false) Object.assign(a, { a: head, x1, y1 });
      });
      a.x1 = ends.x1; a.y1 = ends.y1; delete a.a;
    }
    if (tail) {
      restore.push(allow => {
        if (tailTarget && bindingTarget(tail.id) === tailTarget && a.b === undefined && a.x2 === ends.x2 && a.y2 === ends.y2 && S.shapes.includes(a) && allow?.(tail.id) !== false) Object.assign(a, { b: tail, x2, y2 });
      });
      a.x2 = ends.x2; a.y2 = ends.y2; delete a.b;
    }
  }
  return allow => { for (const putBack of restore) putBack(allow); };
}

function captureBindings(sh: Shape): (() => void) | undefined {
  if (sh.type !== 'arrow' || !(sh.a || sh.b)) return;
  const { a, b } = sh, head = a && bindingTarget(a.id), tail = b && bindingTarget(b.id);
  const { x1, y1, x2, y2 } = arrowEnds(sh);
  return () => {
    if (a && (!head || bindingTarget(a.id) !== head)) { delete sh.a; sh.x1 = x1; sh.y1 = y1; }
    if (b && (!tail || bindingTarget(b.id) !== tail)) { delete sh.b; sh.x2 = x2; sh.y2 = y2; }
  };
}

export type GeometryRemoval = { remove: (strokes: Stroke[], shapes: Shape[]) => void; restore: () => void };

// An eraser can remove several batches. Reverse them before painting, so an arrow erased after its anchor is rebound too.
export function geometryRemoval(): GeometryRemoval {
  const batches: ((claim: (id: string) => boolean, bindings: (() => void)[]) => void)[] = [], touched = new Set<string | null>();
  let drewShapes = false;
  const remove = (strokes: Stroke[], shapes: Shape[]) => {
    if (strokes.length) {
      const reinsert = extractOrdered(S.strokes, new Set(strokes)), owners = new Map<string | null, BoardNode | undefined>();
      let anchors: Map<Stroke, PageAnchor> | undefined;
      for (const st of strokes) {
        const owner = st.owner ? nodeOwner(st.owner) : undefined;
        owners.set(st.owner, owner); SEL.strokes.delete(st.id);
        if (st.aid && owner?.kind === 'buffer' && !owner.buf) {
          const anchor = owner.anchors?.find(a => a.id === st.aid);
          if (anchor) (anchors ??= new Map()).set(st, anchor);
        }
      }
      for (const owner of owners.keys()) { touched.add(owner); renderInk(owner); }
      batches.push(claim => reinsert(S.strokes, st => {
        const owner = owners.get(st.owner);
        if (st.owner && (!owner || nodeOwner(st.owner) !== owner) || !claim(st.id)) return false;
        // A save may prune an unlabelled read-only anchor while its last stroke is absent.
        const a = anchors?.get(st);
        if (a && owner?.kind === 'buffer' && !owner.buf && !owner.anchors?.some(x => x.id === a.id)) (owner.anchors ??= []).push(a);
        return true;
      }));
    }
    if (shapes.length) {
      const removed = new Set(shapes), ids = new Set<string>();
      for (const sh of shapes) ids.add(sh.id);
      const rebind = detachArrowEnds(ids, removed);
      const captured = new Map(shapes.map(sh => [sh, { owner: sh.in ? nodeOwner(sh.in) : undefined, validate: captureBindings(sh) }] as const));
      const reinsert = extractOrdered(S.shapes, removed);
      for (const sh of shapes) { SEL.shapes.delete(sh.id); if (selShape === sh.id) selShape = null; }
      renderShapes(); drewShapes = true;
      batches.push((claim, bindings) => {
        reinsert(S.shapes, sh => {
          if (!claim(sh.id)) return false;
          const { owner, validate } = captured.get(sh)!;
          if (sh.in && (!owner || nodeOwner(sh.in) !== owner)) delete sh.in;
          if (validate) bindings.push(validate);
          return true;
        });
        bindings.push(rebind);
      });
    }
    if (strokes.length || shapes.length) pickChip();
  };
  const restore = () => {
    const occupied = new Set<string>(), bindings: (() => void)[] = [];
    for (const sh of S.shapes) occupied.add(sh.id);
    for (const st of S.strokes) occupied.add(st.id);
    const claim = (id: string) => {
      if (occupied.has(id) || nodeOwner(id)) return false;
      occupied.add(id);
      return true;
    };
    for (let i = batches.length - 1; i >= 0; i--) batches[i](claim, bindings);
    for (const bind of bindings) bind();
    for (const owner of touched) renderInk(owner);
    if (drewShapes) renderShapes();
  };
  return { remove, restore };
}

export function removeGeometry(strokes: Stroke[], shapes: Shape[]): () => void {
  const tx = geometryRemoval(); tx.remove(strokes, shapes); return tx.restore;
}

export function requestRemoveShape(id?: string): void {
  if (ignoreRemoval()) return;
  const shape = S.shapes.find(s => s.id === (id ?? selShape));
  if (!shape) return;
  rememberRemoval('shape', removeGeometry([], [shape]));
  toast('Removed shape. Undo brings it back.');
}
function bindTarget(x: number, y: number, except?: string): BoardNode | Shape | null {
  const n = nodeAt(x, y); if (n && n.id !== except) return n;
  for (let i = S.shapes.length - 1; i >= 0; i--) { const s = S.shapes[i]; if (s.type !== 'arrow' && s.id !== except && x >= s.x && x <= s.x + s.w && y >= s.y && y <= s.y + s.h) return s; }
  return null;
}
// Taking another device's board puts new records in S.shapes, so a gesture finds its shape there each time.
const shapeNow = (id: string) => S.shapes.find(s => s.id === id);
export function startShape(ev: PointerEvent) {
  const r = viewport.getBoundingClientRect(), p0 = s2w(ev.clientX - r.left, ev.clientY - r.top), pid = ev.pointerId;
  if (tool === 'text') { const s = addShape({ type: 'text', x: Math.round(p0.x), y: Math.round(p0.y - 14), text: '' }); setTool('select'); setTimeout(() => editShapeText(s), 0); return; }
  viewport.setPointerCapture(pid);
  const s = { id: uid('sh'), type: tool, color: inkColor, x: p0.x, y: p0.y, w: 1, h: 1 } as Shape; s.seed = hashSeed(s.id);
  if (tool === 'arrow') { Object.assign(s, { x1: p0.x, y1: p0.y, x2: p0.x, y2: p0.y }); const hit = bindTarget(p0.x, p0.y); if (hit) s.a = { id: hit.id, dx: p0.x - hit.x!, dy: p0.y - hit.y! }; }
  const place = () => S.shapes.findIndex(x => x.id === s.id);
  const hold = () => { const at = place(); if (at < 0) S.shapes.push(s); else S.shapes[at] = s; };
  hold();
  const mv = (e: PointerEvent) => {
    if (e.pointerId !== pid) return;
    hold();
    const p = s2w(e.clientX - r.left, e.clientY - r.top);
    if (s.type === 'arrow') { s.x2 = p.x; s.y2 = p.y; }
    else { s.x = Math.min(p0.x, p.x); s.y = Math.min(p0.y, p.y); s.w = Math.abs(p.x - p0.x); s.h = Math.abs(p.y - p0.y); if (e.shiftKey) s.w = s.h = Math.max(s.w, s.h); }
    renderShapes();
  };
  const off = () => {
    viewport.removeEventListener('pointermove', mv); viewport.removeEventListener('pointerup', up);
    viewport.removeEventListener('pointercancel', cancel); viewport.removeEventListener('lostpointercapture', cancel);
  };
  const cancel = (e: PointerEvent) => {
    if (e.pointerId !== pid) return;
    off(); const at = place(); if (at >= 0) S.shapes.splice(at, 1);
    renderShapes(); dirty();   // a save in between can have taken it along
  };
  const up = (e: PointerEvent) => {
    if (e.pointerId !== pid) return;
    off(); hold();
    if (s.type === 'arrow') {
      if (Math.hypot(s.x2! - s.x1!, s.y2! - s.y1!) < 8) s.x2 = s.x1! + 120;
      const hit = bindTarget(s.x2!, s.y2!, s.a?.id); if (hit) s.b = { id: hit.id, dx: s.x2! - hit.x!, dy: s.y2! - hit.y! };
    } else if (s.w < 8 && s.h < 8) { s.w = 160; s.h = 90; s.x -= 80; s.y -= 45; }
    selShape = s.id; renderShapes(); setTool('select'); dirty();
  };
  viewport.addEventListener('pointermove', mv); viewport.addEventListener('pointerup', up);
  viewport.addEventListener('pointercancel', cancel); viewport.addEventListener('lostpointercapture', cancel);
}
// A label is open with words that are not on the board.
export function labelUnsaved(): boolean {
  const ta = document.querySelector<HTMLTextAreaElement>('textarea.text-edit');
  if (!ta || ta.value.trim() === ta.defaultValue.trim()) return false;
  return ta.value.trim() !== (shapeNow(ta.dataset.shape!)?.text || '').trim();   // another device can have written the same
}
export function editShapeText(s: Shape) {
  const ta = document.createElement('textarea'); ta.className = 'text-edit'; ta.setAttribute('aria-label', 'Shape label');
  ta.dataset.keymap = 'shape-label'; ta.dataset.shape = s.id;
  const e = s.type === 'arrow' ? arrowEnds(s) : null;
  const wx = e ? (e.x1 + e.x2) / 2 - 90 : s.x!, wy = e ? (e.y1 + e.y2) / 2 - 24 : s.y!;
  const p = w2s(wx, wy), r = viewport.getBoundingClientRect(), z = cam().z;
  Object.assign(ta.style, { left: r.left + p.x + 'px', top: r.top + p.y + 'px', width: Math.max(180, (s.w || 180) * z) + 'px', height: Math.max(44, (s.type === 'text' ? s.h : Math.min(s.h || 60, 90)) * z) + 'px', fontSize: clamp(20 * z, 13, 32) + 'px' });
  ta.defaultValue = s.text || ''; document.body.append(ta); ta.focus(); ta.select();
  ta.addEventListener('blur', () => {
    ta.remove();
    const text = ta.value.trim(), was = ta.defaultValue.trim(), now = shapeNow(s.id);
    if (!now) { if (text && text !== was) toast('The shape is gone from the board. Its text was: ' + text, 15000); return; }
    if (text === was && (text || now.text || now.type !== 'text')) return;   // nothing typed: the label can be another device's by now
    const theirs = (now.text || '').trim(), clash = theirs !== was && theirs !== text && 'Another device changed this label too. Its text was: ' + (theirs || '(none)');
    if (now.type === 'text' && !text) {
      if (now.text) requestRemoveShape(now.id); else { removeGeometry([], [now]); dirty(); }   // cancel an unfinished label
      if (clash) toast(clash + '. Undo brings it back.', 15000);
      return;
    }
    if (clash) toast(clash, 15000);
    now.text = text; if (now.type === 'text') fitText(now);
    renderShapes(); dirty();
  }, { once: true });
}

export function registerShapes(): void {
  const shapeId = { optional: 'string' } as const;
  viewCommands.register('wb-shape-edit-text', 'Edit the text of a shape', id => {
    const n = S.shapes.find(s => s.id === (id ?? selShape)); if (n) editShapeText(n);
  }, shapeId, () => !!selShape, 'canvas');
  viewCommands.register('wb-shape-remove', 'Remove a shape', requestRemoveShape, shapeId, () => !!selShape, 'canvas');
  viewCommands.register('wb-shape-label-commit', 'Finish editing the shape label', () => {
    const text = document.activeElement;
    if (text instanceof HTMLTextAreaElement && text.matches('.text-edit')) text.blur();
  }, undefined, () => document.activeElement?.matches('.text-edit'));
  for (const key of ['ESC', 'C-RET', '<super-ret>']) viewCommands.bind('shape-label', key, 'wb-shape-label-commit');
  shapesSvg.addEventListener('pointerdown', (ev: PointerEvent) => {
    const g = (ev.target as Element).closest('.shape') as SVGElement | null; if (!g || tool !== 'select' || ev.button !== 0) return;
    ev.stopPropagation(); ev.preventDefault();
    const s = shapeNow(g.dataset.id!); if (!s) return;
    // The pressed element stays in place until the pointer moves: a new one would take the click and the double click.
    selShape = s.id; for (const e of shapesSvg.children) e.classList.toggle('sel', e === g);
    const pid = ev.pointerId, sx = ev.clientX, sy = ev.clientY, z = cam().z, o = { ...s }, resizing = (ev.target as SVGElement).dataset.handle;
    let to: { dx: number; dy: number } | null = null;
    const put = () => {
      const s = shapeNow(o.id); if (!to || !s) return;
      const { dx, dy } = to;
      if (resizing) { s.w = Math.max(20, o.w! + dx); s.h = Math.max(16, o.h! + dy); }
      else if (s.type === 'arrow') { if (!s.a && !o.a) { s.x1 = o.x1! + dx; s.y1 = o.y1! + dy; } if (!s.b && !o.b) { s.x2 = o.x2! + dx; s.y2 = o.y2! + dy; } }
      else { s.x = o.x! + dx; s.y = o.y! + dy; }
      renderShapes();
    };
    const mv = (e: PointerEvent) => {
      if (e.pointerId !== pid) return;
      if (!to && Math.hypot(e.clientX - sx, e.clientY - sy) < 3) return;   // a hand that is not quite still
      to = { dx: (e.clientX - sx) / z, dy: (e.clientY - sy) / z }; put();
    };
    const up = (e: PointerEvent) => {
      if (e.pointerId !== pid) return;
      window.removeEventListener('pointermove', mv); window.removeEventListener('pointerup', up); window.removeEventListener('pointercancel', up);
      if (to && e.type === 'pointercancel') to = { dx: 0, dy: 0 };   // the browser took the pointer: back to where it was
      put(); dirty();
    };
    window.addEventListener('pointermove', mv); window.addEventListener('pointerup', up); window.addEventListener('pointercancel', up);
  });
  shapesSvg.addEventListener('dblclick', (ev: MouseEvent) => {
    const g = (ev.target as Element).closest('.shape') as SVGElement | null; if (!g) return;
    ev.stopPropagation(); runCommand('wb-shape-edit-text', g.dataset.id);
  });
}
