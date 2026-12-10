import { boardChanged, boardWriteHeaders, SAVE, saveT } from '../board/persistence';
import { INFO } from '../board/rpc';
import { anim, animateTo, applyCam, cam, camStop, camTarget, GLIDE, LOD, lodSettle, pushHistory, s2w, WHEEL, zoomAt } from './camera';
import { activate, deactivate, rename } from './cards';
import { startInk } from './ink';
import { LABEL_H, stashed } from './layout';
import { addNode, captureSessionCleanup, newAt } from './nodes';
import { marquee, pickClear, pickToggle, PICKED, removeUndo, REMOVE_UNDO, SEL, sketchFromSelection } from './selection';
import { renderShapes, selectShape, selShape, SHAPE_TOOLS, startShape } from './shapes';
import { newSketch, newWeb } from '../cards/create';
import { $, $$, clamp, clipboardHeld, MOTION, reduceMotion, store } from '../core/dom';
import { clean, live, nodeList, penSeen, S, setBoard, setInkColor, setPenSeen, setToolName, tool, viewport,
  world } from '../core/state';
import { focusEnd, openToday } from '../pages/links';
import { pageSetText } from '../pages/text-doc';
import { FOCUS } from '../places/focus';
import { WS, wsLeave } from '../places/workspace';
import { toast } from '../shell/chrome';
import { nativeConfirm } from '../shell/confirm';
import { askName, onCanvas, openPicker } from '../shell/palette';
import { runCommand, viewCommands } from '../shell/view-commands';
import { meshClose } from '../views/agents';
import { setView, VIEW } from '../views/switch';

