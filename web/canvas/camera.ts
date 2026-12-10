import { copyText } from '../board/connection';
import { dirtyCam } from '../board/persistence';
import { chromeZ, fitChromeAll } from './cards';
import { scheduleLineInk } from './ink';
import { evWorld, LABEL_H, stashed } from './layout';
import { pdfQuoteJump, pdfSoon } from '../cards/pdf';
import { $, clamp, LOD_Z, MOTION, reduceMotion } from '../core/dom';
import { camBack, camFwd, focusedBuf, FR, framesEl, live, nodeList, nodesEl, pathOf, S, VH, viewport, VW, world } from '../core/state';
import { bufferAddress, canvasAddr, fmtAddr, nodeAt } from '../pages/address';
import { frSchedule, frSnapText } from '../pages/edwin';
import { roText } from '../pages/readonly';
import { pagePoint, pageState } from '../pages/text-doc';
import { FOCUS, focusHide } from '../places/focus';
import { runCommand, viewCommands } from '../shell/view-commands';
import { hashCancelRestore } from '../views/navigator';
import { TREE_W } from '../views/tasks';

// ------------------------------------------------------------------ camera
export const cam = (): Cam => S.cam;
const touchChrome = matchMedia('(pointer: coarse)');
export function s2w(sx: number, sy: number): BoardPoint { return { x: sx / cam().z + cam().x, y: sy / cam().z + cam().y }; }
export function w2s(wx: number, wy: number): BoardPoint { return { x: (wx - cam().x) * cam().z, y: (wy - cam().y) * cam().z }; }
export let lastLod: boolean | null = null, lodTimer: number | null = null;
export function applyCam() {
  hashCancelRestore();
  const c = cam();
  world.style.transform = `translate(${-c.x * c.z}px, ${-c.y * c.z}px) scale(${c.z})`;
  // Folder tabs and touch hit areas consume inverse zoom. Keep it out of the card subtree on fine pointers.
  const iz = String(1 / c.z);
  framesEl.style.setProperty('--iz', iz);
  if (touchChrome.matches) nodesEl.style.setProperty('--iz', iz);
  let g = 24 * c.z; while (g < 10) g *= 4;
  viewport.style.backgroundSize = `${g}px ${g}px`;
  viewport.style.backgroundPosition = `${-c.x * c.z}px ${-c.y * c.z}px`;
  $('#st-zoom')!.textContent = Math.round(c.z * 100) + '%';
  if (Math.abs(c.z - chromeZ) > chromeZ * 0.04) fitChromeAll(c.z);
  lodCheck();
  if (FR.on) frSchedule();
  for (const id in live) if (live[id].pdf) { pdfSoon(200); break; }   // the pages in view, drawn again at the new zoom
  dirtyCam();
}
// Far zoom (R2): below LOD_IN every card shows its snapshot, above LOD_OUT its live body again; between the two the mode
// stays as it is, so a zoom that rests near the line does not flicker. The swap waits while a hand, the wheel or a flight
// moves the camera (LOD.busy) and runs when it settles (lodSettle): each swap restyles every card, which is the hitch a
// pinch felt in the middle of the gesture. It crossfades over MOTION.fast; on the way in, the cards on screen fit at once
// and the rest in idle time.
const LOD_IN = 0.42, LOD_OUT = 0.48;
export const LOD: { busy: () => boolean; fadeT: number; idle: number } = { busy: () => false, fadeT: 0, idle: 0 };
const lodWant = (z: number): boolean => lastLod === null ? z < LOD_Z : lastLod ? z < LOD_OUT : z < LOD_IN;
function lodCheck(force = false) {
  const lod = lodWant(cam().z);
  if (lod === lastLod || (!force && lastLod !== null && LOD.busy())) return;
  const first = lastLod === null; lastLod = lod;
  world.classList.toggle('far', lod);
  if (!first && !reduceMotion) { world.classList.remove('lod-in', 'lod-out'); void world.offsetWidth; world.classList.add(lod ? 'lod-in' : 'lod-out'); clearTimeout(LOD.fadeT); LOD.fadeT = setTimeout(() => world.classList.remove('lod-in', 'lod-out'), MOTION.fast); }
  clearInterval(lodTimer!); cancelIdle(LOD.idle);
  if (FR.on) frSchedule();
  if (lod) { refreshSnapshots(); lodTimer = setInterval(refreshSnapshots, 1500); return; }
  const ids = Object.keys(live), seen = ids.filter(id => S.nodes[id] && onScreen(S.nodes[id])), rest = ids.filter(id => !seen.includes(id));
  for (const id of seen) { live[id].fitNow?.(); scheduleLineInk(id); }
  const more = () => { if (lastLod) return; for (const id of rest.splice(0, 12)) if (live[id]) { live[id].fitNow?.(); scheduleLineInk(id); } if (rest.length) LOD.idle = idle(more); };
  if (rest.length) LOD.idle = idle(more);
}
export const lodSettle = () => { if (!LOD.busy()) lodCheck(true); };
function onScreen(n: BoardNode): boolean { const a = w2s(n.x, n.y), b = w2s(n.x + n.w, n.y + n.h); return b.x > 0 && b.y > 0 && a.x < VW() && a.y < VH(); }
const IDLE = 'requestIdleCallback' in window;   // Safari has none
const idle = (f: () => void): number => IDLE ? requestIdleCallback(f, { timeout: 500 }) : setTimeout(f, 30) as unknown as number;
const cancelIdle = (h: number) => { if (!h) return; if (IDLE) cancelIdleCallback(h); else clearTimeout(h); };
export function zoomAt(sx: number, sy: number, f: number): void {
  const w = s2w(sx, sy); const c = cam();
  c.z = clamp(c.z * f, 0.08, 3);
  c.x = w.x - sx / c.z; c.y = w.y - sy / c.z;
  applyCam();
}
interface CamFlight { raf: number; target: Cam; card?: string; done?: () => unknown }
export let anim: CamFlight | null = null;
export const GLIDE = { raf: 0, ok: false, trail: [] as [number, number, number][] };   // a flicked one-finger pan carrying on; trail: its last moves, [time, x, y]
// R1: a mouse wheel's zoom notch eases to its target about the pointer over MOTION.fast; a notch during the ease adds to
// the target. at: the last wheel event (the far-zoom swap waits for the wheel to rest, LOD.busy).
export const WHEEL = { raf: 0, z: 1, x: 0, y: 0, at: -1e9, restT: 0 };
// A flight follows van Wijk and Nuij's smooth zoom path ("Smooth and efficient zooming and panning", 2003, as d3's
// interpolateZoom): the zoom changes at an even rate on screen, and a long jump at one zoom pulls back and comes
// in again rather than sliding the whole board past. Any hand on the camera (a pan, a pinch, the wheel) ends it.
const RHO = Math.SQRT2;
function zoomPath(cx0: number, cy0: number, w0: number, cx1: number, cy1: number, w1: number): (k: number) => [number, number, number] {
  const dx = cx1 - cx0, dy = cy1 - cy0, d2 = dx * dx + dy * dy;
  if (d2 < 1e-6 * w0 * w0) { const S = Math.log(w1 / w0) / RHO; return k => [cx0 + k * dx, cy0 + k * dy, w0 * Math.exp(RHO * k * S)]; }
  const d = Math.sqrt(d2), r2 = RHO * RHO, r4 = r2 * r2;
  const b0 = (w1 * w1 - w0 * w0 + r4 * d2) / (2 * w0 * r2 * d), b1 = (w1 * w1 - w0 * w0 - r4 * d2) / (2 * w1 * r2 * d);
  const r0 = -Math.asinh(b0), r1 = -Math.asinh(b1), S = (r1 - r0) / RHO;   // ln(√(b²+1) − b), without the cancellation
  return k => { const s = k * S, u = w0 / (r2 * d) * (Math.cosh(r0) * Math.tanh(RHO * s + r0) - Math.sinh(r0)); return [cx0 + u * dx, cy0 + u * dy, w0 * Math.cosh(r0) / Math.cosh(RHO * s + r0)]; };
}
export function animateTo(t: Cam, done?: () => unknown, card?: string): void {
  camStop(false);
  const c = cam(), T = reduceMotion ? 0 : MOTION.slow, t0 = performance.now(), W = VW(), H = VH();
  // the path runs on the screen centre and the width of world in view
  const path = zoomPath(c.x + W / 2 / c.z, c.y + H / 2 / c.z, W / c.z, t.x + W / 2 / t.z, t.y + H / 2 / t.z, W / t.z);
  const flight = anim = { raf: 0, target: t, card, done };
  const step: FrameRequestCallback = now => {
    const k = T ? clamp((now - t0) / T, 0, 1) : 1, e = 1 - Math.pow(1 - k, 3);
    if (k < 1) { const [cx, cy, w] = path(e); c.z = W / w; c.x = cx - W / 2 / c.z; c.y = cy - H / 2 / c.z; }
    else { c.x = t.x; c.y = t.y; c.z = t.z; }   // land exactly on the target
    applyCam();
    if (k < 1) flight.raf = requestAnimationFrame(step); else { anim = null; lodSettle(); done?.(); }   // the near look first: a done step may focus a card's body, which the far look hides
  };
  flight.raf = requestAnimationFrame(step);
}
// stop whatever moves the camera on its own (a flight, a glide); a cut-short flight still runs its done step
export function camStop(finish = true, resumeCard?: string) {
  const flight = anim;
  if (flight) {
    cancelAnimationFrame(flight.raf); anim = null;
    if (finish) { lodSettle(); flight.done?.(); }
    else if (pdfQuoteJump && flight.done === pdfQuoteJump.start && flight.card !== resumeCard) pdfQuoteJump.finish();
  }
  if (GLIDE.raf) { cancelAnimationFrame(GLIDE.raf); GLIDE.raf = 0; }
  if (WHEEL.raf) { cancelAnimationFrame(WHEEL.raf); WHEEL.raf = 0; }
  return flight;
}
export function cancelCardFlight(id: string) { if (anim?.card === id) { camStop(false); lodSettle(); } }
export function pushHistory() { camBack.push({ ...cam() }); if (camBack.length > 60) camBack.shift(); camFwd.length = 0; }
export function leaveFocus() { if (FOCUS.cur) focusHide(); }
export function cameraHistory(from: Cam[], to: Cam[]) {
  const target = from.pop(); if (!target) return;
  leaveFocus(); to.push({ ...cam() }); animateTo(target);
}
export function camArea(): { left: number; top: number; vw: number; vh: number } {   // the part of the viewport a fit aims at
  const left = document.body.classList.contains('tree-open') && VW() > 900 ? (S?.treeW || TREE_W) + 16 : 0;  // the folder tree floats over the left edge
  const top = 56, bottom = 34; return { left, top, vw: VW() - left, vh: VH() - top - bottom };
}
export const screenAspect = () => { const a = camArea(); return (a.vw * 0.88) / (a.vh * 0.86); };   // w : h of what a workspace fit shows
export function camTarget(x: number, y: number, w: number, h: number, maxZ = 1): Cam {
  const { left, top, vw, vh } = camArea();
  const z = clamp(Math.min(maxZ, vw * 0.88 / w, vh * 0.86 / h), 0.08, 3);
  return { z, x: x + w / 2 - (left + vw / 2) / z, y: y + h / 2 - (top + vh / 2) / z };
}
export function fitAll(navigate = true) {
  if (navigate) { pdfQuoteJump?.finish(); leaveFocus(); }   // explicit board navigation, not an automatic desk fit
  const items = Object.values(S.nodes).filter(n => !stashed(n));
  if (!items.length) return;
  const x0 = Math.min(...items.map(n => n.x)), y0 = Math.min(...items.map(n => n.y - (n.kind === 'frame' ? LABEL_H : 0)));
  const x1 = Math.max(...items.map(n => n.x + n.w)), y1 = Math.max(...items.map(n => n.y + n.h));
  const t = camTarget(x0 - 30, y0 - 30, x1 - x0 + 60, y1 - y0 + 60, 1);
  if (navigate) { pushHistory(); animateTo(t); }
  else if (FOCUS.cur) FOCUS.saved = t;   // use the new fit when the tab returns to the desk
  else { Object.assign(cam(), t); applyCam(); }
}