// ------------------------------------------------------------------ viewport input: ink, pan, pinch, wheel
// Touch: two fingers move the camera wherever they land, over cards too (the pinch zooms, both fingers pan); one
// finger keeps its meaning (bare canvas pans, a card scrolls or drags its own content). The second finger takes the
// camera only when the first holds nothing: a finger that drags a card, a handle or ink keeps it. A one-finger pan
// glides on after the lift.
const TOUCH = new Map<number, BoardPoint>(), CAPTURED = new Map<number, EventTarget | null>();   // every finger on the canvas → { x, y }; pointer → the element holding it
const holdTouch = (e: TouchEvent) => { if (pinch && e.touches.length > 1) { e.preventDefault(); e.stopPropagation(); } };   // no card scrolls under a pinch
// A double tap with one finger (the recommended answer to F-A26's open question): on bare canvas it zooms in 2× about the
// finger, on a folder's own area it fits the folder. A touch never makes a page by double tap; "New page here" is the
// long-press menu's (F-A34). A tap: down and up within 300 ms and 12 px; the second within 350 ms and 30 px of the first.
export const TAP = { id: -1, down: 0, x0: 0, y0: 0, on: null as Element | null, t: -1e9, x: 0, y: 0, touchAt: -1e9 };
const tapGround = (t: Element | null): boolean => !!t && (t === viewport || t === world || t.classList.contains('fgrid') || t.classList.contains('frame'));
function doubleTap(t: Element, sx: number, sy: number) {
  const f = t.classList.contains('frame') ? S.nodes[(t as HTMLElement).dataset.id!] : null;
  pushHistory();
  if (f) { activate(f.id); return animateTo(camTarget(f.x, f.y - LABEL_H, f.w, f.h + LABEL_H, 1)); }
  const r = viewport.getBoundingClientRect(), x = sx - r.left, y = sy - r.top, w = s2w(x, y), z = clamp(cam().z * 2, 0.08, 3);
  animateTo({ z, x: w.x - x / z, y: w.y - y / z });
}
function glide(ev: PointerEvent) {   // the pan's speed over its last 100 ms carries on and decays (time constant 325 ms)
  const tr = GLIDE.trail.filter(([t]) => ev.timeStamp - t < 100); GLIDE.trail = [];
  if (reduceMotion || ev.type !== 'pointerup' || tr.length < 2 || ev.timeStamp - tr[tr.length - 1][0] > 50) return;   // a finger that rested before the lift stays
  const [t0, x0, y0] = tr[0], [t1, x1, y1] = tr[tr.length - 1], dt = Math.max(8, t1 - t0);
  let vx = (x1 - x0) / dt, vy = (y1 - y0) / dt, last = performance.now();
  if (Math.hypot(vx, vy) < 0.25) return;   // px/ms: a slow lift stops where it is
  const step = (now: number) => {
    const d = Math.min(48, now - last), f = Math.exp(-d / 325); last = now;
    cam().x -= vx * d / cam().z; cam().y -= vy * d / cam().z; vx *= f; vy *= f; applyCam();
    GLIDE.raf = Math.hypot(vx, vy) > 0.02 ? requestAnimationFrame(step) : 0;
    if (!GLIDE.raf) lodSettle();
  };
  GLIDE.raf = requestAnimationFrame(step);
}
const isChrome = (t: EventTarget | null) => (t as Element).closest('.hdr button, .hdr .tags span, .port, .rs, .flabel, .elabel, .deck');
// middle-drag and Alt-drag pan from anywhere, also over a terminal or editor body, and never paste (Linux primary selection)
const MID = { at: -Infinity };   // not 0: performance.now() starts at 0, and a paste in the first 600 ms was swallowed
// F-A31: a pen's barrel button (middle or right; the eraser end is button 5) pans like the middle button, hovering or
// touching, and never inks. A stroke that gains a barrel button becomes a pan and drops its ink. A tip that lands
// within 250 ms and 24 px of where a pen pan ended carries the pan on: a driver that splits barrel and tip leaves no dot.
export const PEN = { at: -Infinity, end: -Infinity, x: 0, y: 0 };
export const barrel = (ev: PointerEvent) => ev.pointerType === 'pen' && !(ev.buttons & 32) && (ev.button === 1 || ev.button === 2 || (ev.buttons & 6) !== 0);
const penResume = (ev: PointerEvent) => ev.pointerType === 'pen' && ev.button === 0 && performance.now() - PEN.end < 250 && Math.hypot(ev.clientX - PEN.x, ev.clientY - PEN.y) < 24;
const panGrab = (ev: PointerEvent) => !FOCUS.cur && ev.pointerType !== 'touch' && (ev.button === 1 || barrel(ev) || penResume(ev) || (ev.button === 0 && ev.altKey && !ev.ctrlKey && !ev.metaKey));
export function grabPan(ev: PointerEvent) {   // this pointer, already captured or about to be, moves the camera until it lifts
  MID.at = performance.now(); camStop(); GLIDE.ok = false;
  if (ev.pointerType === 'pen') PEN.at = MID.at;
  try { viewport.setPointerCapture(ev.pointerId); } catch {}
  pointers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY }); viewport.classList.add('panning');
}

export const pointers = new Map<number, { x: number; y: number; x0?: number; y0?: number }>();
export let space = false, pinch: { d: number; mx: number; my: number } | null = null;
export function setSpaceHeld(value: typeof space): void { space = value; }
export function clearPinch(): void { pinch = null; }
function startPinch() { const [a, b] = [...pointers.values()]; pinch = { d: Math.hypot(a.x - b.x, a.y - b.y), mx: (a.x + b.x) / 2, my: (a.y + b.y) / 2 }; GLIDE.ok = false; }
function pinchStep() {
  if (pointers.size !== 2 || !pinch) return;
  const [a, b] = [...pointers.values()], d = Math.hypot(a.x - b.x, a.y - b.y), mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
  if (!d) return; // coincident contacts have no scale or usable midpoint
  if (pinch.d) {
    cam().x -= (mx - pinch.mx) / cam().z; cam().y -= (my - pinch.my) / cam().z;
    zoomAt(mx, my, d / pinch.d);
  }
  pinch = { d, mx, my };
}
const endPan = (ev: PointerEvent) => {
  if (!pointers.delete(ev.pointerId)) return; pinch = null; if (FTOUCH.ports.size) framePinchSay();
  if (ev.pointerType === 'pen') { PEN.at = PEN.end = performance.now(); PEN.x = ev.clientX; PEN.y = ev.clientY; }   // F-A31: for penResume
  if (!pointers.size) { viewport.classList.remove('panning'); if (GLIDE.ok) glide(ev); GLIDE.ok = false; lodSettle(); }
};
// Fingers inside an artifact frame (bridge.js {t:'touch'}): the frame keeps its touches, so it reports them. Each is a
// pointer with an id of its own below zero, in TOUCH as a canvas finger is. Two in one frame pinch the camera; one in a
// frame and one on the canvas pinch too (the canvas finger's pointerdown finds the frame's in TOUCH). While the board
// pinches with a frame's finger, that page scrolls nothing ({t:'pinch'}). Web cards are other origins and cannot report.
export const FTOUCH = { ids: new Map<string, number>(), next: -1000, ports: new Map<number, MessagePort>() };
export function frameTouch(n: BoardNode, L: LiveEntry, port: MessagePort, m: Extract<ArtPageMsg, { t: 'touch' }>) {
  const f = L.frame as HTMLIFrameElement | undefined; if (!f?.isConnected || !Array.isArray(m.touches)) return;
  const r = f.getBoundingClientRect(), k = f.clientWidth ? r.width / f.clientWidth : 1, pre = n.id + ':', now = new Map<number, BoardPoint>();
  for (const t of m.touches.slice(0, 5)) {
    if (!Number.isFinite(t?.x) || !Number.isFinite(t?.y)) continue;
    let id = FTOUCH.ids.get(pre + t.id); if (id === undefined) { id = FTOUCH.next--; FTOUCH.ids.set(pre + t.id, id); FTOUCH.ports.set(id, port); }
    now.set(id, { x: r.left + t.x * k, y: r.top + t.y * k });
  }
  for (const [key, id] of FTOUCH.ids) if (key.startsWith(pre) && !now.has(id)) {   // a finger lifted
    FTOUCH.ids.delete(key); FTOUCH.ports.delete(id); TOUCH.delete(id);
    if (pointers.delete(id)) { pinch = null; framePinchSay(); if (!pointers.size) { viewport.classList.remove('panning'); lodSettle(); } }
  }
  if (m.phase === 'start') camStop();
  for (const [id, q] of now) { TOUCH.set(id, q); const p = pointers.get(id); if (p) { p.x = q.x; p.y = q.y; } }
  viewport.classList.toggle('touching', TOUCH.size > 0);
  if (m.phase === 'start' && !FOCUS.cur && !pointers.size && now.size >= 2) {   // two fingers in this frame: a pinch
    for (const [id, q] of [...now].slice(0, 2)) pointers.set(id, { x: q.x, y: q.y });
    startPinch(); viewport.classList.add('panning'); framePinchSay();
  }
  pinchStep();
}
// A frame that goes away takes its fingers with it.
export function frameTouchDrop(nodeId: string) {
  for (const [key, id] of FTOUCH.ids) if (key.startsWith(nodeId + ':')) { FTOUCH.ids.delete(key); FTOUCH.ports.delete(id); TOUCH.delete(id); if (pointers.delete(id)) pinch = null; }
  if (!TOUCH.size) viewport.classList.remove('touching');
  if (!pointers.size) viewport.classList.remove('panning');
}
// The frames whose fingers the pinch holds hear {t:'pinch', on:true}; the others, and all of them after it, on:false.
function framePinchSay() {
  const on = new Set([...pointers.keys()].filter(id => id < 0 && pinch).map(id => FTOUCH.ports.get(id)));
  for (const p of new Set(FTOUCH.ports.values())) try { p.postMessage({ t: 'pinch', on: on.has(p) }); } catch {}
}
function wheelZoom(sx: number, sy: number, z: number) {
  WHEEL.z = clamp(z, 0.08, 3); WHEEL.x = sx; WHEEL.y = sy;
  if (reduceMotion) return zoomAt(sx, sy, WHEEL.z / cam().z);
  const z0 = cam().z, t0 = performance.now();
  const step = (now: number) => {
    const k = clamp((now - t0) / MOTION.fast, 0, 1), e = 1 - Math.pow(1 - k, 3);
    zoomAt(WHEEL.x, WHEEL.y, z0 * Math.pow(WHEEL.z / z0, e) / cam().z);
    WHEEL.raf = k < 1 ? requestAnimationFrame(step) : 0;
    if (!WHEEL.raf) lodSettle();
  };
  WHEEL.raf = requestAnimationFrame(step);
}