// ------------------------------------------------------------------ activity and level of detail
export function activity(id: string) {
  const d = live[id]?.hdr && $('.dot', live[id].hdr); if (!d) return;
  d.classList.add('busy'); clearTimeout(live[id].busyT); live[id].busyT = setTimeout(() => d.classList.remove('busy'), 1200);
}
export function termLines(L: LiveEntry, max: number): string[] {
  const b = L.term!.buffer.active, out: string[] = [];
  for (let i = Math.max(0, b.length - 400); i < b.length; i++) out.push(b.getLine(i)?.translateToString(true) ?? '');
  while (out.length && !out[out.length - 1].trim()) out.pop();
  return out.slice(-max);
}
export function snapshotText(n: BoardNode, max = 12): string {
  const L = live[n.id]; if (!L) return '';
  if (L.term) return termLines(L, max).join('\n');
  if (n.kind === 'buffer') return (FR.on && n.buf ? frSnapText(n) : roText(n)).split('\n').slice(0, max).join('\n');
  if (n.kind === 'acp') return L.backend?.text!(max) || '';
  if (n.kind === 'web') return n.url || '';
  if (n.kind === 'sketch') return `${S.strokes.filter(x => x.owner === n.id).length} strokes`;
  if (n.kind === 'image') return `image · ${n.iw || '?'} × ${n.ih || '?'}`;
  if (n.kind === 'pdf') return `PDF · ${n.pages ? `p. ${n.pos?.page || 1} of ${n.pages}` : 'not opened yet'}\n${n.path || ''}`;
  if (n.kind === 'artifact') return `artifact · ${Object.keys(n.capabilities || {}).join(', ') || 'no capabilities'}\nversion ${String(n.head || '').slice(0, 8) || '(none)'}`;
  return (n as RefNode).text || '';
}
function refreshSnapshots() { for (const n of nodeList()) { const L = live[n.id]; if (L?.lod) $('pre', L.lod)!.textContent = snapshotText(n); } }