// ------------------------------------------------------------------ toolbar
export function setTool(t: string) {
  setToolName(t);
  $$('[data-tool]').forEach(b => b.classList.toggle('on', b.dataset.tool === t));
  viewport.classList.toggle('tool-pen', t === 'pen'); viewport.classList.toggle('tool-erase', t === 'erase'); viewport.classList.toggle('tool-shape', SHAPE_TOOLS.has(t)); viewport.classList.toggle('tool-area', t === 'area');
}
// The server's shells (/api/info.shells); the default is the last one picked on this device, else the server's default.
const SHELL_KEY = 'wb-shell';
export function shellDefault(): string | undefined { const sh = INFO?.shells || [], last = store.get(SHELL_KEY); return sh.includes(last!) ? last! : INFO?.defaultShell; }
export function pickShell(then: (shell?: string) => unknown) {
  const sh = INFO?.shells || [];
  if (sh.length < 2) return then(sh[0]);
  const d = shellDefault(), order = sh.includes(d!) ? [d!, ...sh.filter(x => x !== d)] : sh;
  openPicker('Shell', order.map(x => ({ k: 'shell', l: x, s: x === INFO!.defaultShell ? 'default' : '', run: () => { store.set(SHELL_KEY, x); then(x); } })));
}
export function newPage() { const n = newAt('buffer', { text: '# untitled\n\n- ' }); pageSetText(n, `# ${n.name}\n\n- `); }

export function registerInput(): void {
  viewport.addEventListener('gotpointercapture', e => CAPTURED.set(e.pointerId, e.target), true);
  viewport.addEventListener('lostpointercapture', e => { if (CAPTURED.get(e.pointerId) === e.target) CAPTURED.delete(e.pointerId); }, true);
  for (const t of ['pointerup', 'pointercancel'] as const) window.addEventListener(t, e => {
    if (e.pointerType === 'touch') TAP.touchAt = performance.now();
    if (e.pointerId === TAP.id) {
      TAP.id = -1;
      if (e.type === 'pointerup' && e.timeStamp - TAP.down < 300 && Math.hypot(e.clientX - TAP.x0, e.clientY - TAP.y0) < 12) {
        if (e.timeStamp - TAP.t < 350 && Math.hypot(e.clientX - TAP.x, e.clientY - TAP.y) < 30) { TAP.t = -1e9; doubleTap(TAP.on!, e.clientX, e.clientY); }
        else { TAP.t = e.timeStamp; TAP.x = e.clientX; TAP.y = e.clientY; }
      } else TAP.t = -1e9;
    }
    if (!TOUCH.delete(e.pointerId) || TOUCH.size) return;
    viewport.classList.remove('touching');
    viewport.removeEventListener('touchmove', holdTouch, { capture: true });
  }, true);
  viewport.addEventListener('pointerdown', ev => {
    if (ev.pointerType !== 'touch') return;
    camStop();   // a finger down stops a flight or a glide
    TOUCH.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
    if (TOUCH.size === 1 && !FOCUS.cur && tapGround(ev.target as Element)) Object.assign(TAP, { id: ev.pointerId, down: ev.timeStamp, x0: ev.clientX, y0: ev.clientY, on: ev.target });
    else { TAP.id = -1; TAP.t = -1e9; }   // a second finger is a pinch, not a tap
    viewport.classList.add('touching');   // a web or artifact card's frame would keep the second finger to itself
    if (FOCUS.cur || TOUCH.size !== 2) return;
    const first = [...TOUCH.keys()].find(id => id !== ev.pointerId);
    if (CAPTURED.has(first!) && !pointers.has(first!)) return;
    ev.preventDefault(); ev.stopImmediatePropagation();
    viewport.addEventListener('touchmove', holdTouch, { capture: true, passive: false });
    for (const [id, q] of TOUCH) { if (!pointers.has(id)) pointers.set(id, { x: q.x, y: q.y }); try { viewport.setPointerCapture(id); } catch {} }
    startPinch(); viewport.classList.add('panning'); framePinchSay();
  }, true);
  viewport.addEventListener('pointermove', ev => { const q = TOUCH.get(ev.pointerId); if (q) { q.x = ev.clientX; q.y = ev.clientY; } }, true);
  viewport.addEventListener('pointerdown', ev => {
    if (!panGrab(ev)) return;
    ev.preventDefault(); ev.stopPropagation(); grabPan(ev);
  }, true);
  for (const t of ['mousedown', 'mouseup', 'auxclick', 'click'] as const) viewport.addEventListener(t, ev => { if (ev.button === 1) { ev.preventDefault(); ev.stopPropagation(); MID.at = performance.now(); } }, true);
  viewport.addEventListener('contextmenu', ev => { if (performance.now() - PEN.at < 600) ev.preventDefault(); }, true);   // a right-button barrel opens no menu
  window.addEventListener('paste', ev => { if (performance.now() - MID.at < 600 && !clipboardHeld()) { ev.preventDefault(); ev.stopPropagation(); } }, true);
  viewport.addEventListener('pointerdown', ev => {
    if (pointers.has(ev.pointerId) || barrel(ev)) return;   // the pan above holds it: a barrel never inks
    const pen = ev.pointerType === 'pen';
    if (pen) setPenSeen(true);
    if (pen && ev.button === 2) return;   // the barrel button is a right-click: the menu, not ink
    const eraserButton = pen && (ev.button === 5 || (ev.buttons & 32));
    const drawTool = tool === 'pen' || tool === 'erase';
    const onNode = (ev.target as Element).closest('.node');
    if (WS.cur && ev.button === 0 && (ev.target as Element).closest('.outside')) {   // a dimmed item outside the workspace is the way out: click it to leave and go there
      ev.preventDefault(); ev.stopPropagation();
      const o = (ev.target as Element).closest<HTMLElement>('.outside')!, n = S.nodes[o.dataset.id!]; wsLeave();
      if (n) { activate(n.id); animateTo(camTarget(n.x, n.kind === 'frame' ? n.y - LABEL_H : n.y, n.w, n.h + (n.kind === 'frame' ? LABEL_H : 0), 1)); }
      return;
    }
    if (tool === 'area' && ev.button === 0 && !eraserButton && !isChrome(ev.target)) { ev.preventDefault(); ev.stopPropagation(); marquee(ev); return; }   // the rectangle wins over cards and the pen
    let draw: boolean | number = false;
    if (pen) draw = drawTool || eraserButton || (!onNode && !isChrome(ev.target));
    else if (drawTool && ev.button === 0) draw = ev.pointerType === 'mouse' || (ev.pointerType === 'touch' && !penSeen);
    if (draw && !isChrome(ev.target)) {
      ev.preventDefault(); ev.stopPropagation();
      startInk(ev, eraserButton || tool === 'erase');
    } else if (SHAPE_TOOLS.has(tool) && ev.button === 0 && !isChrome(ev.target) && (tool === 'arrow' || !onNode)) {
      ev.preventDefault(); ev.stopPropagation();
      startShape(ev);
    }
  }, true);
  viewport.addEventListener('pointerdown', ev => {
    const bg = ev.target === viewport || ev.target === world || (ev.target as Element).classList.contains('fgrid') || (ev.target as Element).classList.contains('frame');
    if (FOCUS.cur) return;
    if (pointers.has(ev.pointerId)) return;  // already grabbed by the middle/Alt pan above
    if (!(ev.button === 1 || space || (bg && (ev.button === 0 || ev.pointerType === 'touch')))) return;
    ev.preventDefault();
    if (bg && ev.button === 0 && ev.shiftKey && !space) { marquee(ev); return; }
    if (bg && ev.button === 0 && PICKED.size) pickClear();
    if (bg && ev.button === 0) deactivate();
    if (bg && selShape) { selectShape(null); renderShapes(); }
    camStop();
    viewport.setPointerCapture(ev.pointerId);
    pointers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY, x0: ev.clientX, y0: ev.clientY });
    viewport.classList.add('panning');
    if (pointers.size === 1) { GLIDE.ok = ev.pointerType === 'touch'; GLIDE.trail = []; }
    if (pointers.size === 2) startPinch();
  });
  viewport.addEventListener('pointermove', ev => {
    const p = pointers.get(ev.pointerId); if (!p) return;
    if (pointers.size === 1) {
      cam().x -= (ev.clientX - p.x) / cam().z; cam().y -= (ev.clientY - p.y) / cam().z; applyCam();
      if (GLIDE.ok) GLIDE.trail.push([ev.timeStamp, ev.clientX, ev.clientY]);
    }
    p.x = ev.clientX; p.y = ev.clientY;
    pinchStep();
  });
  LOD.busy = () => !!(anim || GLIDE.raf || WHEEL.raf || pinch || pointers.size || performance.now() - WHEEL.at < 150);
  viewport.addEventListener('pointerup', endPan);
  viewport.addEventListener('pointercancel', endPan);
  viewport.addEventListener('wheel', e => {
    if (FOCUS.cur) return;
    const inBody = (e.target as Element).closest('.node.active .body');
    if (inBody && !e.ctrlKey && !e.metaKey) return;
    e.preventDefault();
    const easing = WHEEL.raf ? WHEEL.z : 0;   // the target of a notch still easing
    camStop(); WHEEL.at = performance.now();
    clearTimeout(WHEEL.restT); WHEEL.restT = setTimeout(lodSettle, 160);   // the far-zoom swap runs once the wheel rests
    if (e.ctrlKey || e.metaKey) {
      const f = Math.exp(-e.deltaY * (e.deltaMode ? 0.05 : 0.0025) * (e.ctrlKey && !e.metaKey && Math.abs(e.deltaY) < 50 ? 4 : 1));
      if (e.deltaMode || Math.abs(e.deltaY) >= 50) wheelZoom(e.clientX, e.clientY, (easing || cam().z) * f);   // a mouse notch eases (R1)
      else zoomAt(e.clientX, e.clientY, f);   // a trackpad pinch arrives as many small steps already
    }
    else { const k = e.deltaMode ? 30 : 1; cam().x += e.deltaX * k / cam().z; cam().y += e.deltaY * k / cam().z; applyCam(); }
  }, { passive: false });
  viewport.addEventListener('dblclick', ev => {
    const bg = ev.target === viewport || ev.target === world || (ev.target as Element).classList.contains('fgrid');
    if (!bg || tool !== 'select' || performance.now() - TAP.touchAt < 800) return;   // a finger's double tap zooms (doubleTap)
    const r = viewport.getBoundingClientRect(), w = s2w(ev.clientX - r.left, ev.clientY - r.top);
    const count = nodeList().filter(m => m.kind === 'buffer').length + 1;
    const n = addNode({ kind: 'buffer', name: 'note' + count, x: Math.round(w.x - 20), y: Math.round(w.y - 20), w: 420, h: 260, text: '# note' + count + '\n\n- ' });
    setTimeout(() => focusEnd(n), 30);
  });
  for (const b of $$('[data-tool]')) b.onclick = () => runCommand(`wb-tool-${b.dataset.tool}`);
  for (const c of ['ink', 'red', 'blue']) {
    const name = `wb-ink-color-${c}` as const;
    viewCommands.register(name, `Ink colour: ${c}`, onCanvas(() => {
      setInkColor(c); $$('.sw').forEach(b => b.classList.toggle('on', b.dataset.color === c)); if (tool === 'select') setTool('pen');
    }));
    $(`.sw[data-color="${c}"]`)!.onclick = () => runCommand(name);
  }
  viewCommands.register('wb-new-web', 'New browser window…', onCanvas(() => askName('Address', 'https://', u => newWeb(u))));
  viewCommands.register('wb-new-sketch', 'New sketch (write on it with the pen)', onCanvas(() => newSketch()));
  viewCommands.register('wb-open-today', 'Open today’s journal', () => { openToday(); });
  viewCommands.register('wb-new-shell', 'New shell', onCanvas(() => pickShell(shell => newAt('term', { backend: 'pty', env: {}, ...(shell ? { shell } : {}) }))));
  viewCommands.register('wb-new-folder', 'Make a new folder and edit its name in place', onCanvas(() => {
    const n = newAt('frame', { mode: 'free', shape: 'folder' });
    setTimeout(() => { const name = live[n.id] && $('.fname', live[n.id].el); if (name) rename(n, name); }, 400);
  }));
  viewCommands.register('wb-new-folder-named', 'New folder…', () => askName('New folder name', '', name => {
    if (VIEW !== 'canvas') setView('canvas');
    newAt('frame', { mode: 'free', shape: 'folder', name: clean(name) });
  }));
  viewCommands.register('wb-selection-sketch', 'Selection → sketch card', onCanvas(() => sketchFromSelection()), undefined, () => SEL.strokes.size > 0);
  viewCommands.register('wb-selection-clear', 'Clear the selection', pickClear, undefined, () => PICKED.size > 0 || SEL.strokes.size > 0 || SEL.shapes.size > 0);
  viewCommands.register('wb-selection-undo-remove', 'Undo the last removal', () => { removeUndo(); }, undefined, () => !!REMOVE_UNDO);
  viewCommands.register('wb-selection-all', 'Select all items in the view', onCanvas(() => {
    for (const n of nodeList()) if (!stashed(n) && !n.in) pickToggle(n.id, true);
  }));
  for (const [id, name] of [
    ['add-artifact', 'wb-artifact-new'], ['add-web', 'wb-new-web'], ['add-acp', 'wb-agent-new'], ['add-sketch', 'wb-new-sketch'],
    ['open-today', 'wb-open-today'], ['add-shell', 'wb-new-shell'], ['add-frame', 'wb-new-folder'],
  ] as const) $(`#${id}`)!.onclick = () => runCommand(name);
  viewCommands.register('wb-board-reset', 'Request board reset…', requestReset);
  $('#reset-board')!.onclick = () => runCommand('wb-board-reset');
}

function requestReset(): void {
  const board = S;
  const sessions = Object.keys(live).filter(id => id === 'dock' || S.nodes[id]).map(captureSessionCleanup).filter(x => x !== undefined);
  nativeConfirm({
    title: 'Reset board?', confirm: 'Reset board',
    message: 'This removes all cards and ends sessions owned by the board. Adopted sessions keep running.' +
      (sessions.some(s => s.owned && !s.identified) ? ' A disconnected session without a known identity is left running.' : ''),
  }, () => {
    if (S !== board || sessions.some(s => !s.current())) return toast('The board changed. Request reset again.');
    fetch('/api/board', { method: 'PUT', redirect: 'manual', headers: boardWriteHeaders(), body: '{"v":0}' }).then(r => {
      if (r.status === 412) return boardChanged(null);
      if (r.status !== 204) throw new Error();
      meshClose();
      if (S === board) for (const session of sessions) if (session.current()) session.cleanup();
      setBoard(null!); clearTimeout(saveT);
      SAVE.leaving = true;
      location.reload();
    }).catch(() => toast('Could not reset the board. This tab has not been changed.'));
  });
}