// ------------------------------------------------------------------ status bar
let bufAddrT = 0;
export function scheduleBufAddr(n: BoardNode) { clearTimeout(bufAddrT); bufAddrT = setTimeout(() => { if (focusedBuf === n.id) showBufAddr(n); }, 120); }
export function showBufAddr(n: BoardNode) {
  const st = pageState(n); if (!st) return;
  const t = $('#st-buf-text')!; t.textContent = fmtAddr(bufferAddress(n, st, pagePoint(n))); t.classList.add('live');
  $('#st-copy')!.hidden = false;
}
let addrRaf = 0;

export function registerCamera(): void {
  touchChrome.addEventListener('change', () => {
    if (!touchChrome.matches) nodesEl.style.removeProperty('--iz');
    else if (S) nodesEl.style.setProperty('--iz', String(1 / cam().z));
  });
}

export function registerCamera2(): void {
  viewCommands.register('wb-copy-buffer-address', 'Copy the displayed buffer address', () => { copyText($('#st-buf-text')!.textContent); }, undefined, () => !$('#st-copy')!.hidden);
  $('#st-copy')!.onclick = () => runCommand('wb-copy-buffer-address');
  viewport.addEventListener('pointermove', e => {
    if (addrRaf) return;
    addrRaf = requestAnimationFrame(() => {
      addrRaf = 0;
      if (!S) return;   // a pointer over the page before the board has loaded
      const w = evWorld(e), n = nodeAt(w.x, w.y);
      $('#st-addr')!.textContent = canvasAddr(w.x, w.y) + (n ? '  ·  ' + pathOf(n.id) : '');
    });
  });
}
