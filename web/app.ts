/* Workbench: the board page. One pannable world of cards (shells, pages, refs, ACP agents, folders, artifacts, web,
   sketch, image and PDF cards; a folder holds items through `in`).
   Edges: spawn (tree lineage), pipe (dataflow), ref (pinned excerpt).
   Served by wb-web, cards run in wb-hub and pages are Edwin frames when edwind is configured. */
import { boot } from './board/boot';
import { ask, BARS, confirmDel, copyText, hhmm, NET, netKick, registerConnection, SESS, sessShown, WAKE } from './board/connection';
import { ADOPTING, boardAdopt, boardChanged, changeCount, DESK, dirty, dirtyCam, OVL, registerPersistence, RING, SAVE,
  saveT, serialize, syncBuffers, toJsonCanvas, unsaved, viewKey, viewSave, WIN, winLoad } from './board/persistence';
import { INFO, Rpc, RPC, SAMPLE_OFF } from './board/rpc';
import { agentsDetached, ATTN_SIG, attnCount, attnFocus, attnItems, attnList, attnSeen, attnSignal,
  registerShellTools, reviveAll, shellLogs, shellRef, statusCounts, statusRender } from './board/shell-tools';
import { AGENT_TOOLS, findNode, getSample, inkBox, n0, registerTools, str } from './board/tools';
import { ACP_BAD, AcpBackend, adoptOrphan, agentLabel, elicitForm, lineDiff, mountAcp, newAgentCard, vtext } from './cards/agent';
import { artHead, artifactPermissions, artifactSourcePage, artifactVersions, artMount, artPublish, blockCardsChanged,
  dbLoad, HOSTS, htmlBlocks, jumpBlock, mountArtifact, newArtifact, registerArtifact, tearOutBlock } from './cards/artifact';
import { mountSketch, mountWeb, newSketch, newWeb, sketchClear, sketchCopy, sketchInk, sketchPng, sketchSvg, webGo,
  webUrlOk } from './cards/create';
import { clipRecall, copyItems, imageCopy, imageFromFile, imageNatural, imageOpen, imagesOnCanvas, imgUrl, mountImage,
  pasteData, pasteFromClipboard, pasteItems, pasteText, registerImages, uniqueName } from './cards/images';
import { mountPdf, newArtifactFromFile, PDF_KC, pdfClose, pdfFind, pdfFindAsk, pdfFromDevice, pdfFromPath, pdfGo,
  pdfJumpQuote, pdfLayout, pdfPeek, pdfQuote, pdfQuoteJump, pdfSel, pdfsOnCanvas, pdfSoon, pdfText, pdfUrl, pdfWhere,
  peekGo, registerPdf } from './cards/pdf';
import { PtyBackend, shellName } from './cards/terminal';
import { $, $$, clamp, cssVar, el, GRID, HDR, LOD_Z, MONO, MOTION, reduceMotion, registerDom, store, svgEl, uid, V } from './core/dom';
import { activeId, BOARD_ETAG, BOOTED, camBack, camFwd, childrenOf, clean, edgesSvg, focusedBuf, FR, frameList,
  framesEl, inkColor, inkLive, inkWorld, live, nextZ, nodeList, nodesEl, parentOf, pathOf, penSeen, S, setActiveId,
  setBoard, setInkColor, setPenSeen, setToolName, shapesSvg, TODAY, tool, topZ, VH, viewport, VW, world } from './core/state';
import { bufferAddress, canvasAddr, colIndex, colName, fmtAddr, frameAt, nodeAt, resolveBufferAddress } from './pages/address';
import { frAdopt, frAnchorAdd, frBufOf, frDown, frEdit, frEdLoad, frFileOpen, frFocus, frLeave, frMountPage, frMoved,
  frOpenToday, frSchedule, frSnapText, frUnmount, frUpdate, frWhenBuf, frWhenWritable } from './pages/edwin';
import { findPage, focusEnd, freeSpot, openPage, openToday } from './pages/links';
import { registerReadonly, RO_FILE, roAnchorAdd, roLineTop, roMountPage, roNotice, roScrollTo, roSelection, roText } from './pages/readonly';
import { pageAnchors, pageEdit, pagePoint, pagePosAt, pageSetText, pageState, pageTextById, pageTextFull, TextDoc } from './pages/text-doc';

registerDom();

// ------------------------------------------------------------------ camera
export const cam = (): Cam => S.cam;
const touchChrome = matchMedia('(pointer: coarse)');
touchChrome.addEventListener('change', () => {
  if (!touchChrome.matches) nodesEl.style.removeProperty('--iz');
  else if (S) nodesEl.style.setProperty('--iz', String(1 / cam().z));
});
export function s2w(sx: number, sy: number): BoardPoint { return { x: sx / cam().z + cam().x, y: sy / cam().z + cam().y }; }
function w2s(wx: number, wy: number): BoardPoint { return { x: (wx - cam().x) * cam().z, y: (wy - cam().y) * cam().z }; }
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
const LOD: { busy: () => boolean; fadeT: number; idle: number } = { busy: () => false, fadeT: 0, idle: 0 };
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
const lodSettle = () => { if (!LOD.busy()) lodCheck(true); };
function onScreen(n: BoardNode): boolean { const a = w2s(n.x, n.y), b = w2s(n.x + n.w, n.y + n.h); return b.x > 0 && b.y > 0 && a.x < VW() && a.y < VH(); }
const IDLE = 'requestIdleCallback' in window;   // Safari has none
const idle = (f: () => void): number => IDLE ? requestIdleCallback(f, { timeout: 500 }) : setTimeout(f, 30) as unknown as number;
const cancelIdle = (h: number) => { if (!h) return; if (IDLE) cancelIdleCallback(h); else clearTimeout(h); };
function zoomAt(sx: number, sy: number, f: number): void {
  const w = s2w(sx, sy); const c = cam();
  c.z = clamp(c.z * f, 0.08, 3);
  c.x = w.x - sx / c.z; c.y = w.y - sy / c.z;
  applyCam();
}
interface CamFlight { raf: number; target: Cam; card?: string; done?: () => unknown }
let anim: CamFlight | null = null;
const GLIDE = { raf: 0, ok: false, trail: [] as [number, number, number][] };   // a flicked one-finger pan carrying on; trail: its last moves, [time, x, y]
// R1: a mouse wheel's zoom notch eases to its target about the pointer over MOTION.fast; a notch during the ease adds to
// the target. at: the last wheel event (the far-zoom swap waits for the wheel to rest, LOD.busy).
const WHEEL = { raf: 0, z: 1, x: 0, y: 0, at: -1e9, restT: 0 };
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
function animateTo(t: Cam, done?: () => unknown, card?: string): void {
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
function camStop(finish = true, resumeCard?: string) {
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
function pushHistory() { camBack.push({ ...cam() }); if (camBack.length > 60) camBack.shift(); camFwd.length = 0; }
function leaveFocus() { if (FOCUS.cur) focusHide(); }
function cameraHistory(from: Cam[], to: Cam[]) {
  const target = from.pop(); if (!target) return;
  leaveFocus(); to.push({ ...cam() }); animateTo(target);
}
function camArea(): { left: number; top: number; vw: number; vh: number } {   // the part of the viewport a fit aims at
  const left = document.body.classList.contains('tree-open') && VW() > 900 ? (S?.treeW || TREE_W) + 16 : 0;  // the folder tree floats over the left edge
  const top = 56, bottom = 34; return { left, top, vw: VW() - left, vh: VH() - top - bottom };
}
const screenAspect = () => { const a = camArea(); return (a.vw * 0.88) / (a.vh * 0.86); };   // w : h of what a workspace fit shows
export function camTarget(x: number, y: number, w: number, h: number, maxZ = 1): Cam {
  const { left, top, vw, vh } = camArea();
  const z = clamp(Math.min(maxZ, vw * 0.88 / w, vh * 0.86 / h), 0.08, 3);
  return { z, x: x + w / 2 - (left + vw / 2) / z, y: y + h / 2 - (top + vh / 2) / z };
}
function fitAll(navigate = true) {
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

// ------------------------------------------------------------------ toast, ask, copy
let toastT: number | null = null;
export function toast(msg: string, ms = 2600, act?: [string, () => unknown]): void {
  const t = $('#toast')!; t.textContent = msg;
  if (act) { const b = el('button', 'mini', act[0]); b.onclick = () => { t.classList.remove('show'); act[1](); }; t.append(' ', b); }
  t.classList.add('show'); clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove('show'), ms);
}
registerConnection();
// ------------------------------------------------------------------ mounting
function termTheme() {   // Modus tinted terminal colours, from the --ansi-* tokens in style.css
  const names = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white'];
  const t: Record<string, string> = { background: cssVar('--term-bg'), foreground: cssVar('--term-fg'), cursor: cssVar('--cursor'), cursorAccent: cssVar('--term-bg'), selectionBackground: cssVar('--sel') };
  names.forEach((nm, i) => { t[nm] = cssVar('--ansi-' + i); t['bright' + nm[0].toUpperCase() + nm.slice(1)] = cssVar('--ansi-' + (i + 8)); });
  return t;
}
export function mount(n: BoardNode) { if (n.kind === 'frame') mountFrame(n); else mountNode(n); }

function mountFrame(n: FrameNode) {
  const e = el('div', 'frame'); e.dataset.id = n.id;
  e.innerHTML = '<div class="flabel"><span class="ftab"><span class="fico"></span><span class="fname"></span><span class="fcount"></span><span class="fhost"></span><button class="hb fre" title="This host is unreachable: click to reconnect its shells">↻</button><button class="hb fls" title="List this directory: its entries appear as ghost cards; open one to make it real">☰</button></span>'
    + '<span class="fmodes" role="group" aria-label="Folder mode">'
    + '<button class="hb" data-m="free" title="Free: items stay where you drop them; the walls stretch to hold them. Click again to pull the walls in.">◻</button>'
    + '<button class="hb" data-m="pack" title="Pack: items flow into rows in the order you drop them">▦</button>'
    + '<button class="hb" data-m="tile" title="Tile: items fill the folder like panes in a tiling window manager; resize the folder to resize them">⊞</button>'
    + '<button class="hb" data-m="stack" title="Stack: collapse everything into a deck of cards">❐</button></span>'
    + '<button class="hb fshape" title="Change the shape: folder, box, round">◐</button>'
    + '<button class="hb fws" title="Workspace: make this folder the desktop (Enter); inside one, this leaves it (Esc)">⌂</button>'
    + '<button class="hb fdel" title="Delete folder (click twice); its items move up one level">✕</button></div>'
    + '<div class="fgrid"></div><div class="fcols"></div><div class="frows"></div><div class="deck" hidden></div><div class="rse" title="Drag: width"></div><div class="rsb" title="Drag: height"></div><div class="rs" title="Drag to resize the folder. Packed: items re-flow and shrink to fit; small enough and they stack. Tiled: panes retile."></div>';
  const ink = svgEl('svg', { class: 'ink' }); e.append(ink);
  framesEl.append(e);
  const L = live[n.id] = { el: e, ink };
  placeFrame(n);
  const label = $('.flabel', e)!, name = $('.fname', e)!;
  $('.fdel', e)!.onclick = ev => { ev.stopPropagation(); confirmDel(ev.currentTarget as HTMLElement, () => removeNode(n.id)); };
  $$('.fmodes button', e).forEach(b => { b.title += ' Shift-click: cascade it to every nested folder.'; b.onclick = ev => { ev.stopPropagation(); ev.shiftKey ? setModeCascade(n, b.dataset.m as FrameMode) : setMode(n, b.dataset.m as FrameMode); }; });
  $('.fre', e)!.onclick = ev => { ev.stopPropagation(); const h = hostOf(n); if (h) hostRetry(h.url, true); };
  $('.fls', e)!.onclick = ev => { ev.stopPropagation(); fsExpand(n); };
  $('.fws', e)!.onclick = ev => { ev.stopPropagation(); WS.cur === n.id ? wsLeave() : wsEnter(n); };
  $('.fshape', e)!.onclick = ev => { ev.stopPropagation(); n.shape = FSHAPES[(FSHAPES.indexOf(n.shape || 'folder') + 1) % FSHAPES.length]; placeFrame(n); dirty(); };
  name.ondblclick = ev => { ev.stopPropagation(); rename(n, name); };
  $('.fico', e)!.ondblclick = ev => { ev.stopPropagation(); wsEnter(n); }; $('.fico', e)!.title = 'Double-click: enter this folder as a workspace (Enter / Esc)';
  label.addEventListener('pointerdown', ev => {
    if (ev.button !== 0 || (ev.target as Element).closest('button') || name.isContentEditable) return;
    if (ev.shiftKey) { ev.stopPropagation(); ev.preventDefault(); pickToggle(n.id); return; }
    startFolderDrag(ev, label, n);
  });
  e.addEventListener('dblclick', ev => {
    if (n.mode === 'stack' && (ev.target as Element).closest('.deck') && !(ev.target as Element).closest('.deck-row')) { ev.stopPropagation(); setMode(n, n.prevMode || 'free'); }
  });
  for (const [sel, axis] of [['.rs', 'xy'], ['.rse', 'x'], ['.rsb', 'y']] as const) resizeWith($(sel, e), n, 160, 2 * PAD + 60, () => frameResized(n), axis, () => frameResizeEnd(n));
  renderInk(n.id);
  return L;
}
export function placeFrame(n: FrameNode) {
  const L = live[n.id] as (LiveEntry & { el: HTMLElement }) | undefined; if (!L) return;
  Object.assign(L.el.style, { left: n.x + 'px', top: n.y + 'px', width: n.w + 'px', height: n.h + 'px' }); fitChrome(n);
  const mode = n.mode || 'free', shape = n.shape || 'folder';
  for (const m of ['free', 'pack', 'tile', 'stack']) L.el.classList.toggle('m-' + m, m === mode);
  L.el.classList.toggle('packed', mode === 'stack' && !!n.packed);
  L.el.classList.toggle('d-fs', n.derived === 'fs'); L.el.classList.toggle('d-mount', !!n.mount);
  for (const s of FSHAPES) L.el.classList.toggle('shape-' + s, s === shape);
  $('.fname', L.el)!.textContent = n.name;
  $('.fico', L.el)!.textContent = FICON[mode];
  const k = kidsOf(n.id).length;
  $('.fcount', L.el)!.textContent = k ? String(k) : '';
  { const fh = $('.fhost', L.el), h = n.host ? hostRes(n.host) : null; if (fh) { fh.textContent = h ? '@' + h.name : n.host ? '@' + (n.host.name || '?') + '?' : ''; fh.title = h ? h.url : n.host ? 'not in hosts.json' : ''; } L.el.classList.toggle('hdown', !!h && !!HOSTCONN[h.url]?.down); }
  $$('.fmodes button', L.el).forEach(b => b.classList.toggle('on', b.dataset.m === mode));
  const cols = $('.fcols', L.el)!, rows = $('.frows', L.el)!;
  cols.replaceChildren(); rows.replaceChildren();
  if (mode === 'free') {
    for (let i = 0; i * GRID < n.w; i++) { const s = el('span'); s.textContent = colName(i); s.style.left = Math.min(i * GRID + GRID / 2, n.w - 10) + 'px'; cols.append(s); }
    for (let j = 0; j * GRID < n.h; j++) { const s = el('span'); s.textContent = (j + 1) as unknown as string; s.style.top = Math.min(j * GRID + GRID / 2, n.h - 10) + 'px'; rows.append(s); }
  }
  renderDeck(n);
}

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
const PAD = 28, GAP = 24, LABEL_H = 32, DECK = { w: 300, h: 230 };
export const FSHAPES: FrameNode['shape'][] = ['folder', 'box', 'round'], FICON: Record<FrameMode, string> = { free: '◻', pack: '▦', tile: '⊞', stack: '❐' };
const KIND_GLYPH: Record<NodeKind, string> = { term: '$', buffer: '¶', acp: '✦', ref: '❝', frame: '▭', artifact: '◧', web: '⌾', sketch: '✎', image: '▣', ghost: '◌', pdf: '▤' };
const kidsOf = (fid: string): BoardNode[] => Object.values(S.nodes).filter(m => m.in === fid);
const byOrder = (a: BoardNode, b: BoardNode): number => (a.order ?? 0) - (b.order ?? 0) || a.y - b.y || a.x - b.x;
function descendants(fid: string, out: BoardNode[] = []): BoardNode[] { for (const k of kidsOf(fid)) { out.push(k); if (k.kind === 'frame') descendants(k.id, out); } return out; }
function ancestors(n: BoardNode): FrameNode[] { const out: FrameNode[] = []; let cur = n.in, g = 0; while (cur && S.nodes[cur] && g++ < 32) { out.push(S.nodes[cur] as FrameNode); cur = S.nodes[cur].in; } return out; }
export const stashed = (n: BoardNode): boolean => deskOff(n) || ovlOff(n) || ancestors(n).some(a => a.mode === 'stack');
const visibleOf = (n: BoardNode): BoardNode => ancestors(n).reverse().find(a => a.mode === 'stack') || n;
export const depthOf = (n: BoardNode): number => ancestors(n).length;
const folderPath = (n: BoardNode): string => ancestors(n).reverse().map(a => a.name).join('/');
export const fullPath = (f: BoardNode): string => [...ancestors(f).reverse(), f].map(a => a.name).join('/');
const placeAny = (m: BoardNode) => (m.kind === 'frame' ? placeFrame(m) : place(m));
// The viewport's box, kept between resizes: a drag or a stroke reads it on every move, right after it has moved
// things, and getBoundingClientRect() there forced a layout of the whole board per move.
let VP_RECT: DOMRect | null = null;
const vpRect = () => VP_RECT || (VP_RECT = viewport.getBoundingClientRect());
new ResizeObserver(() => { VP_RECT = null; }).observe(viewport);
window.addEventListener('resize', () => { VP_RECT = null; });
function evWorld(e: { clientX: number; clientY: number }) { const r = vpRect(); return s2w(e.clientX - r.left, e.clientY - r.top); }
function containerAt(x: number, y: number, skip?: Set<string>): FrameNode | null {
  let best: FrameNode | null = null, bd = -1;
  for (const f of frameList()) {
    if (skip?.has(f.id) || stashed(f)) continue;
    if (x >= f.x && x <= f.x + f.w && y >= f.y - LABEL_H && y <= f.y + f.h) { const d = depthOf(f); if (d > bd) { bd = d; best = f; } }
  }
  return best;
}
function moveTree(n: BoardNode, dx: number, dy: number) {
  dx = Math.round(dx); dy = Math.round(dy);
  if (!dx && !dy) return;
  const moved = [n, ...(n.kind === 'frame' ? descendants(n.id) : [])], ids = new Set(moved.map(m => m.id));
  for (const m of moved) { m.x += dx; m.y += dy; placeAny(m); }
  for (const sh of S.shapes) if (sh.in && ids.has(sh.in)) { sh.x! += dx; sh.y! += dy; }
}
function renumber(f: FrameNode) { kidsOf(f.id).sort(byOrder).forEach((k, i) => { k.order = i; }); }
// R3, FLIP: settle() is called before a layout change. It notes where each shown card and folder stands (First, from its
// inline style, which reads no layout); in the next frame the change has placed them at their end (Last); each one that
// moved starts there with a transform back to where it was (Invert) and the transform runs off on the compositor (Play).
// The cards are laid out once, not in every frame of a left/top/width/height transition.
const FLIP: { first: Map<HTMLElement, number[]> | null; raf: number; t: number } = { first: null, raf: 0, t: 0 };
const boxOf = (e: HTMLElement): number[] => [parseFloat(e.style.left), parseFloat(e.style.top), parseFloat(e.style.width), parseFloat(e.style.height)];
function settle() {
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
const SEP = { keep: null as BoardNode | null, off: 0, on: () => S && S.noOverlap !== false && !SEP.off && !((optimise as OptimiseFn).depth > 0) };
function footprint(k: BoardNode): BoardPoint & BoardSize {
  // world units, independent of the zoom, so layouts do not fight across zoom levels; the tab's unscaled width is its width at 100 %
  const tabH = k.kind === 'frame' ? LABEL_H : 0;
  const tabW = k.kind === 'frame' ? ($('.ftab', live[k.id]?.el || document.createElement('i'))?.offsetWidth || 0) : 0;
  return { x: k.x, y: k.y - tabH, w: Math.max(k.w, tabW), h: k.h + tabH };
}
function separate(container: FrameNode | null, keep: BoardNode | null, depth = 0): boolean {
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
function growFolder(f: FrameNode) {
  const ks = kidsOf(f.id); if (!ks.length) return;
  const x0 = Math.min(...ks.map(k => k.x)) - PAD, y0 = Math.min(...ks.map(k => k.y - (k.kind === 'frame' ? LABEL_H : 0))) - PAD;
  const x1 = Math.max(...ks.map(k => k.x + k.w)) + PAD, y1 = Math.max(...ks.map(k => k.y + k.h)) + PAD;
  if (x0 < f.x) { f.w += f.x - x0; f.x = x0; }
  if (y0 < f.y) { f.h += f.y - y0; f.y = y0; }
  f.w = Math.max(f.w, x1 - f.x); f.h = Math.max(f.h, y1 - f.y);
}
function packFolder(f: FrameNode) {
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
const TGAP = 8, PHI = 0.618;
function tileFolder(f: FrameNode) {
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
const ASPECTS: FolderAspect[] = [{ name: 'screen', lh: LABEL_H }, { name: '16:9', r: 16 / 9 }, { name: '3:2', r: 3 / 2 }, { name: '4:3', r: 4 / 3 }, { name: '1:1', r: 1 }, { name: '3:4', r: 3 / 4 }, { name: '9:16', r: 9 / 16 }];
function aspectSize(f: FrameNode, a: FolderAspect) {
  const lh = a.lh || 0, r = a.r || screenAspect(), area = Math.max(f.w, 320) * (Math.max(f.h, 200) + lh);
  let w = Math.round(Math.sqrt(area * r)), h = Math.round(w / r) - lh;
  if (w < 320) { w = 320; h = Math.round(w / r) - lh; }
  if (h < 200) { h = 200; w = Math.round((h + lh) * r); }
  f.w = w; f.h = h; f.aspect = a.name;
}
function tileAspect(f: BoardNode | null | undefined, a: FolderAspect | string | undefined, quiet?: boolean) {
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
function tileAspectCycle(f: FrameNode, quiet?: boolean) { const i = ASPECTS.findIndex(a => a.name === f.aspect); tileAspect(f, ASPECTS[(i + 1) % ASPECTS.length], quiet); }
// lay out a folder's own contents after its size was set from outside (a tile), without growing it
function relayoutInner(f: FrameNode) {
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
const inkHidden = (st: Stroke) => st.owner ? !!S.nodes[st.owner] && stashed(S.nodes[st.owner]) : !!DESK.cur;
// everything whose box lies fully inside the world rectangle a..b: cards and folders (tab included), ink strokes (board or
// folder ink; ink anchored to a page line stays), drawn shapes (an arrow needs both ends inside)
function pickInRect(a: BoardPoint, b: BoardPoint) {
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
let REMOVE_UNDO: { strokes: Stroke[]; shapes: Shape[] } | null = null;
function removeSelection() {
  const nodes = [...PICKED].filter(id => S.nodes[id]), strokes = S.strokes.filter(x => SEL.strokes.has(x.id)), shapes = S.shapes.filter(x => SEL.shapes.has(x.id));
  if (!nodes.length && !strokes.length && !shapes.length) { toast('Nothing selected. Drag the ⬚ tool (S) over what to remove.'); return; }
  REMOVE_UNDO = { strokes, shapes: shapes.map(x => ({ ...x })) };
  const owners = new Set(strokes.map(x => x.owner || null));
  S.strokes = S.strokes.filter(x => !SEL.strokes.has(x.id)); owners.forEach(o => renderInk(o));
  for (const sh of shapes) removeShape(sh.id);
  for (const n of nodes.map(id => S.nodes[id]).sort((p, q) => depthOf(q) - depthOf(p))) if (S.nodes[n.id]) removeNode(n.id);   // deepest first: items before their folder
  pickClear(); dirty();
  const parts = []; if (nodes.length) parts.push(nodes.length + (nodes.length === 1 ? ' card' : ' cards')); if (strokes.length) parts.push(strokes.length + ' strokes'); if (shapes.length) parts.push(shapes.length + (shapes.length === 1 ? ' shape' : ' shapes'));
  toast(`Removed ${parts.join(', ')}.${strokes.length || shapes.length ? ' Ctrl-Z brings the ink and shapes back.' : ''}`);
}
function removeUndo() {
  const u = REMOVE_UNDO; if (!u) return false; REMOVE_UNDO = null;
  const back = u.strokes.filter(x => !x.owner || S.nodes[x.owner]);   // ink whose card went with it stays gone
  S.strokes.push(...back); new Set(back.map(x => x.owner || null)).forEach(o => renderInk(o));
  for (const sh of u.shapes) if (!S.shapes.some(x => x.id === sh.id)) S.shapes.push(sh);
  renderShapes(); dirty(); toast(`Restored ${back.length} strokes and ${u.shapes.length} shapes.`); return true;
}
// the selected ink becomes a sketch card: it then has an address, tags and arrows, and moves as one
function sketchFromSelection() {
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
function marquee(ev: PointerEvent) {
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
let LAYOUT_UNDO: LayoutUndoSnap | null = null;
function layoutSnap(label: string) {
  const nodes: LayoutUndoSnap['nodes'] = {}; for (const n of Object.values(S.nodes)) nodes[n.id] = { x: n.x, y: n.y, w: n.w, h: n.h, preTile: n.preTile && { ...n.preTile } };
  LAYOUT_UNDO = { label, nodes, shapes: S.shapes.map(sh => ({ sh, x: sh.x!, y: sh.y! })) };
}
function layoutUndo() {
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
function compact(which: 'selection' | 'all') {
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
function reveal(n: BoardNode) { deskReveal(n); for (const a of ancestors(n).reverse()) if (a.mode === 'stack') setMode(a, a.prevMode || 'free', true); }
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
function startFolderDrag(ev: PointerEvent, handle: HTMLElement, n: FrameNode) {
  ev.stopPropagation(); ev.preventDefault(); activate(n.id);
  const items = [n, ...descendants(n.id)], skip = dragSkip(n), b = { x0: n.x, y0: n.y - LABEL_H, x1: n.x + n.w, y1: n.y + n.h };
  const inside = new Set([n.id, ...descendants(n.id).map(d => d.id)]);
  const shapes = S.shapes.filter(s => s.type !== 'arrow' && (s.in ? inside.has(s.in) : n.mode !== 'stack' && s.x >= b.x0 && s.y >= b.y0 && s.x + s.w <= b.x1 && s.y + s.h <= b.y1));
  dragWith(ev, handle, [...items, ...shapes] as BoardPoint[], e => { items.forEach(placeAny); renderLinks(); hoverDrop(e, n, skip); },
    e => { if (n.x === b.x0 && n.y === b.y0 + LABEL_H) return clearDrop(); dropInto(n, e, skip); items.forEach(m => scheduleLineInk(m.id)); deskColumnsAfter(n); });
}
function renderDeck(n: FrameNode) {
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
    if (!ghost) { k.kind === 'frame' ? jumpFolder(k) : jumpNode(k); return; }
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

// ------------------------------------------------------------------ folder tree: the same nesting as a list
export function renderTree() {
  const list = $('#tp-list'); if (!list || !S) return;
  const closed = S.treeClosed || (S.treeClosed = {});
  const rows = [];
  const row = (n: BoardNode, d: number) => {
    const isF = n.kind === 'frame', owner = isF && n.owner && S.nodes[n.owner], kids = isF ? kidsOf(n.id).sort(byOrder).filter(k => !owner || k.id !== owner.id) : [];
    const r = el('div', 'tp-row' + (isF ? ' tp-f' : '') + (n.id === activeId ? ' on' : '') + (stashed(n) ? ' tp-stashed' : ''));
    r.style.setProperty('--d', d as unknown as string); r.draggable = true; r.dataset.id = n.id; r.setAttribute('role', 'treeitem');
    const tw = el('button', 'tp-tw'); tw.textContent = isF && kids.length ? (closed[n.id] ? '▸' : '▾') : '';
    tw.onclick = ev => { ev.stopPropagation(); closed[n.id] = !closed[n.id]; renderTree(); dirty(); };
    const ic = el('span', 'tp-ic'); ic.textContent = owner ? (KIND_GLYPH[owner.kind] || '·') + FICON[(n as FrameNode).mode || 'free'] : isF ? FICON[n.mode || 'free'] : KIND_GLYPH[n.kind] || '·';
    const nm = el('span', 'tp-nm'); nm.textContent = owner ? owner.name : n.name;
    const mt = el('span', 'tp-mt'); mt.textContent = (isF ? (n.mode === 'stack' ? (n.packed ? `package of ${kids.length}` : `deck of ${kids.length}`) : String(kids.length || '')) : badgeOf(n)) + tagsOf(owner || n).filter(t => t !== 'aggregator' || !isF).map(t => ' #' + t).join('');
    if (TAG_FILTER && !tagsOf(n).includes(TAG_FILTER)) r.classList.add('dim');
    r.append(tw, ic, nm, mt);
    r.onclick = () => (owner ? jumpNode(owner) : isF ? jumpFolder(n) : jumpNode(n));
    rows.push(r);
    if (n.kind === 'buffer' && (n.id === activeId || (VIEW === 'editor' && ED.node === n))) {   // the focused page's heading tree
      const lines = pageText(n).split('\n'), stack: number[] = [];
      lines.forEach((ln, i) => { const m = ln.match(/^(#{1,6}) (.*)$/); if (!m) return; const lv = m[1].length; while (stack.length && stack[stack.length - 1] >= lv) stack.pop(); const depth = stack.length; stack.push(lv);
        const h = el('div', 'tp-row tp-h'); h.style.setProperty('--d', d + 1 + depth as unknown as string); h.dataset.id = n.id; h.dataset.line = i + 1 as unknown as string;
        const ic = el('span', 'tp-ic', '§'), nm = el('span', 'tp-nm', m[2].replace(/\s*\^[\w-]+$/, '')), mt = el('span', 'tp-mt', 'h' + lv); h.append(el('span', 'tp-tw'), ic, nm, mt);
        h.onclick = ev => { ev.stopPropagation(); edOpen(n, lineFrom(n, i + 1)); }; rows.push(h); });
    }
    if (isF && !closed[n.id]) kids.forEach(k => row(k, d + 1));
  };
  const all = Object.values(S.nodes), roots = all.filter(n => !n.in || !S.nodes[n.in]);
  roots.filter(n => n.kind === 'frame').sort((a, b) => a.y - b.y || a.x - b.x).forEach(f => row(f, 0));
  const loose = roots.filter(n => n.kind !== 'frame').sort((a, b) => a.y - b.y || a.x - b.x);
  const cv = el('div', 'tp-row tp-root'); cv.dataset.id = ''; cv.innerHTML = '<span class="tp-tw"></span><span class="tp-ic">∞</span><span class="tp-nm">loose on the canvas</span><span class="tp-mt"></span>';
  $('.tp-mt', cv)!.textContent = (loose.length || '') as unknown as string;
  rows.push(cv); loose.forEach(n => row(n, 1));
  list.replaceChildren(...rows);
}
(() => {
  const list = $('#tp-list')!; let dragId: string | null = null, over: HTMLElement | null = null;
  const target = (e: DragEvent) => (e.target as Element).closest<HTMLElement>('.tp-f, .tp-root');
  list.addEventListener('dragstart', e => { const r = (e.target as Element).closest<HTMLElement>('.tp-row'); dragId = r?.dataset.id || null; if (dragId) { e.dataTransfer!.setData('text/plain', S.nodes[dragId].name); e.dataTransfer!.effectAllowed = 'move'; } });
  list.addEventListener('dragover', e => {
    const t = target(e); if (!dragId || !t) return;
    const f = t.dataset.id ? S.nodes[t.dataset.id] : null, n = S.nodes[dragId];
    if (f && (f === n || (n.kind === 'frame' && descendants(n.id).includes(f)))) return;
    e.preventDefault(); if (over !== t) { over?.classList.remove('drop'); over = t; t.classList.add('drop'); }
  });
  list.addEventListener('dragleave', e => { if (over && !over.contains(e.relatedTarget as Node | null)) { over.classList.remove('drop'); over = null; } });
  list.addEventListener('drop', e => {
    e.preventDefault(); over?.classList.remove('drop'); over = null;
    const t = target(e), n = dragId && S.nodes[dragId]; dragId = null; if (!t || !n) return;
    const f = t.dataset.id ? S.nodes[t.dataset.id] as FrameNode : null;
    if ((n.in || null) === (f ? f.id : null)) return;
    adopt(n, f, null);
  });
  list.addEventListener('dragend', () => { over?.classList.remove('drop'); over = null; dragId = null; });
})();
export function toggleTree(open?: boolean) {
  open = open ?? !document.body.classList.contains('tree-open');
  document.body.classList.toggle('tree-open', open);
  $('#toggle-tree')!.classList.toggle('on', open);
  if (S) { S.tree = open; dirty(); }
}
$('#toggle-tree')!.onclick = () => toggleTree();
$('#tp-close')!.onclick = () => toggleTree(false);
$('#tp-new')!.onclick = () => $('#add-frame')!.click();

export type MountedLive = LiveEntry & { el: HTMLElement; hdr: HTMLElement; body: HTMLElement; lod: HTMLElement; ink: SVGSVGElement };
function mountNode(n: BoardNode): MountedLive {
  const e = el('div', 'node k-' + n.kind); e.dataset.id = n.id;
  const hdr = Object.assign(el('div', 'hdr'), { innerHTML: '<i class="dot"></i><span class="path"><span class="anc"></span><b class="name"></b></span><span class="badge"></span><span class="tags"></span><span class="btns"></span>' });
  const body = el('div', 'body'), lod = Object.assign(el('div', 'lod'), { innerHTML: '<b></b><pre></pre>' }), ink = svgEl('svg', { class: 'ink' });
  const port = el('div', 'port'); port.title = 'Drag onto another node to add a pipe';
  const rs = el('div', 'rs'), rse = el('div', 'rse'), rsb = el('div', 'rsb'); rs.title = 'Drag to resize'; rse.title = 'Drag: width'; rsb.title = 'Drag: height';
  e.append(hdr, body, lod, ink, port, rse, rsb, rs); nodesEl.append(e);
  e.style.zIndex = nextZ() as unknown as string;
  const L: MountedLive = live[n.id] = { el: e, hdr, body, lod, ink };
  const btns = $('.btns', hdr)!;
  const B = (label: string, title: string, fn: (b: HTMLButtonElement) => unknown) => { const b = el('button', 'hb'); b.textContent = label; b.title = title; b.onclick = ev => { ev.stopPropagation(); fn(b); }; btns.append(b); return b; };
  if (n.kind === 'term' && n.backend === 'pty') {
    B('⑂', 'Branch: spawn a child that inherits this node’s context', () => spawnChild(n));
    B('⇢', 'Send the selected output along pipe edges', () => pipeFrom(n));
    B('❝', 'Pin the selected output as a reference card', () => refFrom(n));
  } else if (n.kind === 'buffer') {
    B('⚓', 'Drop a named anchor at the cursor', () => anchorAtCursor(n));
    B('⧉', 'Copy a ((block ref)) to the cursor position', () => { const st = pageState(n); if (st) copyText('((' + fmtAddr(bufferAddress(n, st, pagePoint(n))) + '))'); });
    B('⇢', 'Send the selection (or current line) along pipe edges', () => pipeFrom(n));
    B('❝', 'Pin the selection as a reference card', () => refFrom(n));
  } else if (n.kind === 'ref') {
    B('↗', 'Jump to the source', () => jumpRef(n));
  } else if (n.kind === 'acp') {
    B('⑂', 'New session: same agent, same folder (a new conversation, not a fork)', () => spawnChild(n));
    B('⇢', 'Send the selected text along pipe edges', () => pipeFrom(n));
    L.revive = B('↻', 'Revive: restart the agent and resume this conversation', () => L.backend?.revive!());
    L.revive.hidden = true;
  } else if (n.kind === 'artifact') {
    B('↻', 'Reload the page', () => artMount(n, live[n.id]));
    if (n.block) B('✎', 'Jump to the html block this card shows', () => jumpBlock(n));
    else { B('✎', 'Edit the source as a page; publish it back from the palette', () => artifactSourcePage(n)); B('⧉', 'Versions', () => artifactVersions(n)); }
    B('⚙', 'Permissions: what this page may use', () => artifactPermissions(n));
    if (n.file) B('⌁', 'File-backed: ' + n.file + ' (reloads when the file changes)', () => toast('Backed by ' + n.file));
  } else if (n.kind === 'web') {
    B('↻', 'Reload', () => webGo(n, live[n.id]));
    B('↗', 'Open in a browser tab', () => { if (webUrlOk(n.url)) window.open(n.url, '_blank', 'noopener'); else toast('Only http and https URLs open in a tab.'); });
  } else if (n.kind === 'sketch') {
    B('PNG', 'Copy as PNG: the ink on the clipboard (transparent, 2×), for Krita or another program', () => sketchCopy('png', n));
    B('SVG', 'Copy as SVG: the ink on the clipboard as vector paths, for Krita, Inkscape or another program', () => sketchCopy('svg', n));
    B('⌫', 'Clear the ink on this card', () => sketchClear(n));
  } else if (n.kind === 'image') {
    B('↗', 'Open the image in a browser tab', () => imageOpen(n));
    B('⧉', 'Copy the image to the clipboard, for another program (PNG)', () => imageCopy(n));
    B('1:1', 'Natural size: the card shows the image at its own size', () => imageNatural(n));
    if (n.at) B('⤴', 'Go to the place in the PDF this peek shows', () => peekGo(n));
  } else if (n.kind === 'pdf') {
    B('❝', 'Quote the selected text as a card that finds it again (q)', () => pdfQuote(n));
    B('⇢', 'Send the selected text along pipe edges', () => pipeFrom(n));
    B('⌕', 'Find in the PDF (/)', () => pdfFindAsk(n));
    B('↗', 'Open the PDF in a browser tab (downloads it)', () => { const u = pdfUrl(n); if (u && !u.startsWith('data:')) window.open(u, '_blank', 'noopener'); else toast('This PDF is embedded in the board.'); });
  } else if (n.kind === 'ghost') {
    B('↗', n.alias ? 'Jump to the real node' : n.dir ? 'Open: this directory becomes a folder' : 'Open: make it real (a page on the file when edwind edits it)', () => ghostOpen(n));
  }
  if (n.kind === 'acp' || n.kind === 'term' && n.backend === 'pty') B('■', 'Kill session', () => confirmSessionKill(n, L)).classList.add('session-kill');
  B('✕', 'Delete (click twice)', b => confirmDel(b, () => removeNode(n.id))).classList.add('hdel');
  place(n); updateTitle(n);
  if (n.kind === 'term') mountTerm(n, L);
  else if (n.kind === 'buffer') mountBuffer(n, L);
  else if (n.kind === 'ref') mountRef(n, L);
  else if (n.kind === 'acp') mountAcp(n, L);
  else if (n.kind === 'artifact') mountArtifact(n, L);
  else if (n.kind === 'web') mountWeb(n, L);
  else if (n.kind === 'sketch') mountSketch(n, L);
  else if (n.kind === 'image') mountImage(n, L);
  else if (n.kind === 'pdf') mountPdf(n, L);
  else if (n.kind === 'ghost') mountGhost(n, L);
  wireNode(n, L, port, rs);
  renderInk(n.id);
  return L;
}
export function place(n: BoardNode) { const L = live[n.id]; if (L) { Object.assign(L.el!.style, { left: n.x + 'px', top: n.y + 'px', width: n.w + 'px', height: n.h + 'px' }); fitChrome(n); if (FR.on && n.kind === 'buffer') frSchedule(); } }
// a folder's tab and a card's header keep their screen size, so a narrow item (or a far zoom) cannot show all of them:
// t-narrow drops the count, badge and tags; t-tiny drops the mode buttons, host and all header buttons but ✕. The name
// is always the last thing to go (ellipsis). Re-run when the zoom moves (applyCam) and when an item is placed.
let chromeZ = 1;
const CHROME = { frame: [250, 170], node: [240, 150] };
function fitChrome(n: BoardNode, z = cam().z) {
  const L = live[n.id]; if (!L || n.id === 'dock') return;
  const sw = n.w * z, t = CHROME[n.kind === 'frame' ? 'frame' : 'node'];
  L.el!.classList.toggle('t-narrow', sw < t[0]); L.el!.classList.toggle('t-tiny', sw < t[1]);
}
function fitChromeAll(z = cam().z) { chromeZ = z; for (const id in live) if (S.nodes[id]) fitChrome(S.nodes[id], z); }
export function badgeOf(n: BoardNode): string {
  if (n.kind === 'frame' && n.owner && S.nodes[n.owner]) return '✦ ' + S.nodes[n.owner].name;
  if (n.kind === 'artifact') return n.head ? 'v ' + String(n.head).slice(0, 6) : '';
  if (n.kind === 'ghost') return n.alias ? 'copy' : n.journalDay && !n.noteId ? 'journal' : n.noteId ? 'note' : n.linkTitle ? 'link' : n.hardlink ? 'hardlink' : n.link ? 'symlink' : n.mount ? 'mount' : n.dir ? 'directory' : 'file';
  if (n.kind === 'term') return n.backend === 'pty' ? shellName(n) || 'shell' : 'inactive shell';
  if (n.kind === 'acp') return agentLabel(n.agent) + ' · ' + (live[n.id]?.backend?.stateText!() || (SESS[n.id]?.state || '…').replace(/_/g, ' '));
  if (n.kind === 'pdf') return n.pages ? `p. ${n.pos?.page || 1} / ${n.pages}` : 'pdf';
  return ({ buffer: 'page', ref: 'ref' } as Record<string, string>)[n.kind] || n.kind;
}
export function updateTitle(n: BoardNode) {
  const L = live[n.id]; if (!L?.hdr) return;
  const p = pathOf(n.id), i = p.lastIndexOf('/');
  $('.anc', L.hdr)!.textContent = i >= 0 ? p.slice(0, i + 1) : '';
  $('.name', L.hdr)!.textContent = n.name;
  $('.badge', L.hdr)!.textContent = badgeOf(n);
  renderTags(n, L);
  $('b', L.lod)!.textContent = p;
}
export const updateAllTitles = () => nodeList().forEach(updateTitle);
function rename(n: BoardNode, nameEl: HTMLElement) {
  const old = n.name;
  nameEl.contentEditable = 'true'; nameEl.focus();
  const r = document.createRange(); r.selectNodeContents(nameEl); const sel = getSelection()!; sel.removeAllRanges(); sel.addRange(r);
  const done = (commit: boolean) => {
    nameEl.contentEditable = 'false'; nameEl.onkeydown = nameEl.onblur = null;
    const v = nameEl.textContent.replace(/[\/›#@]/g, '-').trim();
    n.name = commit && v ? v : old;
    if (n.kind === 'frame') placeFrame(n); else updateAllTitles();
    renderTree(); dirty();
  };
  nameEl.onkeydown = ev => { ev.stopPropagation(); if (ev.key === 'Enter') { ev.preventDefault(); done(true); } if (ev.key === 'Escape') done(false); };
  nameEl.onblur = () => done(true);
}

function mountTerm(n: TermNode, L: LiveEntry) {
  if (n.backend !== 'pty') { L.body!.textContent = 'This card has no PTY. Create a shell to run commands.'; return; }
  const term = new V.Terminal({ fontFamily: MONO, fontSize: 13, lineHeight: 1.12, cursorBlink: true, scrollback: 5000, theme: termTheme(), allowProposedApi: true });
  const fit = new V.FitAddon(); term.loadAddon(fit);
  term.open(L.body!); L.term = term;
  L.fitNow = () => {
    if ((lastLod && S.nodes[n.id] === n) || !L.body!.clientWidth || !L.body!.isConnected) return;
    try { fit.fit(); } catch {}
    L.backend?.resize?.(term.cols, term.rows);
  };
  L.ro = new ResizeObserver(() => { clearTimeout(L.fitT); L.fitT = setTimeout(L.fitNow!, 40); });
  L.ro.observe(L.body!);
  term.textarea?.addEventListener('focus', () => L.backend?.resize?.(term.cols, term.rows));   // focus makes this tab the one that sizes the PTY
  L.fitNow();
  L.backend = new PtyBackend(n, term, L);
  term.onData(d => L.backend!.input(d));
}

function mountBuffer(n: PageNode, L: MountedLive) {
  if (FR.on) return frMountPage(n, L);   // an Edwin frame on the page's shared buffer (F-A27)
  roMountPage(n, L);   // no edwind: the page's text, read-only
}
function mountRef(n: RefNode, L: MountedLive) {
  const src = el('div', 'ref-src'); src.textContent = '↗ ' + (n.srcLabel || 'source'); src.title = 'Jump to the source';
  src.onclick = () => jumpRef(n);
  const pre = el('pre'); pre.textContent = n.text || '';
  L.body.append(src, pre);
}

// ------------------------------------------------------------------ dragging and node wiring
export function dragWith(ev: PointerEvent, handle: HTMLElement, items: { x: number; y: number }[], onMove: (e: PointerEvent) => unknown, onEnd?: (e: PointerEvent) => unknown) {
  const sx = ev.clientX, sy = ev.clientY, starts = items.map(m => ({ m, x: m.x, y: m.y }));
  handle.setPointerCapture(ev.pointerId);
  const mv = (e: PointerEvent) => { const dx = (e.clientX - sx) / cam().z, dy = (e.clientY - sy) / cam().z; for (const s of starts) { s.m.x = Math.round(s.x + dx); s.m.y = Math.round(s.y + dy); } onMove(e); };
  const up = (e: PointerEvent) => { handle.removeEventListener('pointermove', mv); handle.removeEventListener('pointerup', up); handle.removeEventListener('pointercancel', up); onEnd?.(e); dirty(); };
  handle.addEventListener('pointermove', mv); handle.addEventListener('pointerup', up); handle.addEventListener('pointercancel', up);
}
const RESIZING = { n: null } as { n: BoardNode | null; w0: number; h0: number; w: number; h: number };
// resizing a card. Free/pack: its own size. Tile: the drag changes that pane's share of the split it sits in (dwm's
// mfact for the first pane, its own factor for the others), the folder retiles live. Ribbon: width only.
function nodeResized(n: BoardNode) {
  const f = n.in && S.nodes[n.in] as FrameNode;
  if (f && f.mode === 'tile' && n.tile) {
    const t = n.tile, r = clamp((t.axis === 'x' ? n.w : n.h) / t.avail, 0.15, 0.85);
    if (t.first) f.mfact = r; else n.tfact = r;
    tileFolder(f); placeFrame(f); return;
  }
  place(n); if (f) relayout(f);
}
// resizing a folder. Pack: the dragged size is what the items must fit: rows re-flow, and when they still do not fit the
// items shrink together; below a deck's size the folder stacks. Tile: the panes retile into the new size. A deck
// dragged open un-stacks into the mode it had.
function frameResized(f: FrameNode) {
  const r = RESIZING;
  if (f.mode === 'stack') { if (r.w > DECK.w * 1.4 || r.h > DECK.h * 1.4) { const m = f.prevMode && f.prevMode !== 'stack' ? f.prevMode : 'pack'; setMode(f, m, true); f.fit = { w: r.w, h: r.h }; relayoutInner(f); } else { f.w = DECK.w; f.h = DECK.h; placeFrame(f); } return; }
  if (f.mode === 'pack' || f.mode === 'tile') {
    if (r.w < DECK.w * 0.9 && r.h < DECK.h * 0.9) { f.prevMode = f.mode; setMode(f, 'stack', true); toast(f.name + ' stacked: too small for its items. Drag the deck open to unstack.'); return; }
    if (f.mode === 'pack') f.fit = { w: f.w, h: f.h };
  }
  relayoutInner(f); if (f.in) relayout(S.nodes[f.in] as FrameNode);
}
function frameResizeEnd(f: FrameNode) { if (f.mode === 'free') { growFolder(f); placeFrame(f); } }
function resizeWith(handle: HTMLElement | null, n: BoardNode, minW: number, minH: number, onMove: () => unknown, axis = 'xy', onEnd?: () => unknown) {
  if (!handle) return;
  handle.addEventListener('pointerdown', ev => {
    if (ev.button !== 0) return; ev.stopPropagation(); ev.preventDefault();
    const sx = ev.clientX, sy = ev.clientY, w0 = n.w, h0 = n.h;
    handle.setPointerCapture(ev.pointerId); RESIZING.n = n; RESIZING.w0 = w0; RESIZING.h0 = h0;
    const mv = (e: PointerEvent) => { if (axis.includes('x')) n.w = Math.round(Math.max(minW, w0 + (e.clientX - sx) / cam().z)); if (axis.includes('y')) n.h = Math.round(Math.max(minH, h0 + (e.clientY - sy) / cam().z)); RESIZING.w = n.w; RESIZING.h = n.h; onMove(); renderLinks(); };
    const up = () => { handle.removeEventListener('pointermove', mv); handle.removeEventListener('pointerup', up); RESIZING.n = null; if (onEnd) onEnd(); SEP.keep = n; if (n.in && S.nodes[n.in]) relayout(S.nodes[n.in] as FrameNode, true); else separate(null, n); SEP.keep = null; deskColumnsAfter(n); restack(); renderLinks(); dirty(); };
    handle.addEventListener('pointermove', mv); handle.addEventListener('pointerup', up);
  });
}
// whether a pointer is down: a camera move waits for it to come up, so a drag that starts with a click never slides
const PDOWN: { on: boolean; then: (() => void) | null } = { on: false, then: null };
document.addEventListener('pointerdown', () => { PDOWN.on = true; PDOWN.then = null; }, true);
for (const t of ['pointerup', 'pointercancel']) document.addEventListener(t, () => { PDOWN.on = false; const f = PDOWN.then; PDOWN.then = null; if (f) setTimeout(f, 0); }, true);
function deactivate() {
  pdfQuoteJump?.finish();
  if (!activeId) return;
  live[activeId]?.el!.classList.remove('active');
  setActiveId(null);
  $$('#tp-list .tp-row.on').forEach(row => row.classList.remove('on'));
}
export function activate(id: string) {
  if (pdfQuoteJump && pdfQuoteJump.id !== id) pdfQuoteJump.finish();
  if (activeId && live[activeId]) live[activeId].el!.classList.remove('active');
  hashCancelRestore();
  setActiveId(id);
  const L = live[id]; if (!L) return;
  L.el!.classList.add('active');
  if (L.term) L.backend?.resize?.(L.term.cols, L.term.rows);   // the card the user looks at sizes its PTY
  if (L.el!.parentNode === nodesEl && +L.el!.style.zIndex < topZ) L.el!.style.zIndex = nextZ() as unknown as string;
  $$('#tp-list .tp-row').forEach(r => r.classList.toggle('on', r.dataset.id === id));
  L.backend?.maybeSeen?.();
  if (DESK.cur && VIEW === 'canvas' && !FOCUS.cur) {   // a columns desk scrolls to the selected column; under a pointer, once it is up (a drag first)
    const go = () => { if (activeId === id) columnsShow(deskColumnOf(S.nodes[id])); };
    if (PDOWN.on) PDOWN.then = go; else go();
  }
}
function wireNode(n: BoardNode, L: MountedLive, port: HTMLElement, rs: HTMLElement) {
  L.el.addEventListener('pointerdown', () => activate(n.id));
  L.hdr.addEventListener('pointerdown', ev => {
    if (ev.button !== 0 || (ev.target as HTMLElement).closest('button') || (ev.target as HTMLElement).isContentEditable) return;
    ev.preventDefault();
    if (ev.shiftKey) { ev.stopPropagation(); pickToggle(n.id); return; }
    const moved = { x: n.x, y: n.y };
    dragWith(ev, L.hdr, [n], e => { place(n); renderLinks(); hoverDrop(e, n); }, e => { if (n.x !== moved.x || n.y !== moved.y) { dropInto(n, e); deskColumnsAfter(n); } else clearDrop(); });
  });
  L.lod.addEventListener('pointerdown', ev => {  // far out, the snapshot card is the handle
    if (ev.button !== 0) return; ev.preventDefault(); activate(n.id);
    const moved = { x: n.x, y: n.y };
    dragWith(ev, L.lod, [n], e => { place(n); renderLinks(); hoverDrop(e, n); }, e => { if (n.x !== moved.x || n.y !== moved.y) dropInto(n, e); else clearDrop(); });
  });
  L.hdr.addEventListener('dblclick', ev => {
    if ((ev.target as HTMLElement).closest('button')) return;
    if ((ev.target as HTMLElement).classList.contains('name')) { rename(n, ev.target as HTMLElement); return; }
    jumpNode(n, 1);
  });
  for (const [h, axis] of [[rs, 'xy'], [$('.rse', L.el), 'x'], [$('.rsb', L.el), 'y']] as [HTMLElement | null, string][]) resizeWith(h, n, 200, 110, () => nodeResized(n), axis);
  port.addEventListener('pointerdown', ev => {
    if (ev.button !== 0) return; ev.stopPropagation(); ev.preventDefault();
    port.setPointerCapture(ev.pointerId);
    const p1 = { x: n.x + n.w / 2, y: n.y + n.h };
    const tmp = svgEl('path', { class: 'edge e-temp' }); edgesSvg.append(tmp);
    const mv = (e: PointerEvent) => { const w = evWorld(e); tmp.setAttribute('d', `M${p1.x},${p1.y} C${p1.x},${p1.y + 80} ${w.x},${w.y - 80} ${w.x},${w.y}`); };
    const up = (e: PointerEvent) => {
      port.removeEventListener('pointermove', mv); port.removeEventListener('pointerup', up); tmp.remove();
      const t = document.elementFromPoint(e.clientX, e.clientY)?.closest<HTMLElement>('.node');
      if (t && t.dataset.id !== n.id) {
        if (S.edges.some(x => x.from === n.id && x.to === t.dataset.id)) return toast('Those nodes are already linked.');
        S.edges.push({ id: uid('e'), from: n.id, to: t.dataset.id!, type: 'pipe' }); renderEdges(); dirty();
        toast('Pipe added. Select text and press ⇢ to send it. Click the label to change the edge type.');
      }
    };
    port.addEventListener('pointermove', mv); port.addEventListener('pointerup', up);
  });
}

// ------------------------------------------------------------------ node operations
export function viewCenterWorld() { return s2w(VW() / 2, VH() / 2); }
export type AddNodeArg = BoardNodeInit & { name: string; x: number; y: number; w: number; h: number };
export function addNode<N extends AddNodeArg>(n: N): N & BoardNode {
  n.id = n.id || uid('n');
  // A new item lands in whatever folder is under its top-left corner, unless the caller said where it belongs.
  if (!('in' in n)) { const t = containerAt(n.x + Math.min(40, n.w / 2), n.y + 20, new Set([n.id])); if (t && t.mode !== 'stack') n.in = t.id; }
  if (!n.in || !S.nodes[n.in]) delete n.in;
  if (n.in && (S.nodes[n.in] as FrameNode).mode === 'pack') n.order = 1e9;
  if (n._spawn !== false) n._spawn = true;   // made in this page: its first open may spawn (SEC-2), unless adopted; `_` keys are never saved
  deskJoin(n as BoardNode);
  S.nodes[n.id] = n as BoardNode; mount(n as BoardNode);
  const ne = live[n.id]?.el;   // R5: a card made now scales and fades in (not the cards a perspective builds)
  if (ne && n.kind !== 'frame' && BOOTED && !PERSP.building && !reduceMotion) { ne.classList.add('entering'); ne.addEventListener('animationend', () => ne.classList.remove('entering'), { once: true }); }
  SEP.keep = n as BoardNode; if (n.in) relayout(S.nodes[n.in] as FrameNode, true); else separate(null, n as BoardNode); SEP.keep = null;
  restack(); renderEdges(); activate(n.id); renderTree(); dirty(); return n as N & BoardNode;
}
// "New … here" (the right-click menu): the next newAt puts the item's top-left at this world point, in the folder under it.
// One shot: closing the shell picker or the address prompt without making the item drops it.
export const PLACE: { at: BoardPoint | null } = { at: null };
export function newAt<K extends NodeKind>(kind: K, extra: Partial<NodeOfKind<K>> = {}): NodeOfKind<K> {
  const at = PLACE.at; PLACE.at = null;
  if (at && !('in' in extra)) { const t = containerAt(at.x, at.y); extra = { in: t && t.mode !== 'stack' ? t.id : undefined, ...extra }; }
  const c = viewCenterWorld(), w = extra.w || (kind === 'frame' ? 760 : kind === 'buffer' ? 460 : 560), h = extra.h || (kind === 'frame' ? 460 : 320);
  const jitter = () => Math.round((Math.random() - .5) * 60);
  const count = Object.values(S.nodes).filter(m => m.kind === kind).length + 1;
  const names: Record<string, string> = { term: 'shell', buffer: 'page', frame: 'folder', acp: 'agent', artifact: 'artifact', web: 'web', sketch: 'sketch', image: 'image', pdf: 'paper' };
  const x = at ? Math.round(at.x) : Math.round(c.x - w / 2) + jitter(), y = at ? Math.round(at.y) : Math.round(c.y - h / 2) + jitter();
  return addNode({ kind, name: names[kind] + count, x, y, w, h, ...extra }) as NodeOfKind<K>;
}
// R5: a removed card leaves a plain ghost of its box that fades out; the card itself is gone at once.
function cardGhost(e: HTMLElement) {
  if (reduceMotion || !e.isConnected || e.classList.contains('stashed') || !e.classList.contains('node') || lastLod) return;
  const g = el('div', 'node-ghost'); for (const k of ['left', 'top', 'width', 'height', 'zIndex'] as const) g.style[k] = e.style[k];
  nodesEl.append(g); setTimeout(() => g.remove(), MOTION.fast + 40);
}
export function removeNode(id: string) {
  cancelCardFlight(id);
  focusClose(id);
  PICKED.delete(id); pickChip();
  const gone = S.nodes[id], parent = gone?.in && S.nodes[gone.in] as FrameNode;
  if (gone?.kind === 'frame') {
    if (gone.mode === 'stack') setMode(gone, gone.prevMode || 'free', true);
    for (const k of kidsOf(id)) { if (parent) k.in = parent.id; else delete k.in; }
  }
  const L = live[id];
  if (L) { pdfClose(L); if (gone?.adopted) L.backend?.dispose?.(); else L.backend?.kill?.(); L.ro?.disconnect(); clearTimeout(L.fitT); L.term?.dispose(); if (L.frame?.contentWindow) { HOSTS.delete(L.frame.contentWindow); frameTouchDrop(id); } if (FR.on) frUnmount(id); cardGhost(L.el!); L.el!.remove(); delete live[id]; }
  delete S.nodes[id]; DESK.mem.delete(id); for (const d of [...deskList(), DESK.smart].filter(Boolean) as Desk[]) { delete d.members[id]; if (d.saved) delete d.saved.members[id]; }
  if (S.sticky) { S.sticky = S.sticky.filter(x => x !== id); if (!S.sticky.length) delete S.sticky; } if (ovlHas({ id })) { OVL.ids = OVL.ids.filter(x => x !== id); delete OVL.saved[id]; viewSave(); }
  S.edges = S.edges.filter(e => e.from !== id && e.to !== id);
  S.strokes = S.strokes.filter(s => s.owner !== id);
  if (parent) relayout(parent, true);
  if (gone?.kind === 'buffer') blockCardsChanged(gone);
  restack(); renderEdges(); updateAllTitles(); renderTree(); dirty();
}
export function confirmSessionKill(n: BoardNode, L: LiveEntry): void {
  const backend = L.backend;
  if (!backend?.end) return toast('No live session.');
  openPicker('Kill session?', [
    { k: 'session', l: 'Cancel', run: () => {} },
    { k: 'session', l: 'Kill session', s: n.name + ' · this ends the running process', run: () => { if (L.backend === backend && (live[n.id] === L || live.$agents === L)) backend.end!(true); } },
  ]);
}
type SpawnChildInit = Pick<BoardNodeBase, 'id' | 'name' | 'x' | 'y' | 'w' | 'h' | 'in' | 'spawnFrom'> & { kind: NodeKind } & Partial<Pick<TermNode, 'backend' | 'cmd' | 'cwd' | 'env' | 'shell'> & Pick<AcpNode, 'agent'>>;
export function spawnChild(n: BoardNode, name?: string): SpawnChildInit {
  const kids = childrenOf(n.id, 'spawn'), k = kids.length, w = Math.min(n.w, 440), h = Math.min(n.h, 300);
  const child: SpawnChildInit = { id: uid('n'), kind: n.kind, name: name ? clean(name) : 'b' + (k + 1),
    x: n.x + k * (w + 40), y: n.y + n.h + 90, w, h, spawnFrom: n.id, in: n.agg && S.nodes[n.agg] ? n.agg : n.in };
  if (n.kind === 'term') {
    child.backend = 'pty';
    if (n.backend === 'pty') { child.cmd = n.cmd; child.env = { ...(n.env || {}) }; if (shellName(n)) child.shell = n.shell; }
  }
  if (n.kind === 'acp') { child.agent = n.agent; child.cwd = n.cwd; }   // a new session in the same folder, not a fork
  S.edges.push({ id: uid('e'), from: n.id, to: child.id, type: 'spawn' });
  addNode(child as AddNodeArg);
  const vis = w2s(child.x + child.w, child.y + child.h);
  if (vis.y > VH() - 40 || vis.x > VW()) { pushHistory(); const x0 = Math.min(n.x, child.x), y0 = n.y; animateTo(camTarget(x0, y0, Math.max(n.x + n.w, child.x + child.w) - x0, child.y + child.h - y0, cam().z)); }
  return child;
}
function selectionOf(n: BoardNode): string {
  const L = live[n.id];
  if (L.term) return L.term.getSelection();
  if (n.kind === 'buffer' && !FR.on) { const t = roText(n), r = roSelection(n as PageNode);   // the shown text: a file page shows its snap
    return !r ? '' : r[0] !== r[1] ? t.slice(r[0], r[1]) : new TextDoc(t).lineAt(r[0]).text; }
  if (n.kind === 'buffer') { const b = frBufOf(n); if (!b) return ''; if (b.markActive && b.mark != null && b.mark !== b.pt) return b.text.slice(Math.min(b.pt, b.mark), Math.max(b.pt, b.mark)); return new TextDoc(b.text).lineAt(b.pt).text; }
  if (n.kind === 'acp') { const s = getSelection(); return s && L.body!.contains(s.anchorNode) ? String(s) : ''; }
  if (n.kind === 'pdf') return pdfSel(n)?.text || '';
  return '';
}
async function pipeFrom(n: BoardNode) {
  const text = selectionOf(n);
  if (!text || !text.trim()) return toast(n.kind === 'buffer' ? 'Nothing to send on this line.' : n.kind === 'pdf' ? 'Select some text in the PDF first.' : 'Select some output in the terminal first.');
  const targets = childrenOf(n.id, 'pipe');
  if (!targets.length) return toast('No pipes from here yet. Drag the ● at the bottom edge onto another node.');
  const sent: BoardNode[] = [], refused: BoardNode[] = [];
  for (const t of targets) {
    const L = live[t.id]; if (!L) continue;
    if (t.kind === 'buffer') {   // a page that takes no edit (a file page with no edwind, a save still held) is not sent
      const ins = `\n*from ${pathOf(n.id)}:*\n\`\`\`\n${text.replace(/\s+$/, '')}\n\`\`\`\n`;
      const b = FR.on ? await frWhenWritable(t) : null;
      if (!(FR.on ? b && frEdit(b, [[b.text.length, '', ins]]) : pageEdit(t, pageText(t).length, pageText(t).length, ins))) { refused.push(t); continue; }
    } else if (t.kind === 'acp' && L.ta) {   // drafts into the composer, never sends
      L.ta.value = (L.ta.value ? L.ta.value + '\n' : '') + text; L.ta.focus();
    } else if (L.backend) {
      L.backend.input(text.replace(/\r?\n/g, '\r').replace(/\r$/, '') + (n.kind === 'buffer' ? '\r' : ''));
    }
    sent.push(t);
    L.el!.classList.remove('pulse'); void L.el!.offsetWidth; L.el!.classList.add('pulse');
    for (const e of S.edges) if (e.type === 'pipe' && e.from === n.id && e.to === t.id) flowPipe(e);
  }
  const no = refused.length ? `${sent.length ? '; ' : ''}not sent to ${refused.map(t => pathOf(t.id)).join(', ')}: ${FR.on ? 'it takes no edit yet' : RO_FILE}` : '';
  toast((sent.length ? `Sent ${text.split('\n').length} line(s) to ${sent.map(t => pathOf(t.id)).join(', ')}` : '') + no);
}
function refFrom(n: BoardNode) {
  const L = live[n.id]; let text = '', src: RefNode['src'], label: string;
  if (L.term) {
    text = L.term.getSelection(); if (!text.trim()) return toast('Select some output first.');
    const p = L.term.getSelectionPosition();
    const line = p ? p.start.y : 0, lines = p ? p.end.y - p.start.y + 1 : 1;
    src = { node: n.id, line, lines }; label = `${pathOf(n.id)} › L${line + 1}${lines > 1 ? '–' + (line + lines) : ''}`;
  } else if (n.kind === 'buffer' && !FR.on) {   // a read-only page: the text selected in it
    if (n.buf) return toast('A ref from this page needs edwind: its anchors live there.');   // only its snap is here
    const r = roSelection(n), st = pageState(n);
    if (!r || r[0] === r[1] || !st) return toast('Select some text first.');
    text = (n.text || '').slice(r[0], r[1]);
    const aid = roAnchorAdd(n, r[0], null);
    src = { node: n.id, aid }; label = fmtAddr(bufferAddress(n, st, r[0]));
  } else {
    const b = frBufOf(n), st = pageState(n);
    if (!b || !st || !b.markActive || b.mark == null || b.mark === b.pt) return toast('Select some text first.');
    const from = Math.min(b.pt, b.mark), to = Math.max(b.pt, b.mark);
    text = b.text.slice(from, to);
    const aid = frAnchorAdd(n as PageNode, from, null);
    src = { node: n.id, aid }; label = fmtAddr(bufferAddress(n, st, from));
  }
  const k = childrenOf(n.id, 'ref').length, lines = text.split('\n').length;
  const r: RefNode = { id: uid('n'), kind: 'ref', in: n.in, name: `${n.name}-ref${k + 1}`, text, src, srcLabel: label, x: n.x + n.w + 70, y: n.y + k * 50, w: 360, h: clamp(70 + lines * 18, 110, 320) };
  S.edges.push({ id: uid('e'), from: n.id, to: r.id, type: 'ref' });
  addNode(r);
}
function anchorAtCursor(n: PageNode) {
  if (!(FR.on ? n.buf : !n.buf)) return;
  ask('Name this anchor (address becomes ' + n.name + '#name)', '', name => {
    name = name.replace(/[^\w-]/g, '-');
    if (FR.on) frAnchorAdd(n, pagePoint(n), name);   // a shared marker (R9.12)
    else roAnchorAdd(n, pagePoint(n), name);
    toast(`Anchor ${n.name}#${name} set. It moves with the text.`);
  });
}

// ------------------------------------------------------------------ jumping
export function jumpNode(n: BoardNode, maxZ = 1, done?: () => unknown) {
  if (VIEW !== 'canvas') setView('canvas');
  leaveFocus();
  reveal(n); pushHistory(); activate(n.id);
  animateTo(camTarget(n.x, n.y, n.w, n.h, maxZ), done, n.id);
}
export function jumpBuffer(n: PageNode, pos: number) {
  if (VIEW === 'editor') return edOpen(n, pos);
  jumpNode(n, 1, () => {
    if (FR.on) { if (n.buf) frFocus(n, (f, b) => f.setPoint(Math.min(pos, b.text.length))); return; }
    roScrollTo(n, pos);
  });
}
function jumpRef(r: RefNode, onQuoteSettled?: () => void) {
  const n = S.nodes[r.src?.node]; if (!n) return toast('The source node is gone.');
  if (n.kind === 'pdf') return pdfJumpQuote(r, n, onQuoteSettled);
  if (r.src.aid) {
    const a = pageAnchors(n as PageNode).find(x => x.id === r.src.aid);
    return a ? jumpBuffer(n as PageNode, a.pos) : jumpNode(n);
  }
  jumpNode(n, 1, () => { const t = live[n.id]?.term; if (t) { t.scrollToLine(Math.max(0, r.src.line! - 2)); t.select(0, r.src.line!, t.cols * r.src.lines!); } });
}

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
function flowPipe(e: Edge) {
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
    const title = svgEl('title'); title.textContent = e.persp ? 'symlink on the host (follows the filesystem)' : 'Click to change type · Shift-click to delete'; lg.append(title);
    els.push(lg); edgeDrawn.set(e, { key, els }); out.push(...els);
    if (e.persp) continue;
    lg.addEventListener('pointerdown', ev => ev.stopPropagation());
    lg.addEventListener('click', ev => {
      ev.stopPropagation();
      if (ev.shiftKey) S.edges = S.edges.filter(x => x !== e);
      else e.type = ({ spawn: 'pipe', pipe: 'ref', ref: 'spawn' } as Record<string, EdgeType>)[e.type];
      renderEdges(); updateAllTitles(); dirty();
    });
  }
  // put back only what changed when the list keeps its order (a drag), else rebuild it
  const kids = edgesSvg.children;
  if (kids.length === out.length && out.every((x, i) => kids[i] === x || !x.isConnected)) out.forEach((x, i) => { if (kids[i] !== x) kids[i].replaceWith(x); });
  else edgesSvg.replaceChildren(...out);
}
export function renderLinks() { renderEdges(); renderShapes(); }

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
export function commitStroke(pts: [number, number, number][], sim: boolean, size: number): void {
  if (pts.length < 2) pts.push([pts[0][0] + 0.5, pts[0][1] + 0.5, pts[0][2]]);
  const xs = pts.map(p => p[0]), ys = pts.map(p => p[1]);
  const cx = (Math.min(...xs) + Math.max(...xs)) / 2, cy = (Math.min(...ys) + Math.max(...ys)) / 2;
  const s = { id: uid('s'), color: inkColor, size, sim, owner: null } as Stroke;
  const node = nodeAt(cx, cy);
  const sc = w2s(cx, cy), vr = viewport.getBoundingClientRect();
  const pos = node && node.kind === 'buffer' && cy > node.y + HDR ? pagePosAt(node, sc.x + vr.left, sc.y + vr.top) : null;
  if (node && node.kind === 'buffer' && pos != null && (FR.on || !node.buf)) {   // a file page's anchors are edwind's
    // Anchor to the line under the stroke's centre so the ink follows the text through edits and scrolling: a shared
    // marker at the line start (R9.12) drawn at the frame's line top, or the read-only page's own anchor.
    const aid = 'ink-' + s.id, text = pageText(node), ls = text.lastIndexOf('\n', pos - 1) + 1;
    if (FR.on) frAnchorAdd(node, ls, null, aid); else roAnchorAdd(node, ls, null, aid);
    const top = lineTopBody(node.id, aid);
    Object.assign(s, { owner: node.id, aid, pts: pts.map(([x, y, p]) => [x - node.x, y - node.y - HDR - top!, p]) });
  } else if (node) {
    Object.assign(s, { owner: node.id, pts: pts.map(([x, y, p]) => [x - node.x, y - node.y, p]) });
  } else {
    const f = frameAt(cx, cy);
    if (f) Object.assign(s, { owner: f.id, pts: pts.map(([x, y, p]) => [x - f.x, y - f.y, p]) });
    else s.pts = pts;
  }
  S.strokes.push(s); renderInk(s.owner); dirty();
}
function eraseAt(clientX: number, clientY: number) {
  const r = vpRect(), w = s2w(clientX - r.left, clientY - r.top), thr = 9 / cam().z;
  const shapeHit = S.shapes.filter(s => {   // only what is shown: a desk or a closed deck hides the rest
    if (shapeHidden(s)) return false;
    if (s.type !== 'arrow') return w.x >= s.x - thr && w.x <= s.x + s.w + thr && w.y >= s.y - thr && w.y <= s.y + s.h + thr;
    const { x1, y1, x2, y2 } = arrowEnds(s), dx = x2 - x1, dy = y2 - y1, t = clamp(((w.x - x1) * dx + (w.y - y1) * dy) / (dx * dx + dy * dy || 1), 0, 1);
    return Math.hypot(x1 + t * dx - w.x, y1 + t * dy - w.y) < thr;
  });
  if (shapeHit.length) { shapeHit.forEach(s => removeShape(s.id)); }
  const hit = S.strokes.filter(s => !inkHidden(s) && strokeWorldPts(s).some(([x, y]) => Math.hypot(x - w.x, y - w.y) < thr + s.size / 2));
  if (!hit.length) return;
  S.strokes = S.strokes.filter(s => !hit.includes(s));
  new Set(hit.map(s => s.owner)).forEach(o => renderInk(o || null));
  dirty();
}
function startInk(ev: PointerEvent, erasing: boolean | number) {
  const pid = ev.pointerId;
  viewport.setPointerCapture(pid);
  const r = viewport.getBoundingClientRect();
  if (erasing) {
    eraseAt(ev.clientX, ev.clientY);
    const mv = (e: PointerEvent) => { if (e.pointerId !== pid) return; if (barrel(e)) { up(e); grabPan(e); } else eraseAt(e.clientX, e.clientY); };
    const up = (e: PointerEvent) => { if (e.pointerId !== pid) return; viewport.removeEventListener('pointermove', mv); viewport.removeEventListener('pointerup', up); viewport.removeEventListener('pointercancel', up); };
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
$('#st-copy')!.onclick = () => copyText($('#st-buf-text')!.textContent);
let addrRaf = 0;
viewport.addEventListener('pointermove', e => {
  if (addrRaf) return;
  addrRaf = requestAnimationFrame(() => {
    addrRaf = 0;
    if (!S) return;   // a pointer over the page before the board has loaded
    const w = evWorld(e), n = nodeAt(w.x, w.y);
    $('#st-addr')!.textContent = canvasAddr(w.x, w.y) + (n ? '  ·  ' + pathOf(n.id) : '');
  });
});

// ------------------------------------------------------------------ viewport input: ink, pan, pinch, wheel
// Touch: two fingers move the camera wherever they land, over cards too (the pinch zooms, both fingers pan); one
// finger keeps its meaning (bare canvas pans, a card scrolls or drags its own content). The second finger takes the
// camera only when the first holds nothing: a finger that drags a card, a handle or ink keeps it. A one-finger pan
// glides on after the lift.
const TOUCH = new Map<number, BoardPoint>(), CAPTURED = new Map<number, EventTarget | null>();   // every finger on the canvas → { x, y }; pointer → the element holding it
const holdTouch = (e: TouchEvent) => { if (pinch && e.touches.length > 1) { e.preventDefault(); e.stopPropagation(); } };   // no card scrolls under a pinch
viewport.addEventListener('gotpointercapture', e => CAPTURED.set(e.pointerId, e.target), true);
viewport.addEventListener('lostpointercapture', e => { if (CAPTURED.get(e.pointerId) === e.target) CAPTURED.delete(e.pointerId); }, true);
// A double tap with one finger (the recommended answer to F-A26's open question): on bare canvas it zooms in 2× about the
// finger, on a folder's own area it fits the folder. A touch never makes a page by double tap; "New page here" is the
// long-press menu's (F-A34). A tap: down and up within 300 ms and 12 px; the second within 350 ms and 30 px of the first.
const TAP = { id: -1, down: 0, x0: 0, y0: 0, on: null as Element | null, t: -1e9, x: 0, y: 0, touchAt: -1e9 };
const tapGround = (t: Element | null): boolean => !!t && (t === viewport || t === world || t.classList.contains('fgrid') || t.classList.contains('frame'));
function doubleTap(t: Element, sx: number, sy: number) {
  const f = t.classList.contains('frame') ? S.nodes[(t as HTMLElement).dataset.id!] : null;
  pushHistory();
  if (f) { activate(f.id); return animateTo(camTarget(f.x, f.y - LABEL_H, f.w, f.h + LABEL_H, 1)); }
  const r = viewport.getBoundingClientRect(), x = sx - r.left, y = sy - r.top, w = s2w(x, y), z = clamp(cam().z * 2, 0.08, 3);
  animateTo({ z, x: w.x - x / z, y: w.y - y / z });
}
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
const isChrome = (t: EventTarget | null) => (t as Element).closest('.hdr button, .port, .rs, .flabel, .elabel, .deck');
// middle-drag and Alt-drag pan from anywhere, also over a terminal or editor body, and never paste (Linux primary selection)
const MID = { at: -Infinity };   // not 0: performance.now() starts at 0, and a paste in the first 600 ms was swallowed
// F-A31: a pen's barrel button (middle or right; the eraser end is button 5) pans like the middle button, hovering or
// touching, and never inks. A stroke that gains a barrel button becomes a pan and drops its ink. A tip that lands
// within 250 ms and 24 px of where a pen pan ended carries the pan on: a driver that splits barrel and tip leaves no dot.
const PEN = { at: -Infinity, end: -Infinity, x: 0, y: 0 };
const barrel = (ev: PointerEvent) => ev.pointerType === 'pen' && !(ev.buttons & 32) && (ev.button === 1 || ev.button === 2 || (ev.buttons & 6) !== 0);
const penResume = (ev: PointerEvent) => ev.pointerType === 'pen' && ev.button === 0 && performance.now() - PEN.end < 250 && Math.hypot(ev.clientX - PEN.x, ev.clientY - PEN.y) < 24;
const panGrab = (ev: PointerEvent) => !FOCUS.cur && ev.pointerType !== 'touch' && (ev.button === 1 || barrel(ev) || penResume(ev) || (ev.button === 0 && ev.altKey && !ev.ctrlKey && !ev.metaKey));
function grabPan(ev: PointerEvent) {   // this pointer, already captured or about to be, moves the camera until it lifts
  MID.at = performance.now(); camStop(); GLIDE.ok = false;
  if (ev.pointerType === 'pen') PEN.at = MID.at;
  try { viewport.setPointerCapture(ev.pointerId); } catch {}
  pointers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY }); viewport.classList.add('panning');
}
viewport.addEventListener('pointerdown', ev => {
  if (!panGrab(ev)) return;
  ev.preventDefault(); ev.stopPropagation(); grabPan(ev);
}, true);
for (const t of ['mousedown', 'mouseup', 'auxclick', 'click'] as const) viewport.addEventListener(t, ev => { if (ev.button === 1) { ev.preventDefault(); ev.stopPropagation(); MID.at = performance.now(); } }, true);
viewport.addEventListener('contextmenu', ev => { if (performance.now() - PEN.at < 600) ev.preventDefault(); }, true);   // a right-button barrel opens no menu
window.addEventListener('paste', ev => { if (performance.now() - MID.at < 600) { ev.preventDefault(); ev.stopPropagation(); } }, true);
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

const pointers = new Map<number, { x: number; y: number; x0?: number; y0?: number }>();
let space = false, pinch: { d: number; mx: number; my: number } | null = null;
viewport.addEventListener('pointerdown', ev => {
  const bg = ev.target === viewport || ev.target === world || (ev.target as Element).classList.contains('fgrid') || (ev.target as Element).classList.contains('frame');
  if (FOCUS.cur) return;
  if (pointers.has(ev.pointerId)) return;  // already grabbed by the middle/Alt pan above
  if (!(ev.button === 1 || space || (bg && (ev.button === 0 || ev.pointerType === 'touch')))) return;
  ev.preventDefault();
  if (bg && ev.button === 0 && ev.shiftKey && !space) { marquee(ev); return; }
  if (bg && ev.button === 0 && PICKED.size) pickClear();
  if (bg && ev.button === 0) deactivate();
  if (bg && selShape) { selShape = null; renderShapes(); }
  camStop();
  viewport.setPointerCapture(ev.pointerId);
  pointers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY, x0: ev.clientX, y0: ev.clientY });
  viewport.classList.add('panning');
  if (pointers.size === 1) { GLIDE.ok = ev.pointerType === 'touch'; GLIDE.trail = []; }
  if (pointers.size === 2) startPinch();
});
function startPinch() { const [a, b] = [...pointers.values()]; pinch = { d: Math.hypot(a.x - b.x, a.y - b.y) || 1, mx: (a.x + b.x) / 2, my: (a.y + b.y) / 2 }; GLIDE.ok = false; }
viewport.addEventListener('pointermove', ev => {
  const p = pointers.get(ev.pointerId); if (!p) return;
  if (pointers.size === 1) {
    cam().x -= (ev.clientX - p.x) / cam().z; cam().y -= (ev.clientY - p.y) / cam().z; applyCam();
    if (GLIDE.ok) GLIDE.trail.push([ev.timeStamp, ev.clientX, ev.clientY]);
  }
  p.x = ev.clientX; p.y = ev.clientY;
  pinchStep();
});
function pinchStep() {
  if (pointers.size !== 2 || !pinch) return;
  const [a, b] = [...pointers.values()], d = Math.hypot(a.x - b.x, a.y - b.y), mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
  cam().x -= (mx - pinch.mx) / cam().z; cam().y -= (my - pinch.my) / cam().z;
  zoomAt(mx, my, d / pinch.d); pinch = { d, mx, my };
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
const FTOUCH = { ids: new Map<string, number>(), next: -1000, ports: new Map<number, MessagePort>() };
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
function frameTouchDrop(nodeId: string) {
  for (const [key, id] of FTOUCH.ids) if (key.startsWith(nodeId + ':')) { FTOUCH.ids.delete(key); FTOUCH.ports.delete(id); TOUCH.delete(id); if (pointers.delete(id)) pinch = null; }
  if (!TOUCH.size) viewport.classList.remove('touching');
  if (!pointers.size) viewport.classList.remove('panning');
}
// The frames whose fingers the pinch holds hear {t:'pinch', on:true}; the others, and all of them after it, on:false.
function framePinchSay() {
  const on = new Set([...pointers.keys()].filter(id => id < 0 && pinch).map(id => FTOUCH.ports.get(id)));
  for (const p of new Set(FTOUCH.ports.values())) try { p.postMessage({ t: 'pinch', on: on.has(p) }); } catch {}
}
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
viewport.addEventListener('dblclick', ev => {
  const bg = ev.target === viewport || ev.target === world || (ev.target as Element).classList.contains('fgrid');
  if (!bg || tool !== 'select' || performance.now() - TAP.touchAt < 800) return;   // a finger's double tap zooms (doubleTap)
  const r = viewport.getBoundingClientRect(), w = s2w(ev.clientX - r.left, ev.clientY - r.top);
  const count = nodeList().filter(m => m.kind === 'buffer').length + 1;
  const n = addNode({ kind: 'buffer', name: 'note' + count, x: Math.round(w.x - 20), y: Math.round(w.y - 20), w: 420, h: 260, text: '# note' + count + '\n\n- ' });
  setTimeout(() => focusEnd(n), 30);
});

// ------------------------------------------------------------------ toolbar
export function setTool(t: string) {
  setToolName(t);
  $$('[data-tool]').forEach(b => b.classList.toggle('on', b.dataset.tool === t));
  viewport.classList.toggle('tool-pen', t === 'pen'); viewport.classList.toggle('tool-erase', t === 'erase'); viewport.classList.toggle('tool-shape', SHAPE_TOOLS.has(t)); viewport.classList.toggle('tool-area', t === 'area');
}
$$('[data-tool]').forEach(b => b.onclick = () => setTool(b.dataset.tool!));
$$('.sw').forEach(b => b.onclick = () => { setInkColor(b.dataset.color!); $$('.sw').forEach(x => x.classList.toggle('on', x === b)); if (tool === 'select') setTool('pen'); });
$('#add-artifact')!.onclick = () => newArtifact('artifact' + (nodeList().filter(n => n.kind === 'artifact').length + 1));
$('#add-web')!.onclick = () => askName('Address', 'https://', u => newWeb(u));
$('#add-acp')!.onclick = () => newAgentCard();
$('#add-sketch')!.onclick = () => newSketch();
$('#open-today')!.onclick = () => openToday();
$('#add-shell')!.onclick = () => pickShell(shell => newAt('term', { backend: 'pty', env: {}, ...(shell ? { shell } : {}) }));
// The server's shells (/api/info.shells); the default is the last one picked on this device, else the server's default.
const SHELL_KEY = 'wb-shell';
export function shellDefault(): string | undefined { const sh = INFO?.shells || [], last = store.get(SHELL_KEY); return sh.includes(last!) ? last! : INFO?.defaultShell; }
function pickShell(then: (shell?: string) => unknown) {
  const sh = INFO?.shells || [];
  if (sh.length < 2) return then(sh[0]);
  const d = shellDefault(), order = sh.includes(d!) ? [d!, ...sh.filter(x => x !== d)] : sh;
  openPicker('Shell', order.map(x => ({ k: 'shell', l: x, s: x === INFO!.defaultShell ? 'default' : '', run: () => { store.set(SHELL_KEY, x); then(x); } })));
}
function newPage() { const n = newAt('buffer', { text: '# untitled\n\n- ' }); pageSetText(n, `# ${n.name}\n\n- `); }
$('#add-frame')!.onclick = () => {
  if (VIEW !== 'canvas') setView('canvas');
  const n = newAt('frame', { mode: 'free', shape: 'folder' });
  setTimeout(() => rename(n, $('.fname', live[n.id].el)!), 400);
};
$('#open-palette')!.onclick = () => { PICK = null; openPalette(''); };
$('#open-help')!.onclick = () => { $('#help')!.hidden = false; };
$('#help-close')!.onclick = () => { $('#help')!.hidden = true; };
$('#reset-board')!.onclick = ev => confirmDel(ev.currentTarget as HTMLElement, () => {
  meshClose();
  for (const id in live) { if (id !== 'dock' && S.nodes[id]?.adopted) live[id].backend?.dispose?.(); else live[id].backend?.kill?.(); }
  setBoard(null!); clearTimeout(saveT);
  SAVE.leaving = true;   // a deliberate wipe: a 412 reloads too
  fetch('/api/board', { method: 'PUT', redirect: 'manual', headers: { 'Content-Type': 'application/json', 'If-Match': BOARD_ETAG! }, body: '{"v":0}' }).finally(() => location.reload());
});
registerPersistence();

// ------------------------------------------------------------------ palette
// ------------------------------------------------------------------ command palette: fuzzy search over everything you can open or do
const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent || '');
export const keyLabel = (k: string | undefined) => (k || '').replace(/Mod-/g, IS_MAC ? '⌘' : 'Ctrl-').replace(/Alt-/g, IS_MAC ? '⌥' : 'Alt-');
// fzf-style: every query character must appear in order; runs, word starts and prefixes score higher.
function fuzzy(q: string, s: string): { score: number; idx: number[] } | null {
  if (!q) return { score: 0, idx: [] };
  const t = s.toLowerCase(); let qi = 0, score = 0, last = -2; const idx: number[] = [];
  for (let i = 0; i < t.length && qi < q.length; i++) {
    if (t[i] !== q[qi]) continue;
    let b = 1; if (i === last + 1) b += 5; if (i === 0 || /[\s\/\-_›.:#@(]/.test(t[i - 1])) b += 8;
    score += b; idx.push(i); last = i; qi++;
  }
  if (qi < q.length) return null;
  if (t.startsWith(q)) score += 12;
  return { score: score - t.length * 0.03 - idx[0] * 0.2, idx };
}
const CMDS: PaletteItem[] = [];
// keys: a label, or @command to show where web/keys.ts binds that command (so the palette follows the keymaps)
export function cmd(title: string, run: () => unknown, keys = '', when: (() => unknown) | null = null) {
  const kc = keys[0] === '@' ? keys.slice(1) : null;
  CMDS.push({ k: 'command', l: title, get keys() { return kc ? WBKeys.whereIs(kc, LEADERS[leaderName()].key) : keys; }, run, when, cmd: true });
}
const activeFolder = () => { const a = S.nodes[activeId!]; return a ? (a.kind === 'frame' ? a : (a.in && S.nodes[a.in]) as FrameNode | null) : null; };
function onCanvas(fn: () => unknown): () => void { return () => { if (VIEW !== 'canvas') setView('canvas'); fn(); }; }
/* What the palette shows while a picker is open: its prompt and items, where it opened as a menu, and what had the keys. */
interface PalettePick { prompt: string; items: PaletteItem[]; at: BoardPoint | null; ret: HTMLElement | null }
let PICK: PalettePick | null = null;  // a sub-list the palette shows instead of everything (pick a folder, a page name…)
// at {x, y}: the palette opens there as a menu (the right-click menu), clamped to the window, with no scrim. The menu
// remembers what had the keys (a terminal, an Edwin frame) and closing it gives them back, unless the pick moved them
export function openPicker(prompt: string, items: PaletteItem[], at: BoardPoint | null = null) {
  const a = document.activeElement as HTMLElement | null, ret = at && a && a !== document.body && !a.closest('#palette') ? a : null;
  PICK = { prompt, items, at, ret }; openPalette(''); ($('#pal-in') as HTMLInputElement).placeholder = prompt;
}
export function palSearch(q: string): PaletteItem[] {
  const out: PaletteItem[] = [], raw = q.trim(), ql = raw.toLowerCase();
  if (PICK) return rank(PICK.items, ql);
  if (q.startsWith('>save')) {
    const name = q.slice(5).trim();
    return [{ k: 'view', l: name ? `Save this view as “${name}”` : 'Type a name for this view', run: () => { if (!name) return; S.views[name] = { ...cam() }; dirty(); toast(`View “${name}” saved. Find it in the palette.`); } }];
  }
  if (q.startsWith('>')) return rank(CMDS.filter(c => !c.when || c.when()), ql.slice(1).trim(), true);
  // exact addresses first: page › heading ¶n, Folder/B3, @x,y
  if (q.includes('›') || /¶\s*\d/.test(q)) { const r = resolveBufferAddress(q); if (r) out.push({ k: 'position', l: fmtAddr(bufferAddress(r.node, pageState(r.node)!, r.pos)), s: 'buffer address', run: () => jumpBuffer(r.node, r.pos), score: 1e6 }); }
  let m = raw.match(/^(.+)\/([A-Za-z]{1,2})(\d{1,3})$/);
  if (m) { const f = findFolder(m[1]); if (f) { const cx = f.x + colIndex(m[2]) * GRID, cy = f.y + (+m[3] - 1) * GRID; out.push({ k: 'cell', l: `${f.name}/${m[2].toUpperCase()}${m[3]}`, s: 'folder cell', score: 1e6, run: onCanvas(() => { pushHistory(); animateTo(camTarget(cx, cy, GRID, GRID, 1.6)); }) }); } }
  m = raw.match(/^@\s*(-?\d+)\s*,\s*(-?\d+)$/);
  if (m) out.push({ k: 'point', l: `@${m[1]},${m[2]}`, s: 'world coordinates', score: 1e6, run: onCanvas(() => { leaveFocus(); pushHistory(); animateTo(camTarget(+m[1] - 200, +m[2] - 150, 400, 300, cam().z)); }) });
  const cands: PaletteItem[] = [];
  for (const n of nodeList()) cands.push({ k: n.kind === 'term' ? 'shell' : n.kind === 'buffer' ? 'page' : n.kind, l: pathOf(n.id), s: (folderPath(n) ? folderPath(n) + '/' : '') + (deskOff(n) ? ' (not on this desk)' : stashed(n) ? ' (in a deck)' : ''), run: () => (n.kind === 'buffer' && VIEW === 'editor' ? edOpen(n) : jumpNode(n)) });
  for (const f of frameList()) cands.push({ k: 'folder', l: fullPath(f) + '/', s: `${f.mode || 'free'} · ${kidsOf(f.id).length} item(s)`, run: () => jumpFolder(f) });
  for (const n of nodeList()) {
    const pst = n.kind === 'buffer' && pageState(n); if (!pst) continue;
    for (const a of pageAnchors(n)) if (a.label) cands.push({ k: 'anchor', l: `${n.name}#${a.label}`, s: fmtAddr(bufferAddress(n, pst, a.pos)), run: () => jumpBuffer(n, a.pos) });
  }
  for (const [name, v] of Object.entries(S.views)) cands.push({ k: 'view', l: name, s: `saved view · ${Math.round(v.z * 100)}%`, run: onCanvas(() => { leaveFocus(); pushHistory(); animateTo(v); }) });
  if (!ql) {
    const recent = (S.recentCmds || []).map(t => CMDS.find(c => c.l === t)).filter(c => c && (!c.when || c.when())) as PaletteItem[];
    return [...recent.map(c => ({ ...c, s: 'recent' })), ...cands.slice(0, 30)];
  }
  const ranked = rank([...cands, ...CMDS.filter(c => !c.when || c.when())], ql);
  if (ql.length >= 3) {
    for (const n of nodeList()) {
      if (n.kind === 'buffer' && pageState(n)) {
        const st = pageState(n)!, low = st.doc.toString().toLowerCase(); let i = low.indexOf(ql), c = 0;
        while (i >= 0 && c++ < 3) { ranked.push({ k: 'text', l: fmtAddr(bufferAddress(n, st, i)), s: 'match in page', run: (p => () => jumpBuffer(n, p))(i) }); i = low.indexOf(ql, i + 1); }
      } else if (live[n.id]?.term) {
        const L = live[n.id], b = L.term!.buffer.active;
        for (let i = b.length - 1, c = 0; i >= 0 && c < 2; i--) {
          const t = b.getLine(i)?.translateToString(true) || '';
          if (t.toLowerCase().includes(ql)) { c++; ranked.push({ k: 'output', l: `${pathOf(n.id)} › L${i + 1}`, s: t.trim().slice(0, 60), run: (line => () => jumpNode(n, 1, () => L.term!.scrollToLine(Math.max(0, line - 3))))(i) }); }
        }
      }
    }
  }
  return [...out, ...ranked].slice(0, 60);
}
function rank(list: PaletteItem[], ql: string, keepOrder?: boolean): PaletteItem[] {
  if (!ql) return keepOrder ? list.slice() : list.slice(0, 60);
  const scored: (PaletteItem & { score: number })[] = [];
  for (const it of list) { const f = fuzzy(ql, it.l); if (f) scored.push({ ...it, idx: f.idx, score: f.score + (it.cmd ? 0 : 0.5) }); }
  return scored.sort((a, b) => b.score - a.score).slice(0, 60);
}
function openPalette(prefill: string) {
  const P = $('#palette')!, box = $('.pal', P)!, at = PICK?.at;
  P.hidden = false; const i = $('#pal-in') as HTMLInputElement; i.value = prefill; i.placeholder = PICK ? PICK.prompt : 'Search pages, shells, folders… or > for commands';
  i.focus(); i.setSelectionRange(prefill.length, prefill.length); renderPalette();
  P.classList.toggle('at', !!at); box.style.left = box.style.top = '';
  if (at) { const r = box.getBoundingClientRect(); box.style.left = clamp(at.x + 2, 16, innerWidth - r.width - 16) + 'px'; box.style.top = clamp(at.y + 2, 16, innerHeight - r.height - 16) + 'px'; }
}
$('#palette')!.addEventListener('pointerdown', (e: PointerEvent) => { if (e.target === e.currentTarget && (e.currentTarget as HTMLElement).classList.contains('at')) closeOverlays(); });   // a menu closes on a press outside it
function closeOverlays() {
  const ret = PICK?.ret;
  $$('.overlay').forEach(o => o.hidden = true); PICK = null;
  if (ret) setTimeout(() => {   // after the press that closed it (its mousedown moves focus) and after the pick's own run
    const a = document.activeElement;
    if (!ret.isConnected || $$('.overlay').some(o => !o.hidden) || (a && a !== document.body && a !== $('#pal-in'))) return;   // a picker or prompt the pick opened keeps them
    const L = ret.closest('.xterm') && Object.values(live).find(L => L?.term?.element?.contains(ret));
    L ? L.term!.focus() : ret.focus({ preventScroll: true });
  });
  const p = PLACE.at; if (p) setTimeout(() => { if (PLACE.at === p) PLACE.at = null; });   // a pick made from the closing palette runs first
}
function hl(text: string, idx?: number[]): DocumentFragment {
  const f = document.createDocumentFragment(); if (!idx?.length) { f.append(text); return f; }
  const set = new Set(idx); let buf = '';
  for (let i = 0; i < text.length; i++) {
    if (set.has(i)) { if (buf) f.append(buf); buf = ''; const b = document.createElement('mark'); b.textContent = text[i]; f.append(b); } else buf += text[i];
  }
  if (buf) f.append(buf); return f;
}
function renderPalette() {
  palItems = palSearch(($('#pal-in') as HTMLInputElement).value); palSel = 0;
  const list = $('#pal-list')!; list.replaceChildren();
  palItems.forEach((it, i) => {
    const d = el('div', 'pi' + (i === palSel ? ' sel' : '')); d.setAttribute('role', 'option');
    d.innerHTML = '<span class="k"></span><span class="l"></span><span class="s"></span><kbd class="pk"></kbd>';
    $('.k', d)!.textContent = it.k!; $('.l', d)!.append(hl(it.l, it.idx)); $('.s', d)!.textContent = it.s || ''; $('.pk', d)!.textContent = keyLabel(it.keys);
    d.onclick = () => runItem(it);
    list.append(d);
  });
  if (!palItems.length) list.append(Object.assign(el('div', 'pal-hint'), { innerHTML: 'No match. Type <code>&gt;</code> for commands, or a path, <code>Folder/B3</code>, <code>page › heading ¶2</code>, <code>page#anchor</code>, <code>@x,y</code>.' }));
}
function runItem(it: PaletteItem) {
  if (it.cmd) { const r = S.recentCmds = (S.recentCmds || []).filter(t => t !== it.l); r.unshift(it.l); r.length = Math.min(r.length, 5); dirty(); }
  const keep = it.keepOpen; if (!keep) closeOverlays(); it.run();
}
let palItems: PaletteItem[] = [], palSel = 0;
$('#pal-in')!.addEventListener('input', renderPalette);
$('#pal-in')!.addEventListener('keydown', (e: KeyboardEvent) => {
  const move = (d: number) => { palSel = clamp(palSel + d, 0, palItems.length - 1); $$('#pal-list .pi').forEach((x, i) => x.classList.toggle('sel', i === palSel)); $$('#pal-list .pi')[palSel]?.scrollIntoView({ block: 'nearest' }); };
  if (e.key === 'ArrowDown' || (e.ctrlKey && ['n', 'j'].includes(e.key.toLowerCase()))) { e.preventDefault(); move(1); }
  else if (e.key === 'ArrowUp' || (e.ctrlKey && ['p', 'k'].includes(e.key.toLowerCase()))) { e.preventDefault(); move(-1); }
  else if (e.key === 'Enter') { e.preventDefault(); const it = palItems[palSel]; if (it) runItem(it); else closeOverlays(); }
});
export function askName(label: string, value: string, cb: (v: string) => unknown) { ask(label, value, cb); }
function pickFolder(prompt: string, cb: (f: FrameNode | null) => unknown) {
  openPicker(prompt, [{ k: 'canvas', l: '(loose on the canvas)', run: () => cb(null) }, ...frameList().map(f => ({ k: 'folder', l: fullPath(f) + '/', s: f.mode || 'free', run: () => cb(f) }))]);
}

// Every action in the app is a command here. Keys show what is bound; the palette is the way to find the rest.
{
  const VN: Record<string, string> = { canvas: 'Canvas', ranger: 'Navigator (ranger)', graph: 'Graph', editor: 'Editor', outline: 'Outline', tasks: 'Tasks', agents: 'Agents' };
  ['canvas', 'ranger', 'graph', 'editor', 'outline', 'tasks', 'agents'].forEach(v => cmd(`View: ${VN[v]}`, () => setView(v), '@view.' + v));  // Review is registered with its view
}
cmd('Toggle folder tree', () => toggleTree(), '@tree.toggle');
cmd('Toggle the docked terminal', () => toggleDockTerm(), '@dock.toggle');
cmd('Side pane: wider', () => { toggleSide(true); setPaneW((S.paneW || PANE_W) + 80, true); }, '@pane.wider');
cmd('Side pane: narrower', () => { toggleSide(true); setPaneW((S.paneW || PANE_W) - 80, true); }, '@pane.narrower');
cmd('Side pane: reset width', () => setPaneW(PANE_W, true));
for (const [t, name, key] of [['select', 'select and move', 'V'], ['area', 'select an area (ink, shapes, cards)', 'S'], ['rect', 'rectangle', 'R'], ['diamond', 'diamond', 'D'], ['ellipse', 'ellipse', 'O'], ['arrow', 'arrow', 'A'], ['pen', 'pen', 'P'], ['text', 'text', 'T'], ['erase', 'eraser', 'E']])
  cmd(`Tool: ${name}`, onCanvas(() => setTool(t)), '@tool.' + t);
cmd('Selection: remove it (ink, shapes, cards)', onCanvas(() => removeSelection()), '@selection.remove', () => PICKED.size > 0 || SEL.strokes.size > 0 || SEL.shapes.size > 0);
cmd('Selection → sketch card', onCanvas(() => sketchFromSelection()), '', () => SEL.strokes.size > 0);
cmd('Undo the last removal', () => removeUndo(), '', () => !!REMOVE_UNDO);
for (const c of ['ink', 'red', 'blue']) cmd(`Ink colour: ${c}`, onCanvas(() => { $(`.sw[data-color="${c}"]`)!.click(); }));
cmd('Show or hide drawing tools', () => toggleDock('draw'));
cmd('Show or hide the add bar', () => toggleDock('new'));
cmd('New agent card…', onCanvas(() => newAgentCard()), '', () => (INFO?.agents || []).length);
{
  const acpActive = () => S.nodes[activeId!]?.kind === 'acp' ? live[activeId!]?.backend : null;
  cmd('Agent: start a new session in the active card (ends the current one)', () => acpActive()?.restart!(), '', () => !!acpActive());
  cmd('Agent: end the active card\'s session (the card stays, ↻ revives)', () => { const n = S.nodes[activeId!], L = live[activeId!]; if (n && L) confirmSessionKill(n, L); }, '', () => !!acpActive()?.sum?.alive);
}
cmd('New browser window…', onCanvas(() => $('#add-web')!.click()));
cmd('New sketch (write on it with the pen)', onCanvas(() => newSketch()));
cmd('Paste onto the canvas: an image, text or copied cards', onCanvas(() => pasteFromClipboard()), '@clip.paste');
cmd('New image from a file…', onCanvas(() => imageFromFile()));
cmd('Open a PDF from this device…', onCanvas(() => pdfFromDevice()));
cmd('Open a PDF on the host…', () => askName('Path of the PDF on the host', '', p => pdfFromPath(p.trim())));
cmd('Ink: copy as PNG (the selected strokes, or the active sketch card)', () => sketchCopy('png', SEL.strokes.size ? null : S.nodes[activeId!]), '', () => SEL.strokes.size > 0 || S.nodes[activeId!]?.kind === 'sketch');
cmd('Ink: copy as SVG (the selected strokes, or the active sketch card)', () => sketchCopy('svg', SEL.strokes.size ? null : S.nodes[activeId!]), '', () => SEL.strokes.size > 0 || S.nodes[activeId!]?.kind === 'sketch');
cmd('PDF: find in the active PDF…', () => pdfFindAsk(S.nodes[activeId!] as PdfNode), '', () => S.nodes[activeId!]?.kind === 'pdf');
cmd('PDF: quote the selection', () => pdfQuote(S.nodes[activeId!] as PdfNode), '', () => S.nodes[activeId!]?.kind === 'pdf');
cmd('New shell', onCanvas(() => $('#add-shell')!.click()));
cmd('New page…', () => askName('New page name', '', name => openPage(name)));
cmd('New folder…', () => askName('New folder name', '', name => { if (VIEW !== 'canvas') setView('canvas'); const n = newAt('frame', { mode: 'free', shape: 'folder' }) as FrameNode; n.name = clean(name); placeFrame(n); renderTree(); dirty(); }));
cmd('Open today’s journal', () => openToday());
cmd('Move the active item to a folder…', () => { const n = S.nodes[activeId!]; pickFolder(`Move ${n.name} to…`, f => adopt(n, f, null)); }, '', () => !!S.nodes[activeId!]);
cmd('Rename the active item…', () => { const n = S.nodes[activeId!]; askName('Rename ' + n.name, n.name, v => { n.name = clean(v); n.kind === 'frame' ? placeFrame(n) : updateAllTitles(); renderTree(); dirty(); }); }, '', () => !!S.nodes[activeId!]);
cmd('Branch the active shell or agent', () => spawnChild(S.nodes[activeId!]), '', () => ['term', 'agent', 'acp'].includes(S.nodes[activeId!]?.kind as string));
cmd('Compact everything', onCanvas(() => compact('all')), '@compact', () => !PICKED.size);
cmd('Compact the selection', onCanvas(() => compact('selection')), '@compact', () => PICKED.size > 0);
cmd('Select all items in the view', onCanvas(() => { for (const n of Object.values(S.nodes)) if (!stashed(n) && !n.in) pickToggle(n.id, true); }));
cmd('Clear the selection', () => pickClear(), '@esc', () => PICKED.size > 0);
cmd('Undo layout change', () => layoutUndo(), '@undo.layout', () => !!LAYOUT_UNDO);
for (const m of ['free', 'pack', 'tile', 'stack'] as FrameMode[]) cmd(`Folder: ${m}`, () => setMode(activeFolder()!, m), '', () => !!activeFolder());
cmd('Folder: pull the walls in to fit', () => setMode(activeFolder()!, 'free'), '', () => activeFolder()?.mode === 'free' || !activeFolder()?.mode && !!activeFolder());
cmd('Folder: change shape', () => { const f = activeFolder()!; f.shape = FSHAPES[(FSHAPES.indexOf(f.shape || 'folder') + 1) % FSHAPES.length]; placeFrame(f); dirty(); }, '', () => !!activeFolder());
cmd('Fit everything', onCanvas(() => fitAll()), '@fit');
cmd('Save this view as…', () => setTimeout(() => openPalette('>save '), 0));
cmd('Back to the previous view', onCanvas(() => cameraHistory(camBack, camFwd)), '@camera.back');
cmd('Export as JSON Canvas', async () => { syncBuffers(); ($('#ex-text') as HTMLTextAreaElement).value = await toJsonCanvas(); $('#export-box')!.hidden = false; });
cmd('Theme: Modus Operandi (light)', () => setTheme('light'));
cmd('Theme: Modus Vivendi (dark)', () => setTheme('dark'));
cmd('Theme: follow the system', () => setTheme('auto'));
cmd('Help: keys and gestures', () => { $('#help')!.hidden = false; }, '@help');

// ------------------------------------------------------------------ keyboard (DESIGN §6.4)
// One capture listener walks the layers of web/keys.ts, innermost first: leader, transient (an overlay, hints, arrange),
// interior (the card or field that has the keyboard), view, place, global. A card gets every key it needs before the
// board looks at it (K2), and leader Esc takes the keyboard back out of any card (K3).
const typing = () => { const a = document.activeElement; return a && (a.matches('input, textarea, [contenteditable="true"]') || a.closest('.xterm, .edwin-frame')); };
function keyInterior(a: Element | null = document.activeElement) {
  if (!a || a === document.body || a === document.documentElement || a === viewport) return null;
  if (a.closest('.xterm')) return 'term';
  if (a.closest('.edwin-frame')) return 'edwin';   // an Edwin frame owns every key but the leader (edwind spec R9.7, F-A27)
  if (a.tagName === 'IFRAME') return 'frame';
  if (a.matches('.pdf-pages')) return 'pdf';
  if (a.matches('input, textarea, select, [contenteditable="true"]')) return 'text';
  if (a.matches('button, a[href], summary')) return 'control';
  return null;
}
export function keyContext(): WBKeyContext {
  const ov = $$('.overlay').find(o => !o.hidden);
  const transient = HINTS.on ? 'hints' : ARR.on ? 'arrange' : OVW.on ? 'overview' : RING.on ? 'ring' : ov ? (ov.id === 'palette' ? 'palette' : 'dialog') : null;
  return { transient, interior: transient ? null : keyInterior(), view: VIEW, place: FOCUS.cur ? 'tab' : WS.cur ? 'workspace' : 'board' };
}
const VIEW_KEYFN: Record<string, (e: KeyboardEvent) => unknown> = { ranger: e => !e.ctrlKey && !e.metaKey && !e.altKey && rgKey(e), tasks: e => !e.ctrlKey && !e.metaKey && !e.altKey && brainTasksKey(e.key), review: e => reviewKey(e) };
window.addEventListener('keydown', (e: KeyboardEvent) => {
  if (LEADER.pass) return;
  if (VIEW === 'tasks' && $('#v-tasks dialog[open]')) return;   // native modal owns focus, Escape and form keys
  const k = WBKeys.keyName(e); if (!k) return;
  if (e.repeat && (LEADER.on || k === leaderKeyName())) { e.preventDefault(); e.stopPropagation(); return; }   // a held leader is one press: its auto-repeat would pass the key through
  if (LEADER.on) { e.preventDefault(); e.stopPropagation(); leaderKey(k, e); return; }
  if (k === leaderKeyName()) { e.preventDefault(); e.stopPropagation(); leaderOpen(); return; }
  for (const s of WBKeys.resolve(keyContext(), k)) {
    if (s.pass) return;
    if (s.swallow) { e.preventDefault(); e.stopPropagation(); return; }
    if (s.fn) { if (VIEW_KEYFN[s.fn](e)) { e.preventDefault(); e.stopPropagation(); return; } continue; }
    const f = KC[s.cmd];
    if (!f) { console.warn('key ' + k + ': no command ' + s.cmd); return; }
    if (f(e, k) === false) return;   // the command did nothing: the browser keeps the key (Tab moves focus, Ctrl-Z undoes text)
    e.preventDefault(); e.stopPropagation(); return;
  }
}, true);
window.addEventListener('keyup', (e: KeyboardEvent) => { if (e.key === ' ') space = false; });
// a keyup that happens in another window or tab, or inside a frame, never comes here: leaving the page lets go of Space
window.addEventListener('blur', () => { space = false; });
document.addEventListener('visibilitychange', () => { space = false; });

// ------------------------------------------------------------------ sketch shapes (Excalidraw-style)
export const SHAPE_TOOLS = new Set(['rect', 'diamond', 'ellipse', 'arrow', 'text']);
let rsShapes: import('roughjs/bin/svg').RoughSVG | null = null, selShape: string | null = null;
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
function shapeHidden(s: Shape): boolean {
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
function bindTarget(x: number, y: number, except?: string): BoardNode | Shape | null {
  const n = nodeAt(x, y); if (n && n.id !== except) return n;
  for (let i = S.shapes.length - 1; i >= 0; i--) { const s = S.shapes[i]; if (s.type !== 'arrow' && s.id !== except && x >= s.x && x <= s.x + s.w && y >= s.y && y <= s.y + s.h) return s; }
  return null;
}
function startShape(ev: PointerEvent) {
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
function editShapeText(s: Shape) {
  const ta = document.createElement('textarea'); ta.className = 'text-edit'; ta.setAttribute('aria-label', 'Shape label');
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
  ta.addEventListener('keydown', (ev: KeyboardEvent) => { ev.stopPropagation(); if (ev.key === 'Escape' || (ev.key === 'Enter' && (ev.metaKey || ev.ctrlKey))) ta.blur(); });
}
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
  ev.stopPropagation(); const s = S.shapes.find(x => x.id === g.dataset.id); if (s) editShapeText(s);
});
registerTools();

// ------------------------------------------------------------------ navigator: ranger-style Miller columns over folders and files
// Workspace folders and items, plus the files on each host.
// Keys follow ranger: h j k l, gg G, / filter, space mark, dd cut, pp paste, yp copy path, r rename, S shell here.
/* The navigator's state: the directory shown, the selection in each, the filter, marks, the cut list, a pending key
   sequence, a cache of listings and previews (null while loading), the home directory and the bookmarks. */
interface RgState {
  dir: string; sel: Record<string, number>; filter: string; filtering?: boolean; marks: Set<string>; clip: { keys: string[] } | null;
  seq: string; fs: Record<string, RgEntry[] | string | null>; home?: string | null; bm: Record<string, string>;
}
export const RG: RgState = { dir: 'root', sel: {}, filter: '', marks: new Set(), clip: null, seq: '', fs: {}, home: null, bm: {} };
export const FS_PREFIX = 'fs:';
const rgHome = () => RG.home || '~';
const isFs = (k: string) => k.startsWith(FS_PREFIX);
function rgEntryOf(n: BoardNode): RgEntry { return { key: n.id, name: n.name, kind: n.kind, dir: n.kind === 'frame', n }; }
function rgSort(list: RgEntry[]): RgEntry[] {
  if (list.length < 2) return list;
  const byName = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' }).compare;
  return list.sort((a, b) => Number(b.dir) - Number(a.dir) || byName(a.name, b.name));
}
function rgEntries(key: string): RgEntry[] {
  if (key === 'root') {
    const roots = Object.values(S.nodes).filter(n => !n.in || !S.nodes[n.in]).map(rgEntryOf);
    return [...rgSort(roots), { key: FS_PREFIX + rgHome(), name: '~ files', kind: 'fsdir', dir: true, fsroot: true },
      ...allHosts().map(h => ({ key: FS_PREFIX + '@' + h.name + ':~', name: '@' + h.name + ' files', kind: 'fsdir', dir: true, fsroot: true, host: h })),
      ...rgPerspRoots()];
  }
  if (isFs(key)) return rgFsList(key.slice(FS_PREFIX.length));
  if (/^(tag|note|journal|link|attn):/.test(key)) return rgRelList(key);
  return S.nodes[key] ? rgSort(kidsOf(key).map(rgEntryOf)) : [];
}
function rgFsList(path: string): RgEntry[] {
  const c = RG.fs[path];
  if (c === undefined) {
    RG.fs[path] = null;
    const { h, p: rel } = fsSplit(path), pre = h ? '@' + h.name + ':' : '';
    hFetch(h, '/api/ls?path=' + encodeURIComponent(rel)).then(r => r.ok ? r.json() : Promise.reject(r.status)).then(j => {
      if (rel === '~' && !h && !RG.home) RG.home = j.path;
      RG.fs[path] = j.entries.map((e: LsEntry) => ({ key: FS_PREFIX + pre + j.path.replace(/\/$/, '') + '/' + e.name, name: e.name, kind: e.dir ? 'fsdir' : 'file', dir: e.dir, size: e.size, mtime: e.mtime, link: e.link, host: h, meta: e.mount ? 'mount' : e.nlink! > 1 ? 'hardlink ×' + e.nlink : e.link ? '→ ' + e.link : undefined, ino: e.ino, dev: e.dev, nlink: e.nlink, mount: e.mount }));
      if (rel === '~') { RG.fs[pre + j.path] = RG.fs[path]; if (RG.dir === FS_PREFIX + pre + '~') RG.dir = FS_PREFIX + pre + j.path; }
      renderRanger();
    }).catch(() => { RG.fs[path] = []; renderRanger(); });
  }
  return RG.fs[path] as RgEntry[] | null || [];
}
function rgParent(key: string): string | null {
  if (key === 'root') return null;
  if (/^(tag|note|journal|link|attn):/.test(key)) return rgRelParent(key);
  if (isFs(key)) { const raw = key.slice(FS_PREFIX.length), m = raw.match(/^(@[^:]+:)?([\s\S]*)$/)!, pre = m[1] || '', p = m[2]; if (p === '/' || p === '~') return 'root'; const up = p.replace(/\/[^/]+\/?$/, '') || '/'; return FS_PREFIX + pre + up; }
  const n = S.nodes[key]; return n?.in && S.nodes[n.in] ? n.in : 'root';
}
function rgLabel(key: string): string {
  if (key === 'root') return 'workspace';
  if (/^(tag|note|journal|link|attn):/.test(key)) return keyToAddr(key);
  if (isFs(key)) return keyToAddr(key);
  return S.nodes[key] ? fullPath(S.nodes[key]) : '?';
}
const rgList = () => { const all = rgEntries(RG.dir), f = RG.filter.toLowerCase(); return f ? all.filter(e => fuzzy(f, e.name)) : all; };
function rgCur() { const l = rgList(); const i = clamp(RG.sel[RG.dir] ?? 0, 0, Math.max(0, l.length - 1)); RG.sel[RG.dir] = i; return { list: l, i, e: l[i] }; }
const RG_GLYPH: Record<string, string> = { frame: '▸', fsdir: '▸', file: '·', buffer: '¶', term: '$', acp: '✦', ref: '❝', artifact: '◧', persp: '⊳', itag: '#', inote: '¶', iblock: '§', ijournal: '▸', ghost: '◌', iattn: '!' };
function rgRow(e: RgEntry, on: boolean, cur?: boolean): HTMLElement {
  const r = el('div', 'rg-row' + (on ? ' on' : '') + (e.dir ? ' dir' : '') + (RG.marks.has(e.key) ? ' marked' : '') + (RG.clip?.keys.includes(e.key) ? ' cut' : '') + (e.n && stashed(e.n) ? ' dim' : ''));
  r.innerHTML = '<span class="g"></span><span class="nm"></span><span class="mt"></span>';
  $('.g', r)!.textContent = e.n?.kind === 'frame' ? FICON[e.n.mode || 'free'] : RG_GLYPH[e.kind] || '·';
  $('.nm', r)!.textContent = e.name;
  $('.mt', r)!.textContent = e.n?.kind === 'frame' ? String(kidsOf(e.key).length) : e.n ? badgeOf(e.n) : e.meta != null ? e.meta : e.dir ? '' : e.size != null ? fmtSize(e.size) : '';
  if (e.attn === 'bad') r.classList.add('bad');
  r.dataset.key = e.key;
  return r;
}
const fmtSize = (b: number) => b < 1024 ? b + ' B' : b < 1048576 ? (b / 1024).toFixed(1) + ' K' : (b / 1048576).toFixed(1) + ' M';
function rgBacklinks(box: HTMLElement, title: string) {
  const bl = backlinksOfTitle(title); if (!bl.length) return;
  const h = el('div', 'rg-meta', '← ' + bl.length + ' backlink' + (bl.length === 1 ? '' : 's')); box.append(h);
  for (const b of bl.slice(0, 40)) { const r = el('div', 'rg-row rg-bl'); r.innerHTML = '<span class="rg-nm"></span><span class="rg-meta2"></span>'; $('.rg-nm', r)!.textContent = b.title + ':' + b.line; $('.rg-meta2', r)!.textContent = b.text.slice(0, 80); r.onclick = () => b.page ? edOpen(b.page, lineFrom(b.page, b.line)) : b.note ? noteOpen({ ...b.note, line: b.line }) : null; box.append(r); }
}
const lineFrom = (n: BoardNode, line: number) => { const st = pageState(n); if (!st) return undefined; const doc = st.doc; return doc.line(clamp(line, 1, doc.lines)).from; };
function rgPreview(e: RgEntry | undefined) {
  const box = $('#rg-prev')!; box.replaceChildren();
  if (!e) return;
  if (e.dir) { const l = rgEntries(e.key); box.append(...l.slice(0, 200).map(x => rgRow(x, false))); if (!l.length) box.append(el('div', 'rg-empty', isFs(e.key) && RG.fs[e.key.slice(3)] === null ? 'loading…' : 'empty')); return; }
  const pre = el('pre', 'rg-text');
  if (e.note) { const meta = el('div', 'rg-meta'); meta.textContent = [keyToAddr(e.key), e.note.path + (e.note.line > 1 ? ':' + e.note.line : ''), (e.note.tags || []).map(t => '#' + t).join(' ')].filter(Boolean).join(' · '); pre.textContent = e.note.body || '(empty)'; box.append(meta, pre); if (e.note.kind === 'file') rgBacklinks(box, e.note.title); return; }
  const ln = typeof e.link === 'object' ? e.link : null;   // a link view's entry; a symlink's link is its target, a string, and it previews as a file
  if (ln) { const meta = el('div', 'rg-meta'); meta.textContent = keyToAddr(e.key) + (ln.page ? ' · board page' : ln.note ? ' · ' + ln.note.path : ' · no page yet'); pre.textContent = ln.page ? pageText(ln.page).slice(0, 1200) : ln.note ? (ln.note.body || '(empty)') : 'Enter creates the page.'; box.append(meta, pre); rgBacklinks(box, ln.title); return; }
  if (e.n) {
    const n = e.n, L = live[n.id];
    if (n.kind === 'buffer') pre.textContent = pageText(n);
    else if (L?.term) pre.textContent = termLines(L, 60).join('\n');
    else if (n.kind === 'acp') pre.textContent = L?.backend?.text!(60) || '';
    else pre.textContent = (n as RefNode).text || '';
    const meta = el('div', 'rg-meta'); meta.textContent = [badgeOf(n), folderPath(n) ? 'in ' + folderPath(n) + '/' : 'loose on the canvas', (n as TermNode).cwd && n.kind === 'term' ? 'cwd ' + n.cwd : ''].filter(Boolean).join(' · ');
    box.append(meta, pre); return;
  }
  const path = e.key.slice(FS_PREFIX.length);
  const k = 'cat:' + path;
  if (RG.fs[k] === undefined) { RG.fs[k] = null; const fp = fsSplit(path); hFetch(fp.h, '/api/cat?path=' + encodeURIComponent(fp.p)).then(r => r.json()).then(j => { RG.fs[k] = j.text; if (rgCur().e?.key === e.key) rgPreview(e); }).catch(() => { RG.fs[k] = '(cannot read)'; }); }
  pre.textContent = RG.fs[k] as string | null ?? 'loading…'; box.append(pre);
}
export function renderRanger() {
  if (VIEW !== 'ranger' || !S) return;
  const { list, i, e } = rgCur(), par = rgParent(RG.dir);
  const pc = $('#rg-parent')!; pc.replaceChildren();
  if (par) { const pl = rgEntries(par); pc.append(...pl.map(x => rgRow(x, x.key === RG.dir))); }
  const cc = $('#rg-cur')!; cc.replaceChildren(...list.map((x, j) => rgRow(x, j === i, true)));
  if (!list.length) cc.append(el('div', 'rg-empty', RG.filter ? 'no match for “' + RG.filter + '”' : 'empty'));
  cc.querySelector('.on')?.scrollIntoView({ block: 'nearest' }); pc.querySelector('.on')?.scrollIntoView({ block: 'nearest' });
  rgPreview(e);
  $('#rg-path')!.textContent = rgLabel(RG.dir) + (e ? (RG.dir === 'root' ? ' › ' : '/') + e.name : '');
  const info = [];
  if (e?.n?.kind === 'frame') info.push(`folder · ${e.n.mode || 'free'} · ${e.n.shape || 'folder'}`); else if (e?.n) info.push(badgeOf(e.n)); else if (e) info.push(e.dir ? 'directory' : 'file' + (e.size != null ? ' · ' + fmtSize(e.size) : ''));
  if (e?.n && tagsOf(e.n).length) info.push(tagsOf(e.n).map(t => '#' + t).join(' '));
  info.push(`${list.length ? i + 1 : 0}/${list.length}`);
  if (RG.marks.size) info.push(`${RG.marks.size} marked`);
  if (RG.clip) info.push(`${RG.clip.keys.length} cut — pp pastes`);
  if (RG.filtering || RG.filter) info.push(`filter: ${RG.filter}${RG.filtering ? '▏' : ''}`);
  if (RG.seq) info.push(RG.seq + '…');
  $('#rg-info')!.textContent = info.join('   ');
}
export function rgGo(key: string, selKey?: string) {
  hashCancelRestore();
  RG.dir = key; RG.filter = ''; RG.filtering = false;
  if (selKey) { const j = rgEntries(key).findIndex(x => x.key === selKey); if (j >= 0) RG.sel[key] = j; }
  renderRanger();
}
function rgOpen(e: RgEntry | undefined, canvas?: boolean) {
  if (!e) return;
  if (e.dir && !canvas) return rgGo(e.key);
  if (e.n?.kind === 'frame') return jumpFolder(e.n);
  if (e.n && e.kind === 'iattn' && MODE.v === 'phone') return focusOpen(e.n);   // F-A13: a full-screen card, not a pan of the canvas viewer
  if (e.n) return e.n.kind === 'buffer' && !canvas ? edOpen(e.n) : jumpNode(e.n);
  if (e.note) return noteOpen(e.note);
  if (e.go) return e.go();
  toast('Files show in the preview. S opens a shell in this directory.');
}
const rgTargets = () => { const { e } = rgCur(); return RG.marks.size ? [...RG.marks] : e ? [e.key] : []; };
function rgShellHere() {
  const { e } = rgCur(), fsh = isFs(RG.dir) ? fsSplit(RG.dir.slice(3)) : null, fsDir = fsh ? fsh.p : null, folder = !isFs(RG.dir) && RG.dir !== 'root' ? S.nodes[RG.dir] : null;
  setView('canvas');
  const c = viewCenterWorld(), w = 560, h = 320;
  const n = addNode({ kind: 'term', backend: 'pty', shell: shellDefault(), name: 'sh' + (nodeList().filter(m => m.kind === 'term').length + 1), env: {}, ...freeSpot(c.x - w / 2, c.y - h / 2, w, h), w, h,
    cwd: fsDir || undefined, in: folder ? folder.id : undefined });
  jumpNode(n, 1, () => live[n.id]?.term?.focus());
}
function rgSelect(j: number): void {
  if (j !== RG.sel[RG.dir]) hashCancelRestore();
  RG.sel[RG.dir] = j; renderRanger();
}
function rgKey(e: KeyboardEvent): boolean {
  const k = e.key, { list, i, e: cur } = rgCur();
  if (RG.filtering) {
    if (k === 'Escape') { RG.filter = ''; RG.filtering = false; }
    else if (k === 'Enter') RG.filtering = false;
    else if (k === 'Backspace') RG.filter = RG.filter.slice(0, -1);
    else if (k.length === 1) { RG.filter += k; RG.sel[RG.dir] = 0; }
    else return false;
    renderRanger(); return true;
  }
  const seq = RG.seq + k; RG.seq = '';
  const sel = (j: number) => rgSelect(clamp(j, 0, Math.max(0, list.length - 1)));
  const half = Math.max(1, Math.floor(($('#rg-cur')!.clientHeight / 30) / 2));
  if (seq === 'gg') return sel(0), true;
  if (seq === 'gh') return rgGo(FS_PREFIX + rgHome()), true;
  if (seq === 'gw' || seq === 'gr') return rgGo('root'), true;
  if (seq === 'ga') return askName('Address (board:/path · fs:@host/dir · note:Title#Heading · tag:x · journal:2026/10/10 · link:Page)', keyToAddr(RG.dir), v => goAddr(v)), true;
  if (seq === 'dd') { const keys = rgTargets().filter(x => !isFs(x) && S.nodes[x]); if (keys.length) { RG.clip = { keys }; RG.marks.clear(); toast(`${keys.length} item(s) cut. Go to a folder and press pp.`); } return renderRanger(), true; }
  if (seq === 'pp') {
    if (!RG.clip) return toast('Nothing cut. Mark with space, then dd.'), true;
    if (isFs(RG.dir)) return toast('Workspace items go into folders, not file directories.'), true;
    const t = RG.dir === 'root' ? null : S.nodes[RG.dir] as FrameNode;
    for (const key of RG.clip.keys) { const n = S.nodes[key]; if (n && n !== t) adopt(n, t, null, true); }
    toast(`Moved ${RG.clip.keys.length} item(s) to ${t ? fullPath(t) + '/' : 'the canvas'}`); RG.clip = null; return renderRanger(), true;
  }
  if (seq === 'yp') { if (cur) copyText(cur.n ? (cur.n.kind === 'frame' ? fullPath(cur.n) + '/' : pathOf(cur.n.id)) : cur.key.slice(3)); return true; }
  if (seq === 'DD') { const keys = rgTargets().filter(x => S.nodes[x]); keys.forEach(removeNode); RG.marks.clear(); toast(`Deleted ${keys.length} item(s)`); return renderRanger(), true; }
  if (seq[0] === 'm' && seq.length === 2) { RG.bm[seq[1]] = RG.dir; S.rgBookmarks = RG.bm; dirty(); toast(`Bookmark ${seq[1]} → ${rgLabel(RG.dir)}`); return true; }
  if (seq[0] === "'" && seq.length === 2) { const d = RG.bm[seq[1]]; if (d) rgGo(d); else toast('No bookmark ' + seq[1]); return true; }
  if (seq === ']d') return journalStep(1), true;
  if (seq === '[d') return journalStep(-1), true;
  if (['g', 'd', 'p', 'y', 'D', 'm', "'", ']', '['].includes(k) && seq.length === 1) { RG.seq = k; renderRanger(); return true; }
  switch (k) {
    case 'j': case 'ArrowDown': return sel(i + 1), true;
    case 'k': case 'ArrowUp': return sel(i - 1), true;
    case 'G': case 'End': return sel(list.length - 1), true;
    case 'Home': return sel(0), true;
    case 'PageDown': return sel(i + half * 2), true;
    case 'PageUp': return sel(i - half * 2), true;
    case 'h': case 'ArrowLeft': case 'Backspace': { const p = rgParent(RG.dir); if (p) rgGo(p, RG.dir); return true; }
    case 'l': case 'ArrowRight': case 'Enter': rgOpen(cur); return true;
    case 'o': rgOpen(cur, true); return true;
    case 'e': if (cur?.n?.kind === 'buffer') edOpen(cur.n); return true;
    case '/': RG.filtering = true; RG.filter = ''; renderRanger(); return true;
    case ' ': if (cur) { RG.marks.has(cur.key) ? RG.marks.delete(cur.key) : RG.marks.add(cur.key); } return sel(i + 1), true;
    case 'v': list.forEach(x => (RG.marks.has(x.key) ? RG.marks.delete(x.key) : RG.marks.add(x.key))); return renderRanger(), true;
    case 'Escape': RG.marks.clear(); RG.clip = null; RG.filter = ''; return renderRanger(), true;
    case 'r': if (cur?.n) askName('Rename ' + cur.n.name, cur.n.name, v => { cur.n!.name = clean(v); cur.n!.kind === 'frame' ? placeFrame(cur.n) : updateAllTitles(); renderTree(); renderRanger(); dirty(); }); return true;
    case '+': if (!isFs(RG.dir)) askName('New folder name', '', v => { const par = RG.dir === 'root' ? null : S.nodes[RG.dir] as FrameNode; const c = viewCenterWorld(); const f = addNode({ kind: 'frame', name: clean(v), ...freeSpot(c.x - 300, c.y - 160, 600, 320), w: 600, h: 320, mode: 'free', shape: 'folder', in: undefined }); if (par) adopt(f, par, null, true); setView('ranger'); rgGo(RG.dir, f.id); }); return true;
    case 'n': if (!isFs(RG.dir)) askName('New page name', '', v => { const par = RG.dir === 'root' ? null : S.nodes[RG.dir] as FrameNode; const p = openPage(v, null, true); if (par && p.in !== par.id) adopt(p, par, null, true); setView('ranger'); rgGo(RG.dir, p.id); }); return true;
    case 'S': rgShellHere(); return true;
    case '1': case '2': case '3': case '4': case '5': if (cur?.n?.kind === 'frame') { setMode(cur.n, ['free', 'pack', 'tile', 'stack'][+k - 1] as FrameMode || 'tile'); renderRanger(); } return true;
    case 'f': if (cur?.n) { cur.n.kind === 'frame' ? wsEnter(cur.n) : focusOpen(cur.n); } return true;
    case '?': $('#help')!.hidden = false; return true;
  }
  return false;
}
$('#rg-cur')!.addEventListener('click', (e: MouseEvent) => { const r = (e.target as Element).closest('.rg-row') as HTMLElement | null; if (!r) return; const l = rgList(), j = l.findIndex(x => x.key === r.dataset.key); if (j >= 0) { rgSelect(j); if (MODE.v === 'phone' && l[j].kind === 'iattn' && l[j].n) rgOpen(l[j]); } });   // F-A13: on a phone one tap opens an Attention card
$('#rg-cur')!.addEventListener('dblclick', (e: MouseEvent) => { const r = (e.target as Element).closest('.rg-row'); if (r) rgOpen(rgCur().e); });
$('#rg-parent')!.addEventListener('click', (e: MouseEvent) => { const r = (e.target as Element).closest('.rg-row') as HTMLElement | null; if (!r) return; const p = rgParent(RG.dir); if (p) rgGo(p, r.dataset.key); });
$('#rg-prev')!.addEventListener('click', (e: MouseEvent) => { const r = (e.target as Element).closest('.rg-row') as HTMLElement | null; const cur = rgCur().e; if (r && cur?.dir) rgGo(cur.key, r.dataset.key); });

// ------------------------------------------------------------------ docked terminal: a shell in the side pane
export function sideTab() {
  S.sideTab = 'term';
  if (!S.dockTerm) { S.dockTerm = { id: 'dock', kind: 'term', name: 'dock', backend: 'pty', env: {}, _spawn: BOOTED } as TermNode; if (shellDefault()) S.dockTerm.shell = shellDefault(); dirty(); }
  if (!live.dock) { live.dock = { el: $('#side-term')!, body: $('#side-term-body')!, hdr: null }; mountTerm(S.dockTerm, live.dock); }
  setTimeout(() => { live.dock.term?.focus(); live.dock.fitNow?.(); }, 60);
}
function toggleDockTerm() {
  const open = document.body.classList.contains('side-open');
  if (open) toggleSide(false); else { toggleSide(true); sideTab(); }
}

// ------------------------------------------------------------------ agents on the mesh: every session the hub runs or is told of (§3.8.3, F-A47)
// Observed sessions from /rpc: observed replaces, observed_put upserts, observed_gone deletes.
export const OBS: Record<string, ObservedSession> = {};
const MESH: { open: string | null; ended: boolean; facts: boolean; collapsed: Set<string>; graph: string; topo: string; t: number } = { open: null, ended: false, facts: false, collapsed: new Set(), graph: '', topo: '', t: 0 };
const MESH_ROWS = new Map<string, HTMLElement>(), MESH_GROUPS = new Map<string | null, HTMLElement>();
const meshByTask = $<HTMLInputElement>('#mesh-by-task')!;
export const MESH_PANE: { row: string | null; hubKey: string; actions: string; node: TermNode | AcpNode | null; attach: string; committed: boolean; terminal: boolean; rows: string[] } =
  { row: null, hubKey: '', actions: '', node: null, attach: '', committed: false, terminal: false, rows: [] };
// The hub session an observed one runs in: its WB_SESSION, believed only from the host that session is on.
export function obsSess(o: ObservedSession): SessionSummary | null {
  // A subagent can inherit the enclosing hub sid even when its parent was never reported.
  if (!o.wbSession || o.parent) return null;
  const s = SESS[o.wbSession];
  return s && s.host === o.host ? s : null;
}
export function obsPut(o: ObservedSession | undefined, was = o && OBS[o.id]?.state): void {
  if (!o?.id) return;
  OBS[o.id] = o; meshChanged();
  const sess = obsSess(o), card = sess?.kind === 'acp' && S?.nodes[sess.sid]?.kind === 'acp' ? sess.sid : null;
  if (!obsCarded(sess)) attnSignal(card || o.id, was, o.state, card ? undefined : meshName(o));   // under its card's sid, so the hub saying the same next is not a second signal
}
// A session some harness reports that waits for you and that no waiting agent card already stands for.
export function obsWaits(r: MeshRow): boolean { return !!r.obs && meshBad(r) && !obsCarded(r.sess); }
// An agent card whose own session waits already says so: in the Attention list and in the out-of-page signal.
function obsCarded(sess: SessionSummary | null): boolean { return !!sess && sess.kind === 'acp' && ACP_BAD.has(sess.state) && S?.nodes[sess.sid]?.kind === 'acp'; }
// Shown at most every 250 ms, however fast the changes come.
export function meshChanged(): void { if (!MESH.t) MESH.t = setTimeout(() => { MESH.t = 0; sessShown(); }, 250); }
// The overview's rows: observed sessions with their subagents under them, then the agent sessions of the hub that
// no harness reports. Either side saying a session waits for you makes it waiting.
function meshRows(): MeshRow[] {
  const rows = new Map<string, MeshRow>(), aliases = new Map<string, MeshRow>(), joined = new Set<string>(), top: MeshRow[] = [];
  for (const o of Object.values(OBS)) {
    const sess = obsSess(o), acp = sess?.kind === 'acp' ? sess : null, ended = o.endedAt != null; if (sess) joined.add(sess.sid);
    const r: MeshRow = { id: o.id, host: o.host, harness: o.harness, project: o.project, repo: o.repo || o.project,
      task: acp?.acp?.task ?? o.task ?? null,
      repoRoot: o.repoRoot || null, worktree: o.worktree || null, branch: o.branch || null,
      parent: o.parent || sess?.parent || null, title: o.title, state: acp && (ended || ACP_BAD.has(acp.state)) ? acp.state : o.state,
      since: o.startedAt, at: o.lastAt, live: ended ? !!acp?.alive : true, obs: o, sess, card: (sess && S?.nodes[sess.sid]) || null, kids: [] };
    rows.set(r.id, r); if (sess && !aliases.has(sess.sid)) aliases.set(sess.sid, r);
  }
  for (const s of Object.values(SESS)) if (s.kind === 'acp' && !joined.has(s.sid)) {
    const card = S?.nodes[s.sid] || null, agent = agentLabel(s.acp?.agent), project = s.project || (s.projectRoot || s.cwd)?.replace(/\/+$/, '').split('/').pop() || '(no cwd)';
    rows.set(s.sid, { id: s.sid, host: s.host, harness: agent, project, repo: s.repo || project,
      task: s.acp?.task ?? null,
      repoRoot: s.repoRoot || null, worktree: s.worktree || null, branch: s.branch || null, parent: s.parent || null,
      title: s.acp?.title || card?.name || agent, state: s.state, since: s.createdAt, at: s.updatedAt, live: s.alive, obs: null, sess: s, card, kids: [] });
  }
  for (const r of rows.values()) aliases.set(r.id, r);
  const parents = new Map<string, MeshRow>();
  for (const r of rows.values()) {
    const up = r.parent ? aliases.get(r.parent) : undefined;
    r.parent = up?.id || r.parent;   // retain ended/unknown lineage for the detail facts
    if (up?.live && up !== r) parents.set(r.id, up);
  }
  // Break cycles before building children, including cycles through a joined hub sid alias.
  const done = new Set<string>();
  for (const r of rows.values()) {
    const path = new Set<string>(); let cur: MeshRow | undefined = r;
    while (cur && !done.has(cur.id)) {
      if (path.has(cur.id)) { parents.delete(cur.id); break; }
      path.add(cur.id); cur = parents.get(cur.id);
    }
    for (const id of path) done.add(id);
  }
  for (const r of rows.values()) (parents.get(r.id)?.kids || top).push(r);
  return top;
}
export function meshFlat(rows: MeshRow[] = meshRows()): MeshRow[] { return rows.flatMap(r => [r, ...meshFlat(r.kids)]); }
export const meshBad = (r: MeshRow): boolean => r.live && ACP_BAD.has(r.state);
export const meshName = (r: { harness: string; project: string }): string => r.harness + ' in ' + r.project;
export const meshWants = (st: SessionState): string => st === 'waiting_permission' ? 'needs permission' : st === 'waiting_input' ? 'asks a question' : 'failed';
const agoShort = (t: number): string => { const s = Math.max(0, Date.now() - t) / 1000; return s < 60 ? 'now' : s < 3600 ? Math.floor(s / 60) + 'm' : s < 86400 ? Math.floor(s / 3600) + 'h' : Math.floor(s / 86400) + 'd'; };
// What a session is doing, in one line.
export function meshDoing(r: MeshRow): string {
  const o = r.obs, p = o?.pending, line = (...xs: (string | null | undefined)[]) => xs.filter(Boolean).join(' ').split('\n')[0].slice(0, 120);
  if (!r.live) return 'ended' + (o?.endReason && o.endReason !== 'session_end' ? ' (' + o.endReason.replace(/_/g, ' ') + ')' : '');
  if (ACP_BAD.has(r.state)) { const what = line(p?.tool, p?.input || p?.message) || line(r.sess?.acp?.pending?.[0]?.title) || line(r.sess?.fault?.message); return meshWants(r.state) + (what ? ': ' + what : ''); }
  if (r.state === 'running') return o?.tool ? line(o.tool.name, o.tool.input) : 'working';
  return r.state === 'done' ? 'finished' : r.state.replace(/_/g, ' ');
}
function meshRowEl(r: MeshRow): HTMLElement {
  const row = el('div', 'mesh-row'), main = el('div', 'mesh-main'), sub = el('span', 'mesh-sub'), context = el('span', 'mesh-context');
  const toggle = el('button', 'mini mesh-collapse'), go = el('button', 'mini mesh-canvas', '↗');
  row.dataset.id = r.id; row.setAttribute('role', 'listitem');
  context.append(el('span', 'mesh-repo'), el('span', 'mesh-worktree'), el('span', 'mesh-branch'));
  sub.append(context, el('span', 'mesh-harness'), ' · ', el('span', 'mesh-model'), el('span', 'mesh-doing'));
  main.append(el('b'), sub, el('span', 'mesh-task'), el('span', 'mesh-collapsed')); row.append(toggle, el('i', 'dot'), main, el('span', 'mesh-at'), go);
  toggle.onclick = e => {
    e.stopPropagation();
    if (MESH.collapsed.has(r.id)) MESH.collapsed.delete(r.id);
    else {
      MESH.collapsed.add(r.id);
      const current = meshFlat().find(x => x.id === r.id);
      if (current && meshFlat(current.kids).some(x => x.id === MESH.open)) MESH.open = r.id;
    }
    meshRender();
  };
  go.title = 'Show its card on the canvas';
  go.onclick = e => { e.stopPropagation(); const n = row.dataset.card && S.nodes[row.dataset.card]; if (n) { setView('canvas'); jumpNode(n); } };
  row.onclick = () => meshSelect(r.id, true);
  return row;
}
// Setting a reflected attribute to its existing value still mutates the DOM. An ordinary report
// should update its row, not dirty every row's classes, disclosure and tooltips.
function meshAttr(e: HTMLElement, name: string, value: string): void {
  if (e.getAttribute(name) !== value) e.setAttribute(name, value);
}
function meshRowText(e: HTMLElement, text: string): void {
  if (e.textContent !== text) e.textContent = text;
}
function meshFill(row: HTMLElement, r: MeshRow, depth: number, showRepo: boolean, visible: Set<string>): void {
  meshAttr(row, 'class', 'mesh-row' + (r.live ? '' : ' ended') + (meshBad(r) ? ' bad' : '') + (r.id === MESH.open ? ' on' : ''));
  const d = String(depth);
  if (row.dataset.depth !== d) { row.dataset.depth = d; row.style.setProperty('--d', d); }
  meshAttr(row, 'data-card', r.card?.id || '');
  meshAttr(row, 'aria-current', String(r.id === MESH.open));
  meshAttr($('.dot', row)!, 'class', 'dot st-' + (r.live ? r.state : 'exited'));
  const set = (sel: string, text: string, title?: string) => {
    const e = $(sel, row)!; meshRowText(e, text); if (title !== undefined) meshAttr(e, 'title', title);
  };
  set('b', r.title, r.title); set('.mesh-at', agoShort(r.at));
  set('.mesh-task', r.task || '', r.task || '');
  const model = meshConfig(r, 'model') || r.obs?.model || '', harness = depth && r.obs?.agentType ? r.harness + '/' + r.obs.agentType : r.harness;
  set('.mesh-harness', meshShort(harness), harness); set('.mesh-model', model ? meshShort(model) + ' · ' : '', model);
  set('.mesh-doing', [...(depth ? [] : ['@' + r.host]), meshDoing(r)].join(' · '));
  const worktree = r.worktree?.replace(/\/+$/, '').split('/').pop() || '', branch = r.branch && r.branch !== r.worktree ? r.branch : '';
  set('.mesh-repo', showRepo ? meshShort(r.repo) + ' · ' : '', r.repo);
  set('.mesh-worktree', worktree ? meshShort(worktree) + ' · ' : '', r.worktree || '');
  set('.mesh-branch', branch ? meshShort(branch) + ' · ' : '', r.branch || '');
  const toggle = $('.mesh-collapse', row) as HTMLButtonElement, collapsed = MESH.collapsed.has(r.id), descendants = meshFlat(r.kids).filter(k => MESH.ended || k.live || k.id === MESH.open);
  const label = (collapsed ? 'Expand' : 'Collapse') + ' descendants';
  toggle.toggleAttribute('hidden', !descendants.length); meshRowText(toggle, collapsed ? '▸' : '▾');
  meshAttr(toggle, 'title', label); meshAttr(toggle, 'aria-label', label); meshAttr(toggle, 'aria-expanded', String(!collapsed));
  const summary = $('.mesh-collapsed', row)!; summary.toggleAttribute('hidden', !collapsed || !descendants.length);
  if (!summary.hidden) {
    const worst = descendants.reduce((a, b) => meshSeverity(b) < meshSeverity(a) ? b : a);
    meshAttr(summary, 'data-count', String(descendants.length)); meshAttr(summary, 'data-hidden', String(descendants.filter(x => !visible.has(x.id)).length));
    meshAttr(summary, 'data-state', worst.live ? worst.state : 'exited');
    meshRowText(summary, `${descendants.length} descendant${descendants.length === 1 ? '' : 's'} · ${meshBad(worst) ? meshWants(worst.state) : worst.live ? worst.state.replace(/_/g, ' ') : 'ended'}`);
  }
  $('.mesh-canvas', row)!.toggleAttribute('hidden', !r.card);
}
const meshSeverity = (r: MeshRow): number => !r.live ? 7 : r.state === 'error' ? 0 : r.state === 'waiting_permission' ? 1 : r.state === 'waiting_input' ? 2 : r.state === 'running' ? 3 : r.state === 'done' ? 5 : 4;
const meshShort = (s: string): string => s.length > 32 ? s.slice(0, 15) + '…' + s.slice(-16) : s;
function meshConfig(r: MeshRow, category: string): string {
  const b = MESH_PANE.row === r.id ? live.$agents?.backend : r.sess && live[r.sess.sid]?.backend, opts = b?.session?.configOptions;
  if (!Array.isArray(opts)) return '';
  const opt = opts.find(o => o && typeof o === 'object' && !Array.isArray(o) && (o.category === category || o.id === category)) as JsonObject | undefined;
  return opt?.currentValue == null ? '' : vtext(opt.currentValue);
}
function meshInfo(box: HTMLElement, r: MeshRow): void {
  const o = r.obs, b = MESH_PANE.row === r.id ? live.$agents?.backend as AcpBackend | undefined : undefined, out: HTMLElement[] = [];
  const kv = (k: string, v: string | null | undefined | false) => {
    if (!v) return;
    const d = el('div', 'mesh-kv'), value = el('code');
    if (k === 'task' && /^https?:\/\/[^/\s<>"\\][^\s<>"\\]*$/i.test(v) && webUrlOk(v)) {
      const link = el('a', '', v); link.href = v; link.target = '_blank'; link.rel = 'noopener noreferrer'; value.append(link);
    } else value.textContent = v;
    d.append(el('span', '', k), value); out.push(d);
  };
  kv('task', r.task);
  kv('harness', r.harness); kv('model', meshConfig(r, 'model') || o?.model); kv('host', r.host);
  kv('folder', o?.cwd || r.sess?.cwd); kv('mode', b instanceof AcpBackend ? b.mode() || o?.permissionMode : o?.permissionMode); kv('reasoning', meshConfig(r, 'thinking'));
  kv('repo', r.repo); kv('repo root', r.repoRoot); kv('worktree', r.worktree); kv('branch', r.branch);
  const parent = r.parent && meshFlat().find(x => x.id === r.parent);
  if (parent) {
    const d = el('div', 'mesh-kv'), go = el('button', 'mesh-parent', parent.title);
    go.title = parent.id; go.onclick = () => meshSelect(parent.id); d.append(el('span', '', 'started by'), go); out.push(d);
  }
  kv('waiting', meshBad(r) && meshDoing(r)); kv('prompt', o?.lastPrompt); kv('reply', o?.lastMessage);
  kv('started', new Date(r.since).toLocaleString()); kv('last active', new Date(r.at).toLocaleString());
  if (o) kv('counts', o.counts.prompts + ' prompt(s), ' + o.counts.tools + ' tool call(s)' + (o.counts.toolFailures ? ', ' + o.counts.toolFailures + ' failed' : ''));
  if (o?.tail.length) out.push(el('pre', '', o.tail.slice(-12).map(t => hhmm(t.at) + ' ' + t.kind.replace(/_/g, ' ') + (t.text ? ' ' + t.text : '')).join('\n')));
  box.replaceChildren(...out);
}
function meshHeader(r: MeshRow): void {
  const box = $('#mesh-detail')!, title = $('h3', box)!, meta = $('.mesh-meta', box)!, b = live.$agents?.backend;
  if (title.textContent !== r.title) title.textContent = r.title; title.title = r.title;
  const values = [r.harness, meshConfig(r, 'model') || r.obs?.model, r.host, r.obs?.cwd || r.sess?.cwd,
    b instanceof AcpBackend ? b.mode() || r.obs?.permissionMode : r.obs?.permissionMode, r.live ? r.state : 'ended'];
  const parts = values.flatMap((v, i) => {
    if (!v) return []; const s = el('span', i === 3 ? 'mesh-folder' : ''); s.title = v;
    if (i === 3) { const path = el('bdi', '', v); path.dir = 'ltr'; s.append(path); } else s.textContent = v;
    return [s];
  });
  meta.replaceChildren(...parts.flatMap((s, i) => i ? [' · ', s] : [s]));
}
function meshFactsMode(): void {
  const box = $('#mesh-detail')!, mounted = !!meshViewer();
  box.classList.toggle('mounted', mounted);
  const toggle = $('.mesh-disclose', box)!;
  toggle.hidden = !mounted; toggle.setAttribute('aria-expanded', String(MESH.facts));
  $('.mesh-info', box)!.hidden = mounted && !MESH.facts;
}
function meshViewer(): LiveEntry | undefined {
  return live.$agentsAttach || (live.$agents?.el?.hidden ? undefined : live.$agents);
}
function meshUnmount(slot: '$agents' | '$agentsAttach'): void {
  const L = live[slot]; if (!L) return;
  delete live[slot];
  if (slot === '$agentsAttach') L.backend?.kill?.(); else L.backend?.dispose?.();
  L.ro?.disconnect(); clearTimeout(L.fitT); L.el.remove();
  // xterm 5.5 queues its first viewport sync in a timer that disposal does not cancel.
  if (L.term) setTimeout(() => L.term!.dispose(), 0);
}
function meshClose(): void {
  meshUnmount('$agentsAttach'); meshUnmount('$agents');
  MESH_PANE.row = null; MESH_PANE.hubKey = ''; MESH_PANE.actions = ''; MESH_PANE.node = null;
  MESH_PANE.attach = ''; MESH_PANE.committed = false; MESH_PANE.terminal = false;
  $('#mesh-detail')!.classList.remove('mounted');
}
function meshMount(r: MeshRow, attach = false): void {
  const box = $('#mesh-detail .mesh-viewers')!, host = el('div', 'mesh-live ' + (r.sess?.kind === 'acp' && !attach ? 'k-acp' : 'k-term')), hdr = el('div', 'hdr'), body = el('div', 'body');
  const sid = attach ? 'attach_' + r.id + '_' + crypto.randomUUID() : r.sess!.sid, base = { id: sid, name: r.title, x: 0, y: 0, w: 560, h: 520 };   // o_ + 16 hex digits and a UUID: 62 sid-safe ASCII characters
  const n: TermNode | AcpNode = r.sess?.kind === 'acp' && !attach ? { ...base, kind: 'acp', agent: r.sess.acp?.agent || '', cwd: r.sess.cwd || '' }
    : { ...base, kind: 'term', backend: 'pty', env: {}, ...(attach ? { _spawn: true, _attach: r.id } : {}) };
  hdr.append(el('i', 'dot'), el('span', 'badge')); host.append(hdr, body); box.append(host);
  if (!attach) MESH_PANE.node = n;
  const L = live[attach ? '$agentsAttach' : '$agents'] = { el: host, hdr, body };
  if (n.kind === 'acp') mountAcp(n, L, true); else mountTerm(n, L);
}
const MESH_SETUP = 'Start a Claude background session, use tmux, or run in a Workbench shell or agent card to control it here.';
function meshAttachReason(r: MeshRow): string {
  if (r.obs?.endedAt != null) return 'The observed session has ended.';
  if (!r.obs?.attach) return 'Started in a terminal the hub cannot reach.';
  if (!INFO?.attach) return 'Terminal attachment is not configured.';
  return '';
}
function meshReconcile(r: MeshRow): void {
  const hub = r.sess?.kind === 'acp' || r.sess?.kind === 'pty' && r.sess.host === INFO?.host ? r.sess : null;
  const hubKey = hub ? [hub.sid, hub.kind, hub.createdAt].join(' ') : '';
  if (hubKey !== MESH_PANE.hubKey) {
    meshUnmount('$agents'); MESH_PANE.node = null; MESH_PANE.hubKey = hubKey;
    if (hub) { MESH_PANE.terminal = false; meshMount(r); }
  }
  const claude = r.obs?.harness === 'claude' || r.obs?.attach?.kind === 'claude';
  const reason = meshAttachReason(r), canAttach = !reason && hub?.kind !== 'pty';
  const terminal = hub?.kind !== 'pty' && (MESH_PANE.terminal || !hub && MESH_PANE.committed && claude);
  const attach = terminal && canAttach ? JSON.stringify(r.obs!.attach) : '';
  if (attach !== MESH_PANE.attach) {
    meshUnmount('$agentsAttach'); MESH_PANE.attach = attach;
    if (attach) meshMount(r, true);
  }
  const transcript = live.$agents?.el;
  if (transcript && transcript.hidden !== terminal) {
    transcript.hidden = terminal;
    transcript.inert = terminal;
    if (!terminal) live.$agents?.backend?.maybeSeen?.();
  }
  const backend = live.$agentsAttach?.backend, error = backend instanceof PtyBackend ? backend.attachError : '';
  const switchTo = hub?.kind === 'acp' && (canAttach || terminal) ? terminal ? 'Transcript' : 'Terminal' : '';
  const manual = canAttach && !hub && !claude && !terminal;
  let hint = '';
  if (error) hint = 'Terminal attachment failed: ' + error;
  else if (attach || manual) hint = 'Closing this terminal leaves the agent running.';
  else if (!hub || terminal) hint = reason ? reason + ' ' + MESH_SETUP : 'Click this session or press Enter to open its terminal.';
  const key = JSON.stringify([r.card?.id, r.sess?.sid, !!hub && r.live, switchTo, manual, !!error, hint]);
  if (key !== MESH_PANE.actions) {
    MESH_PANE.actions = key; meshActions(r, !!hub, switchTo, manual, !!error, hint);
  }
  meshFactsMode();
}
function meshActions(r: MeshRow, reachable: boolean, switchTo: string, manual: boolean, retry: boolean, hint: string): void {
  const box = $('#mesh-detail')!, acts = $('.ex-btns', box)!, sid = r.sess?.sid;
  acts.replaceChildren(); $('.mesh-hint', box)?.remove();
  const B = (label: string, fn: () => unknown) => { const b = el('button', 'tb', label); b.onclick = fn; acts.append(b); return b; };
  if (r.card) B('Show on canvas', () => { const n = sid && S.nodes[sid]; if (n) { setView('canvas'); jumpNode(n); } });
  else if (sid) B('Add its card', () => { if (SESS[sid]) { setView('canvas'); adoptOrphan(SESS[sid]); } });
  B('Copy id', () => copyText(r.obs?.key || r.id));
  if (reachable && r.live) B('Kill session', () => { const n = MESH_PANE.node, L = live.$agents; if (n && L) confirmSessionKill(n, L); }).classList.add('mesh-kill');
  if (switchTo) {
    const button = B(switchTo, () => {
      const focused = document.activeElement === button;
      meshSetTerminal(switchTo === 'Terminal');
      if (focused) $('.mesh-switch', acts)?.focus();
    });
    button.classList.add('mesh-switch'); button.title = 'Switch between Transcript and Terminal (t)';
  }
  if (manual) B('Open terminal', () => { meshSetTerminal(true); meshFocus(); });
  if (retry) B('Retry', () => { meshUnmount('$agentsAttach'); MESH_PANE.attach = ''; meshRender(); meshFocus(); });
  if (hint) $('.mesh-head', box)!.append(el('div', 'mesh-hint', hint));
}
function meshSetTerminal(terminal: boolean): void {
  MESH_PANE.terminal = terminal; $('#v-agents')!.classList.add('detail-open'); meshRender();
}
function meshDetail(r: MeshRow): void {
  meshClose(); MESH_PANE.row = r.id;
  const box = $('#mesh-detail')!, head = el('div', 'mesh-head'), back = el('button', 'tb mesh-back', '← Sessions'), toggle = el('button', 'tb mesh-disclose', 'Details'), info = el('div', 'mesh-info');
  info.id = 'mesh-info'; toggle.setAttribute('aria-controls', info.id);
  toggle.onclick = () => { MESH.facts = !MESH.facts; meshFactsMode(); meshViewer()?.fitNow?.(); };
  back.onclick = meshBack; head.append(el('h3', '', r.title), el('div', 'ex-btns'), toggle, el('div', 'mesh-meta'), info); box.replaceChildren(back, head, el('div', 'mesh-viewers'));
}
function meshSelect(id: string, commit = false): void {
  const all = meshRows(), flat = meshFlat(all), row = flat.find(r => r.id === id || r.sess?.sid === id);
  if (row) {
    id = row.id;
    const expand = (rows: MeshRow[]): boolean => rows.some(r => {
      if (r.id === id) return true;
      if (!expand(r.kids)) return false;
      MESH.collapsed.delete(r.id); return true;
    });
    expand(all);
  }
  MESH.open = id; $('#v-agents')!.classList.add('detail-open'); meshRender(commit);
  $(`#mesh-list .mesh-row[data-id="${CSS.escape(id)}"]`)?.scrollIntoView({ block: 'nearest' });
  if (commit) {
    const list = $('#mesh-list')!;
    if (list.getClientRects().length) list.focus({ preventScroll: true });
    else if (live.$agentsAttach) meshFocus();   // the single-pane layout hides the list
  }
}
export function meshBack(): void {
  $('#v-agents')!.classList.remove('detail-open');
  if (MESH_PANE.committed || MESH_PANE.terminal) {
    MESH_PANE.committed = false; MESH_PANE.terminal = false; meshRender();
  }
  $('#mesh-list')!.focus();
}
function meshMove(by: number): void {
  const rows = MESH_PANE.rows; if (!rows.length) return;
  const i = Math.max(0, rows.indexOf(MESH.open || '')); meshSelect(rows[clamp(i + by, 0, rows.length - 1)]); $('#mesh-list')!.focus();
  $('#v-agents')!.classList.remove('detail-open');
}
function meshFocus(): void {
  const L = meshViewer();
  if (L?.ta) L.ta.focus(); else if (L?.term) { L.fitNow?.(); L.term.focus(); }
  else $('#mesh-detail button:not(.mesh-back)')?.focus();
}
function meshEnter(): void {
  $('#v-agents')!.classList.add('detail-open'); meshRender(true); meshFocus();
}
addEventListener('pagehide', meshClose);
$('#mesh-detail')!.addEventListener('keydown', e => {
  if (e.key === 'Escape' && (e.target as Element).matches('.ag-in textarea')) { e.preventDefault(); meshBack(); }
});
export function meshRender(commit = false): void {
  const box = $('#mesh-list');
  if (!box || VIEW !== 'agents') return;
  if (!document.body.classList.contains('pane-drag')) setMeshW(S.meshW);
  const shown = (r: MeshRow): boolean => MESH.ended || r.live || r.id === MESH.open;
  const all = meshRows(), flat = meshFlat(all), waiting = new Map<string, boolean>(), groups = new Map<string | null, MeshRow[]>();
  const waits = (r: MeshRow): boolean => {
    const cached = waiting.get(r.id); if (cached != null) return cached;
    const value = meshBad(r) || r.kids.some(waits); waiting.set(r.id, value); return value;
  };
  const rank = (r: MeshRow) => waits(r) ? 0 : !r.live ? 3 : r.state === 'running' ? 1 : 2;
  const order = (a: MeshRow, b: MeshRow) => rank(a) - rank(b) || b.since - a.since || a.id.localeCompare(b.id);
  const byTask = meshByTask.checked;
  for (const r of all.filter(shown).sort((a, b) => (byTask ? Number(!a.task) - Number(!b.task) : 0) || order(a, b))) {
    const key = byTask ? r.task : r.repo, group = groups.get(key);
    if (group) group.push(r); else groups.set(key, [r]);
  }
  const lines: { r: MeshRow; d: number; showRepo: boolean; head?: string | null }[] = [];
  // A repository heading supplies context throughout its tree; in task mode only the immediate parent does.
  const walk = (r: MeshRow, d: number, contextRepo: string | null, head?: string | null) => {
    lines.push({ r, d, showRepo: r.repo !== contextRepo && (!byTask || !!r.repo), head });
    if (!MESH.collapsed.has(r.id)) r.kids.filter(shown).sort(order).forEach(k => walk(k, d + 1, byTask ? r.repo : contextRepo));
  };
  for (const [name, rows] of groups) rows.forEach((r, i) => walk(r, 0, byTask ? null : r.repo, i ? undefined : name));
  MESH_PANE.rows = lines.map(l => l.r.id);
  const visible = new Set(MESH_PANE.rows), present = new Set(flat.map(r => r.id));
  if (!MESH.open || !visible.has(MESH.open)) MESH.open = lines[0]?.r.id || null;
  const live = flat.filter(r => r.live), bad = live.filter(meshBad).length, hosts = new Set(live.map(r => r.host)).size;
  $('#mesh-sum')!.textContent = live.length ? `${live.length} session${live.length === 1 ? '' : 's'} on ${hosts} host${hosts === 1 ? '' : 's'}` + (bad ? ` · ${bad} waiting for you` : '') : 'No agent is running.';
  // Reconcile by id even when shape/order/actions change: activity never replaces an existing row.
  const elements: HTMLElement[] = [];
  for (const l of lines) {
    if (l.head !== undefined) {
      let group = MESH_GROUPS.get(l.head); if (!group) { const label = l.head ?? 'No task'; group = el('div', 'mesh-group', label); group.title = label; MESH_GROUPS.set(l.head, group); }
      elements.push(group);
    }
    let row = MESH_ROWS.get(l.r.id); if (!row) { row = meshRowEl(l.r); MESH_ROWS.set(l.r.id, row); }
    elements.push(row);
  }
  const retained = new Set(elements);
  for (const child of Array.from(box.children)) if (!retained.has(child as HTMLElement)) child.remove();
  elements.forEach((e, i) => { if (box.children[i] !== e) box.insertBefore(e, box.children[i] || null); });
  for (const id of MESH_ROWS.keys()) if (!present.has(id)) { MESH_ROWS.delete(id); MESH.collapsed.delete(id); }
  for (const name of MESH_GROUPS.keys()) if (!groups.has(name)) MESH_GROUPS.delete(name);
  if (!lines.length && !box.children.length) box.append(el('p', 'muted', 'A session shows here when a harness on any host of the mesh reports to this hub, or when an agent card starts.'));
  const selected = lines.find(l => l.r.id === MESH.open)?.r;
  if (selected) {
    if (selected.id !== MESH_PANE.row) meshDetail(selected);
    if (commit) MESH_PANE.committed = true;
    meshReconcile(selected);
    meshHeader(selected);
    meshInfo($('#mesh-detail .mesh-info')!, selected);
  } else { meshClose(); $('#mesh-detail')!.replaceChildren(el('p', 'muted', 'Select a session.')); $('#v-agents')!.classList.remove('detail-open'); }
  lines.forEach(l => meshFill(MESH_ROWS.get(l.r.id)!, l.r, l.d, l.showRepo, visible));
}
// Open the Agents view, selecting the named session without adding a card.
export function meshOpen(id?: string | null): void {
  if (id) MESH.open = id;
  setView('agents'); if (id) meshSelect(id); else meshBack();
}
// The graph follows the mesh: a session that starts or ends moves the layout, a change of state or title only redraws.
export function graphMesh(): void {
  if (VIEW !== 'graph' || !INFO?.mesh || !($('#g-mesh') as HTMLInputElement).checked) return;
  const rows = meshFlat().filter(r => r.live), topo = rows.map(r => [r.id, r.host, r.repo, r.parent || '', r.card?.id || ''].join(' ')).join('\n'), sig = topo + '\n' + rows.map(r => r.state + ' ' + r.title).join('\n');
  const sel = rows.find(r => 'mesh:' + r.id === G.sel), pre = sel && $('#g-card pre');
  if (sig !== MESH.graph) { const moved = topo !== MESH.topo; MESH.graph = sig; MESH.topo = topo; graphRebuild(moved); if (G.sel && (moved || G.sel.startsWith('mesh:'))) graphSelect(G.sel); }   // the open card names its neighbours
  else if (sel && pre && pre.textContent !== meshText(sel)) pre.textContent = meshText(sel);   // its text in place: the card's buttons stay under the pointer
}
// A session in a few lines, for its card in the graph.
function meshText(r: MeshRow): string { const o = r.obs; return [meshDoing(r), o?.cwd || r.sess?.cwd, o?.lastPrompt && '› ' + o.lastPrompt, ...(o?.tail.slice(-5).map(t => hhmm(t.at) + ' ' + t.kind.replace(/_/g, ' ') + (t.text ? ' ' + t.text : '')) || [])].filter(Boolean).join('\n'); }
$('#mesh-ended')!.onchange = e => { MESH.ended = (e.target as HTMLInputElement).checked; meshRender(); };
meshByTask.onchange = () => { MESH_GROUPS.clear(); meshRender(); };
setInterval(() => meshRender(), 30000);   // the ages
cmd('Agents: every session', () => meshOpen(), '@view.agents');

// ------------------------------------------------------------------ chrome: docks, theme
export function toggleDock(which: string, open?: boolean) {
  const d = $('#dock-' + which)!; open = open ?? d.hidden as boolean; d.hidden = !open;
  $('#toggle-' + which)!.classList.toggle('on', open);
  S.docks = { ...(S.docks || {}), [which]: open }; dirty();
  if (which === 'draw' && !open && tool !== 'select') setTool('select');
}
$('#toggle-draw')!.onclick = () => toggleDock('draw');
$('#toggle-new')!.onclick = () => toggleDock('new');
$('#view-name')!.onclick = () => openPalette('>view ');
export function setTheme(t: BoardTheme) {
  setTimeout(() => { for (const n of nodeList()) if (n.kind === 'artifact' && live[n.id]?.frame) artMount(n, live[n.id]); }, 0);
  S.theme = t; dirty();
  if (t === 'auto') delete document.documentElement.dataset.theme; else document.documentElement.dataset.theme = t;
  requestAnimationFrame(() => {
    for (const id in live) if (live[id].term) live[id].term.options.theme = termTheme();
    graphColors?.(); if (VIEW === 'graph') graphDraw(); renderLinks();
  });
}
matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', () => { if (!S?.theme || S.theme === 'auto') setTheme('auto'); });
// [[ completes to any page, folder, shell or agent: notes link to anything (zettelkasten). Edwin's popup offers the
// notes and open pages; the board adds its own cards and folders (Ed.hooks.linkNames, markdown.ts).
export function boardLinkNames(): { name: string; ann: string }[] {
  return [...nodeList().map(n => ({ name: n.name, ann: n.kind === 'buffer' ? 'page' : badgeOf(n) })), ...frameList().map(f => ({ name: f.name, ann: 'folder' }))];
}

// ------------------------------------------------------------------ views: one board, several ways to look at it
// Every view reads and writes the same S (nodes, edges, shapes) and the same page buffers,
// so switching never copies or forks data. The canvas stays mounted underneath the other views.
export let VIEW: ViewName = 'canvas';
const VIEWS: ViewName[] = ['canvas', 'ranger', 'graph', 'editor', 'outline', 'tasks', 'review', 'agents'];
const VIEW_NAMES: Record<ViewName, string> = { canvas: 'Canvas', ranger: 'Navigator', graph: 'Graph', editor: 'Editor', outline: 'Outline', tasks: 'Tasks', review: 'Review', agents: 'Agents' };
const pages = () => nodeList().filter(n => n.kind === 'buffer');
export const pageText = (n: PageNode): string => FR.on && n.buf ? (frBufOf(n)?.text ?? n.snap ?? '') : roText(n);
const isJournal = (n: BoardNode): boolean => /^\d{4}-\d\d-\d\d$/.test(n.name);
function sortPages(list: PageNode[]): PageNode[] { return list.sort((a, b) => (isJournal(b) as unknown as number - (isJournal(a) as unknown as number)) || (isJournal(a) ? b.name.localeCompare(a.name) : a.name.localeCompare(b.name))); }
export function setView(v: string) {
  if (!VIEWS.includes(v as ViewName)) return;
  if (v !== VIEW) hashCancelRestore();
  if (v !== 'canvas') pdfQuoteJump?.finish();
  ringNote();   // the place being left, so the first switch away from it can come back
  const prev = VIEW; VIEW = v as ViewName;
  if (S && S.view !== v) { S.view = v as ViewName; dirty(); }
  document.body.dataset.view = v;
  $$('[data-view]').forEach(b => { b.classList.toggle('on', b.dataset.view === v); b.setAttribute('aria-selected', (b.dataset.view === v) as unknown as string); });
  $$('.view').forEach(p => { p.hidden = p.id !== 'v-' + v; });
  if (prev === 'graph' && v !== 'graph') graphStop();
  if (prev === 'agents' && v !== 'agents') meshClose();
  if (prev === 'tasks' && v !== 'tasks') brainTasksStop();
  if (v === 'agents') meshRender();
  if (v === 'graph') graphStart();
  if (v === 'editor') edEnsure();
  if (v === 'outline') renderOutline();
  if (v === 'tasks') { if (prev === 'tasks') void brainTasksRefresh(); else brainTasksStart(); }
  if (v === 'ranger') renderRanger();
  if (v === 'review') renderReview();
  $('#view-name')!.textContent = VIEW_NAMES[v as ViewName];
  if (v !== 'canvas') { if (tool !== 'select') setTool('select'); $('#st-addr')!.textContent = VIEW_NAMES[v as ViewName]; $('#st-zoom')!.textContent = ''; }
  else { $('#st-zoom')!.textContent = Math.round(cam().z * 100) + '%'; $('#st-addr')!.textContent = '–'; requestAnimationFrame(() => { for (const n of nodeList()) live[n.id]?.fitNow?.(); }); }
  ringNote();
}
$$('[data-view]').forEach(b => b.onclick = () => setView(b.dataset.view!));
// Pages changed somewhere: refresh whichever non-canvas view is showing.
export function refreshViews() {
  if (VIEW === 'editor') edInfo();
  else if (VIEW === 'outline') renderOutline();
  else if (VIEW === 'graph') graphRebuild();
  else if (VIEW === 'ranger') renderRanger();
}

// ------------------------------------------------------------------ editor view: one page as a full text editor
// The editor is a second Edwin frame on the page's shared buffer (R9.14), so anchors, ink and backlinks on the canvas
// follow edits made here. A read-only page (no edwind) shows its text.
interface EdViewState { node: PageNode | null; next?: PageNode | null; frame?: EdwinFrame | null; pre?: HTMLElement | null }
export const ED: EdViewState = { node: null };
function edEnsure() {
  const n = (ED.node && S.nodes[ED.node.id]) ? ED.node : (S.nodes[S.edPage!] as PageNode | undefined || findPage(TODAY) || sortPages(pages())[0]);
  if (n) edLoad(n); else renderEdList();
}
export function edOpen(n: BoardNode | null | undefined, pos?: number) {
  if (!n || n.kind !== 'buffer') return;
  hashCancelRestore();
  ED.next = n;
  if (VIEW !== 'editor') setView('editor');
  edLoad(n, pos);
}
function edLoad(n: PageNode, pos?: number) {
  if (FR.on) return frEdLoad(n, pos);   // a second frame on the shared buffer (R9.14)
  ED.next = null; ED.node = n; S.edPage = n.id; dirty();
  ED.pre = el('pre', 'ro-text ed-ro', roText(n));
  $('#ed-host')!.replaceChildren(ED.pre, el('div', 'fr-off', roNotice(n)));
  if (pos != null) roScrollTo(n, pos);
  $('#ed-crumb')!.textContent = pathOf(n.id);
  renderEdList(); edInfo();
}
export function renderEdList() {
  const q = ($('#ed-filter') as HTMLInputElement).value.trim().toLowerCase(), list = $('#ed-list')!;
  list.replaceChildren();
  for (const p of sortPages(pages())) {
    if (q && !p.name.toLowerCase().includes(q) && !pageText(p).toLowerCase().includes(q)) continue;
    const b = el('button', 'ed-item' + (p === ED.node ? ' on' : '')); b.innerHTML = '<span></span><small></small>';
    $('span', b)!.textContent = p.name;
    $('small', b)!.textContent = isJournal(p) ? 'journal' : `${pageText(p).split('\n').length} lines`;
    b.onclick = () => edOpen(p);
    list.append(b);
  }
}
$('#ed-filter')!.addEventListener('input', renderEdList);
$('#ed-new')!.onclick = () => ask('New page name', '', name => edOpen(openPage(name, ED.node, true)));
$('#ed-today')!.onclick = () => edOpen(openPage(TODAY, null, true));
$('#ed-canvas')!.onclick = () => { const n = ED.node; if (!n) return; const pos = ED.frame ? ED.frame.point() : 0; setView('canvas'); jumpBuffer(n, pos); };
function headingsOf(text: string) {
  const out: { level: number; text: string; pos: number }[] = []; let pos = 0;
  for (const line of text.split('\n')) { const m = line.match(/^(#{1,6})\s+(.*)$/); if (m) out.push({ level: m[1].length, text: m[2], pos }); pos += line.length + 1; }
  return out;
}
function backlinksOf(p: PageNode) {
  const name = p.name.toLowerCase(), hits = [];
  for (const q of pages()) {
    if (q === p) continue;
    const st = pageState(q); if (!st) continue;   // the replica's text, or a read-only page's
    for (let i = 1; i <= st.doc.lines; i++) {
      const t = st.doc.line(i).text, low = t.toLowerCase();
      if (low.includes('[[' + name + ']]') || low.includes('((' + name + '#') || low.includes('((' + name + ' ›')) hits.push({ q, pos: st.doc.line(i).from, t, st });
    }
  }
  return hits;
}
let edInfoT: number | null = null;
export function edInfo() {
  clearTimeout(edInfoT);
  edInfoT = setTimeout(() => {
    const n = ED.node; if (!n || (!ED.frame && !ED.pre)) return;
    const edText = () => pageText(n);
    const toc = $('#ed-toc')!; toc.replaceChildren();
    for (const h of headingsOf(edText())) {
      const b = el('button', 'toc-h'); b.style.paddingLeft = (h.level - 1) * 12 + 6 + 'px'; b.textContent = h.text;
      b.onclick = () => { if (ED.frame) { ED.frame.setPoint(h.pos); ED.frame.focus(); } else roScrollTo(n, h.pos); };
      toc.append(b);
    }
    if (!toc.children.length) toc.append(el('p', 'muted small', 'No headings yet. Lines that start with # show here.'));
    const hits = backlinksOf(n), bl = $('#ed-bl')!; bl.replaceChildren();
    $('#ed-bl-h')!.textContent = `Linked references · ${hits.length}`;
    for (const h of hits.slice(0, 40)) {
      const a = el('button', 'bl'); a.innerHTML = '<b></b><span></span>';
      $('b', a)!.textContent = fmtAddr({ ...bufferAddress(h.q, h.st, h.pos), quote: '' });
      $('span', a)!.textContent = h.t.trim().replace(/^([-*+]|\d+\.)\s+/, '');
      a.onclick = () => edOpen(h.q, h.pos);
      bl.append(a);
    }
    if (!hits.length) bl.append(el('p', 'muted small', `No page links here yet. Write [[${n.name}]] in another page.`));
    const lb = $('#ed-ul')!; lb.replaceChildren();
    const linked = new Set(backlinksOf(n).map(h => h.q.id)), text = edText().toLowerCase();
    for (const q of pages()) {
      if (q === n || linked.has(q.id) || q.name.length < 3) continue;
      const re = new RegExp('(^|[^\\w-])' + n.name.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?![\\w-])'), t = pageText(q).toLowerCase(), mm = t.match(re), i = mm ? mm.index! + mm[1].length : -1;
      if (i >= 0 && !text.includes('[[' + q.name.toLowerCase() + ']]')) { const a = el('button', 'bl'); a.innerHTML = '<b></b>'; $('b', a)!.textContent = q.name; a.onclick = () => edOpen(q, i); lb.append(a); }
    }
    $('#ed-ul-h')!.hidden = !lb.children.length;
  }, 120);
}

// ------------------------------------------------------------------ graph view: pages and nodes as a link graph (Logseq-style)
// A graph node: a board node, a folder, or a ghost for a link to no page.
interface GraphNodeG { id: string; label: string; kind: NodeKind | 'folder' | 'host' | 'project' | 'session'; ref: BoardNode | null; deg: number; state?: SessionState }
interface GraphEdgeG { a: string; b: string; type: string }
interface GraphPosG { x: number; y: number; vx: number; vy: number }
// The graph view's state: nodes, edges, simulated positions, its own camera and pointer state.
interface GraphState {
  N: Map<string, GraphNodeG>; E: GraphEdgeG[]; pos: Map<string, GraphPosG>; cam: Cam; alpha: number; raf: number;
  hover: string | null; sel: string | null; drag: { id: string } | null; colors: Record<string, string> | null;
}
const G: GraphState = { N: new Map(), E: [], pos: new Map(), cam: { x: 0, y: 0, z: 1 }, alpha: 1, raf: 0, hover: null, sel: null, drag: null, colors: null };
const gCanvas = $('#g-canvas') as HTMLCanvasElement, gctx = gCanvas.getContext('2d')!;
function graphData() {
  const showAll = ($('#g-all') as HTMLInputElement).checked, ghosts = ($('#g-ghost') as HTMLInputElement).checked, N = new Map<string, GraphNodeG>(), E: GraphEdgeG[] = [];
  const add = (id: string, label: string, kind: GraphNodeG['kind'], ref: BoardNode | null) => { if (!N.has(id)) N.set(id, { id, label, kind, ref, deg: 0 }); return N.get(id); };
  for (const n of nodeList()) if (n.kind === 'buffer' || showAll) add(n.id, n.kind === 'buffer' ? n.name : pathOf(n.id), n.kind, n);
  const link = (a: string, b: string, type: string) => {
    if (a === b || !N.has(a) || !N.has(b) || E.some(e => ((e.a === a && e.b === b) || (e.a === b && e.b === a)) && e.type === type)) return;
    E.push({ a, b, type }); N.get(a)!.deg++; N.get(b)!.deg++;
  };
  for (const p of pages()) {
    const t = pageText(p);
    for (const m of t.matchAll(/\[\[([^\[\]\n]+)\]\]/g)) {
      const name = m[1].trim(), low = name.toLowerCase(), tgt = findPage(name) || nodeList().find(x => x.name.toLowerCase() === low);
      if (tgt) link(p.id, tgt.id, 'link');
      else if (ghosts) { add('ghost:' + low, name, 'ghost', null); link(p.id, 'ghost:' + low, 'link'); }
    }
    for (const m of t.matchAll(/\(\(([^()\n]+)\)\)/g)) { const tgt = findPage(m[1].split(/[#›]/)[0]); if (tgt) link(p.id, tgt.id, 'blockref'); }
  }
  // Folders are nodes that aggregate what they hold; nesting is a "contains" edge.
  for (const f of frameList()) add(f.id, f.name + '/', 'folder', f);
  for (const n of Object.values(S.nodes)) if (n.in && N.has(n.in)) { if (!N.has(n.id) && n.kind !== 'frame') continue; link(n.in, n.id, 'contains'); }
  for (const p of pages()) for (const m of pageText(p).matchAll(/\[\[([^\[\]\n]+)\]\]/g)) { const f = !findPage(m[1].trim()) && findFolder(m[1].trim()); if (f) link(p.id, f.id, 'link'); }
  for (const e of S.edges) link(e.from, e.to, e.type);
  for (const s of S.shapes) if (s.type === 'arrow' && s.a?.id && s.b?.id) link(s.a.id, s.b.id, 'sketch');
  // F-A47: the mesh. Each live session hangs off its host and its project, a subagent off its session, and a
  // session that runs in a card of this board off that card.
  const mesh = (r: MeshRow, up?: string) => {
    if (!r.live) return r.kids.forEach(k => mesh(k));
    const id = 'mesh:' + r.id; add(id, r.title.slice(0, 40), 'session', null)!.state = r.state;
    if (up) link(up, id, 'spawn');
    else { link(add('host:' + r.host, '@' + r.host, 'host', null)!.id, id, 'mesh'); link(add('proj:' + r.repo, r.repo, 'project', null)!.id, id, 'mesh'); if (r.card) link(r.card.id, id, 'mesh'); }
    r.kids.forEach(k => mesh(k, id));
  };
  if (INFO?.mesh && ($('#g-mesh') as HTMLInputElement).checked) meshRows().forEach(r => mesh(r));
  return { N, E };
}
function graphRebuild(move = true) {
  const { N, E } = graphData(); G.N = N; G.E = E;
  for (const g of N.values()) {
    if (G.pos.has(g.id)) continue;
    let x: number, y: number;
    if (g.ref) { x = (g.ref.x + g.ref.w / 2 - 1300) / 5; y = (g.ref.y + g.ref.h / 2 - 500) / 5; }
    else { const e = E.find(e => e.b === g.id || e.a === g.id), o = e && G.pos.get(e.a === g.id ? e.b : e.a), far = g.kind === 'host' || g.kind === 'project' ? 420 : 0; x = (o ? o.x : far) + (Math.random() - .5) * 80; y = (o?.y || 0) + (Math.random() - .5) * 80; }   // the mesh starts beside the pages, not among them
    G.pos.set(g.id, { x, y, vx: 0, vy: 0 });
  }
  for (const id of [...G.pos.keys()]) if (!N.has(id)) G.pos.delete(id);
  if (G.sel && !N.has(G.sel)) graphSelect(null);
  if (G.hover && !N.has(G.hover)) G.hover = null;
  if (G.drag && !N.has(G.drag.id)) G.drag = null;   // the mesh rebuilds the graph under the pointer (F-A47)
  if (move) G.alpha = Math.max(G.alpha, 0.5);
  graphKick();
}
function graphColors() {
  const c = (n: string) => cssVar(n);
  G.colors = { page: c('--link'), term: c('--accent'), ref: c('--muted'), ghost: c('--muted'), buffer: c('--link'),
    host: c('--fg'), project: c('--folder-node'), mesh: c('--line-strong'), 'st-running': c('--info'), 'st-waiting_permission': c('--warn'), 'st-waiting_input': c('--warn'), 'st-error': c('--err'), 'st-done': c('--ok'),
    link: c('--muted'), blockref: c('--ref'), folder: c('--folder-node'), contains: c('--line-strong'), spawn: c('--accent'), pipe: c('--pipe'), sketch: c('--ink-red'), fg: c('--fg'), muted: c('--muted'), bg: c('--bg'), panel: c('--panel'), accent: c('--accent') };
}
function graphTick() {
  const nodes = [...G.N.values()], P = G.pos, a = G.alpha;
  for (let i = 0; i < nodes.length; i++) {
    const p = P.get(nodes[i].id)!;
    for (let j = i + 1; j < nodes.length; j++) {
      const q = P.get(nodes[j].id)!; let dx = p.x - q.x, dy = p.y - q.y, d2 = dx * dx + dy * dy;
      if (d2 < 1) { dx = Math.random() - .5; dy = Math.random() - .5; d2 = 1; }
      const f = Math.min(4200 / d2, 6) * a, d = Math.sqrt(d2);
      p.vx += dx / d * f; p.vy += dy / d * f; q.vx -= dx / d * f; q.vy -= dy / d * f;
    }
    p.vx -= p.x * 0.004 * a; p.vy -= p.y * 0.004 * a;
  }
  for (const e of G.E) {
    const p = P.get(e.a)!, q = P.get(e.b)!, dx = q.x - p.x, dy = q.y - p.y, d = Math.max(1, Math.hypot(dx, dy));
    const f = (d - (e.type === 'link' ? 90 : 120)) * 0.03 * a;
    p.vx += dx / d * f; p.vy += dy / d * f; q.vx -= dx / d * f; q.vy -= dy / d * f;
  }
  for (const n of nodes) {
    const p = P.get(n.id)!;
    if (G.drag?.id === n.id) { p.vx = p.vy = 0; continue; }
    p.vx *= 0.82; p.vy *= 0.82; p.x += clamp(p.vx, -30, 30); p.y += clamp(p.vy, -30, 30);
  }
  G.alpha = G.drag ? Math.max(G.alpha, 0.3) : G.alpha * 0.985;
}
const gRadius = (g: GraphNodeG) => (g.kind === 'buffer' || g.kind === 'ghost' || g.kind === 'session' ? 5 : 6) + Math.sqrt(g.deg) * 2.6;
function gToWorld(sx: number, sy: number) { const r = gCanvas.getBoundingClientRect(); return { x: (sx - r.width / 2) / G.cam.z + G.cam.x, y: (sy - r.height / 2) / G.cam.z + G.cam.y }; }
function graphDraw() {
  const dpr = devicePixelRatio || 1, r = gCanvas.getBoundingClientRect(), W = Math.round(r.width * dpr), H = Math.round(r.height * dpr);
  if (gCanvas.width !== W || gCanvas.height !== H) { gCanvas.width = W; gCanvas.height = H; }
  const C = G.colors!, ctx = gctx, z = G.cam.z;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, r.width, r.height);
  ctx.translate(r.width / 2, r.height / 2); ctx.scale(z, z); ctx.translate(-G.cam.x, -G.cam.y);
  const focus = G.hover || G.sel, q = ($('#g-q') as HTMLInputElement).value.trim().toLowerCase();
  const near = new Set(focus ? [focus] : []);
  if (focus) for (const e of G.E) { if (e.a === focus) near.add(e.b); if (e.b === focus) near.add(e.a); }
  const dim = (id: string) => (focus && !near.has(id)) || (q && !G.N.get(id)?.label.toLowerCase().includes(q));
  for (const e of G.E) {
    const p = G.pos.get(e.a)!, s = G.pos.get(e.b)!, hot = focus && (e.a === focus || e.b === focus);
    ctx.globalAlpha = focus ? (hot ? 0.95 : 0.16) : (e.type === 'link' ? 0.45 : 0.7);
    ctx.strokeStyle = C[e.type] || C.muted; ctx.lineWidth = (hot ? 2 : 1.2) / Math.sqrt(z);
    ctx.setLineDash(e.type === 'sketch' ? [5, 4] : e.type === 'blockref' ? [2, 3] : e.type === 'contains' || e.type === 'mesh' ? [1, 3] : []);
    ctx.beginPath(); ctx.moveTo(p.x, p.y); ctx.lineTo(s.x, s.y); ctx.stroke();
    if (e.type === 'pipe' || e.type === 'spawn') {   // direction tick at 60 %
      const mx = p.x + (s.x - p.x) * .6, my = p.y + (s.y - p.y) * .6, an = Math.atan2(s.y - p.y, s.x - p.x), k = 6;
      ctx.setLineDash([]); ctx.beginPath(); ctx.moveTo(mx - Math.cos(an - .5) * k, my - Math.sin(an - .5) * k); ctx.lineTo(mx, my); ctx.lineTo(mx - Math.cos(an + .5) * k, my - Math.sin(an + .5) * k); ctx.stroke();
    }
  }
  ctx.setLineDash([]);
  for (const g of G.N.values()) {
    const p = G.pos.get(g.id)!, rad = gRadius(g), d = dim(g.id);
    ctx.globalAlpha = d ? 0.38 : 1;
    ctx.fillStyle = (g.kind === 'session' ? C['st-' + g.state] : C[g.kind]) || C.muted; ctx.strokeStyle = C.bg; ctx.lineWidth = 2 / z;
    ctx.beginPath();
    if (g.kind === 'buffer' || g.kind === 'ghost') ctx.arc(p.x, p.y, rad, 0, Math.PI * 2);
    else if (g.kind === 'session') { const w = rad * 1.25; ctx.moveTo(p.x, p.y - w); ctx.lineTo(p.x + w, p.y); ctx.lineTo(p.x, p.y + w); ctx.lineTo(p.x - w, p.y); ctx.closePath(); }   // a diamond, in its state's colour
    else if (g.kind === 'host') { for (let k = 0; k < 6; k++) { const an = Math.PI / 3 * k; ctx[k ? 'lineTo' : 'moveTo'](p.x + Math.cos(an) * rad * 1.2, p.y + Math.sin(an) * rad * 1.2); } ctx.closePath(); }
    else if (g.kind === 'folder') { const w = rad * 1.5; ctx.moveTo(p.x - w, p.y - rad * .7); ctx.lineTo(p.x - w * .3, p.y - rad * .7); ctx.lineTo(p.x - w * .15, p.y - rad); ctx.lineTo(p.x + w, p.y - rad); ctx.lineTo(p.x + w, p.y + rad); ctx.lineTo(p.x - w, p.y + rad); ctx.closePath(); }
    else ctx.rect(p.x - rad, p.y - rad, rad * 2, rad * 2);
    if (g.kind === 'ghost') { ctx.fillStyle = C.bg; ctx.fill(); ctx.setLineDash([3, 2]); ctx.strokeStyle = C.muted; ctx.lineWidth = 1.2 / z; ctx.stroke(); ctx.setLineDash([]); }
    else if (g.kind === 'project') { ctx.fillStyle = C.bg; ctx.fill(); ctx.strokeStyle = C.project; ctx.lineWidth = 2.5 / z; ctx.stroke(); }   // a hollow square: a folder on some host, not one of this board
    else { ctx.fill(); ctx.stroke(); }
    if (g.id === G.sel) { ctx.beginPath(); ctx.arc(p.x, p.y, rad + 5 / z, 0, Math.PI * 2); ctx.strokeStyle = C.accent; ctx.lineWidth = 2 / z; ctx.stroke(); }
    const showLabel = z > 0.7 || near.has(g.id) || g.deg >= 3 || g.kind === 'host' || g.kind === 'project' || (q && !d);
    if (showLabel) {
      ctx.globalAlpha = d ? 0.25 : 1;
      ctx.font = `${g.id === focus || g.kind === 'folder' || g.kind === 'host' || g.kind === 'project' ? 600 : 400} ${12 / Math.sqrt(z)}px ${MONO}`;
      ctx.fillStyle = g.kind === 'ghost' ? C.muted : C.fg; ctx.textAlign = 'center'; ctx.textBaseline = 'top';
      ctx.fillText(g.label, p.x, p.y + rad + 4 / z);
    }
  }
  ctx.globalAlpha = 1;
}
function graphLoop() {
  G.raf = 0; if (VIEW !== 'graph') return;
  if (G.alpha > 0.01) graphTick();
  graphDraw();
  if (G.alpha > 0.01 || G.drag) G.raf = requestAnimationFrame(graphLoop);
}
function graphKick() { if (VIEW === 'graph' && !G.raf) G.raf = requestAnimationFrame(graphLoop); }
function graphStart() {
  graphColors(); const first = !G.pos.size; graphRebuild();
  if (first) { for (let i = 0; i < 220; i++) graphTick(); G.alpha = 0.3; graphFit(); }
  graphKick();
}
function graphStop() { cancelAnimationFrame(G.raf); G.raf = 0; }
function graphFit() {
  const ps = [...G.pos.values()]; if (!ps.length) return;
  const r = gCanvas.getBoundingClientRect(), xs = ps.map(p => p.x), ys = ps.map(p => p.y);
  const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
  G.cam = { x: (x0 + x1) / 2, y: (y0 + y1) / 2, z: clamp(Math.min((r.width - 160) / Math.max(1, x1 - x0), (r.height - 140) / Math.max(1, y1 - y0)), 0.3, 2.2) };
  graphKick();
}
function gHit(sx: number, sy: number) {
  const w = gToWorld(sx, sy); let best: string | null = null, bd = Infinity;
  for (const g of G.N.values()) { const p = G.pos.get(g.id)!, d = Math.hypot(p.x - w.x, p.y - w.y); if (d < gRadius(g) + 6 / G.cam.z && d < bd) { bd = d; best = g.id; } }
  return best;
}
function graphSelect(id: string | null) {
  const card = $('#g-card')!, g = id ? G.N.get(id) : undefined;   // a card's button can outlive the node it names (F-A47)
  G.sel = g ? id : null;
  if (!g || !id) { card.hidden = true; graphKick(); return; }
  card.hidden = false; card.replaceChildren();
  const row = g.kind === 'session' ? meshFlat().find(r => 'mesh:' + r.id === id) : undefined, onMesh = g.kind === 'host' || g.kind === 'project' || g.kind === 'session';
  const head = el('div', 'gc-head'); head.innerHTML = '<b></b><span class="badge"></span><button class="mini gc-x" title="Show everything again (Esc, or click empty space)">✕</button>';
  $('.gc-x', head)!.onclick = () => graphSelect(null);
  $('b', head)!.textContent = g.label; $('.badge', head)!.textContent = (g.kind === 'buffer' ? 'page' : g.kind === 'ghost' ? 'no page yet' : onMesh ? (row ? meshName(row) + ' @' + row.host : g.kind) : badgeOf(g.ref!)) + (g.ref ? tagsOf(g.ref).map(t => ' #' + t).join('') : '');
  const nb = G.E.filter(e => e.a === id || e.b === id).map(e => ({ id: e.a === id ? e.b : e.a, type: e.type }));
  const pre = el('pre'); pre.textContent = g.ref ? (g.kind === 'buffer' ? pageText(g.ref as PageNode).split('\n').slice(0, 8).join('\n') : snapshotText(g.ref, 8)) : row ? meshText(row)
    : onMesh ? nb.length + ' live session' + (nb.length === 1 ? '' : 's') + ' ' + (g.kind === 'host' ? 'on this host.' : 'in this project.') : 'Linked from ' + nb.map(x => G.N.get(x.id)?.label).join(', ') + '.';
  const links = el('div', 'gc-links');
  for (const x of nb.slice(0, 12)) { const b = el('button', 'chip'); b.textContent = (G.N.get(x.id)?.label || '?') + ' · ' + x.type; b.onclick = () => { graphSelect(x.id); graphCenter(x.id); }; links.append(b); }
  const acts = el('div', 'ex-btns');
  const B = (label: string, fn: () => unknown) => { const b = el('button', 'tb'); b.textContent = label; b.onclick = fn; acts.append(b); };
  if (g.ref) { const ad = el('div', 'gc-addr'); const code = el('code'); code.textContent = addrOf(g.ref); const cp = el('button', 'mini', '⧉'); cp.title = 'Copy the address'; cp.onclick = () => copyText(addrOf(g.ref!)); ad.append(code, cp); card.append(ad); }
  if (g.kind === 'ghost') B('Create page', () => { const n = openPage(g.label, null, true); graphRebuild(); edOpen(n); });
  if (g.kind === 'buffer') B('Open in editor', () => edOpen(g.ref));
  if (row) B('Show in the Agents view', () => meshOpen(row.id));
  if (g.ref) B('Show on canvas', () => { setView('canvas'); jumpNode(g.ref!); });
  if (g.ref) B(g.ref.kind === 'frame' ? 'Enter as workspace' : 'Open as tab', () => { setView('canvas'); g.ref!.kind === 'frame' ? wsEnter(g.ref) : focusOpen(g.ref); });
  const hint = el('div', 'gc-hint', 'Neighbours of ' + g.label + ' are bright; the rest is dimmed. Esc, ✕ or a click on empty space shows all.');
  card.append(head, pre, ...(nb.length ? [links] : []), acts, hint);
  graphKick();
}
function graphCenter(id: string) {
  const p = G.pos.get(id); if (!p) return;
  const from = { ...G.cam }, t0 = performance.now();
  const step = (now: number) => { const k = Math.min(1, (now - t0) / 300), e = 1 - (1 - k) ** 3; G.cam.x = from.x + (p.x - from.x) * e; G.cam.y = from.y + (p.y - from.y) * e; graphDraw(); if (k < 1) requestAnimationFrame(step); };
  requestAnimationFrame(step);
}
gCanvas.addEventListener('pointerdown', ev => {
  const r = gCanvas.getBoundingClientRect(), sx = ev.clientX - r.left, sy = ev.clientY - r.top, id = gHit(sx, sy);
  gCanvas.setPointerCapture(ev.pointerId);
  const start = { x: ev.clientX, y: ev.clientY, cam: { ...G.cam } }; let moved = false;
  if (id) G.drag = { id };
  const mv = (e: PointerEvent) => {
    if (Math.hypot(e.clientX - start.x, e.clientY - start.y) > 3) moved = true;
    if (G.drag) { const w = gToWorld(e.clientX - r.left, e.clientY - r.top), p = G.pos.get(id!)!; p.x = w.x; p.y = w.y; G.alpha = Math.max(G.alpha, 0.3); }
    else if (id && !G.N.has(id)) return;   // the node it held is gone
    else { G.cam.x = start.cam.x - (e.clientX - start.x) / G.cam.z; G.cam.y = start.cam.y - (e.clientY - start.y) / G.cam.z; }
    graphKick(); if (!G.raf) graphDraw();
  };
  const up = () => {
    gCanvas.removeEventListener('pointermove', mv); gCanvas.removeEventListener('pointerup', up); gCanvas.removeEventListener('pointercancel', up);
    G.drag = null; if (!moved) graphSelect(id && G.N.has(id) ? id : null);
    graphKick();
  };
  gCanvas.addEventListener('pointermove', mv); gCanvas.addEventListener('pointerup', up); gCanvas.addEventListener('pointercancel', up);
});
gCanvas.addEventListener('pointermove', ev => {
  if (G.drag || ev.buttons) return;
  const r = gCanvas.getBoundingClientRect(), id = gHit(ev.clientX - r.left, ev.clientY - r.top);
  if (id !== G.hover) { G.hover = id; gCanvas.style.cursor = id ? 'pointer' : 'grab'; graphDraw(); }
});
gCanvas.addEventListener('pointerleave', () => { if (G.hover) { G.hover = null; graphDraw(); } });
gCanvas.addEventListener('dblclick', ev => {
  const r = gCanvas.getBoundingClientRect(), g = G.N.get(gHit(ev.clientX - r.left, ev.clientY - r.top)!); if (!g) return;
  if (g.kind === 'buffer') edOpen(g.ref);
  else if (g.kind === 'ghost') { const n = openPage(g.label, null, true); graphRebuild(); edOpen(n); }
  else if (g.kind === 'folder') jumpFolder(g.ref as FrameNode);
  else if (g.kind === 'session') meshOpen(g.id.slice(5));
  else if (g.ref) { setView('canvas'); jumpNode(g.ref); }
});
gCanvas.addEventListener('wheel', e => {
  e.preventDefault();
  const r = gCanvas.getBoundingClientRect(), sx = e.clientX - r.left, sy = e.clientY - r.top, before = gToWorld(sx, sy);
  G.cam.z = clamp(G.cam.z * Math.exp(-e.deltaY * (e.deltaMode ? 0.05 : 0.002)), 0.15, 4);
  const after = gToWorld(sx, sy); G.cam.x += before.x - after.x; G.cam.y += before.y - after.y;
  graphDraw();
}, { passive: false });
$('#g-q')!.addEventListener('input', () => graphDraw());
$('#g-q')!.addEventListener('keydown', e => {
  if (e.key !== 'Enter') return;
  const q = (e.target as HTMLInputElement).value.trim().toLowerCase(), g = [...G.N.values()].find(g => g.label.toLowerCase().includes(q));
  if (g) { graphSelect(g.id); graphCenter(g.id); }
});
$('#g-all')!.onchange = $('#g-ghost')!.onchange = $('#g-mesh')!.onchange = () => graphRebuild();
$('#g-fit')!.onclick = () => { graphFit(); graphDraw(); };
matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', () => { graphColors(); if (VIEW === 'graph') graphDraw(); });

// ------------------------------------------------------------------ outline view: the whole workspace as a tree
export function renderOutline() {
  const list = $('#ol-list')!, open = new Set($$('#ol-list details:not([open])').map(d => d.dataset.k));
  list.replaceChildren();
  const groups = new Map<string, { f: FrameNode | null; items: BoardNode[] }>(frameList().sort((a, b) => fullPath(a).localeCompare(fullPath(b))).map(f => [f.id, { f, items: [] }])); groups.set('', { f: null, items: [] });
  const groupOf = (n: BoardNode): string => (n.in && S.nodes[n.in] ? n.in : '');
  for (const n of nodeList()) groups.get(groupOf(n))!.items.push(n);
  const row = (n: BoardNode, depth: number, box: HTMLElement): void => {
    const r = el('div', 'ol-row'); r.style.setProperty('--d', depth as unknown as string);
    r.innerHTML = '<span class="ol-k"></span><button class="ol-name"></button><span class="ol-meta"></span><span class="ol-acts"></span>';
    $('.ol-k', r)!.textContent = n.kind === 'buffer' ? 'page' : badgeOf(n);
    $('.ol-name', r)!.textContent = depth && parentOf(n.id) ? n.name : pathOf(n.id);
    $('.ol-name', r)!.onclick = () => (n.kind === 'buffer' ? edOpen(n) : (setView('canvas'), jumpNode(n)));
    let meta: string | undefined = '';
    if (n.kind === 'buffer') { const t = pageText(n), links = (t.match(/\[\[[^\]]+\]\]/g) || []).length, bl = backlinksOf(n).length; meta = [`${t.split('\n').length} lines`, links && `${links} links out`, bl && `${bl} in`].filter(Boolean).join(' · '); }
    else if (n.kind === 'term') meta = n.backend === 'pty' ? 'real shell' : 'inactive shell';
    else if (n.kind === 'acp') meta = agentLabel(n.agent) + ' · ' + (SESS[n.id]?.state || '…').replace(/_/g, ' ');
    else if (n.kind === 'ref') meta = 'from ' + (n.srcLabel || '?');
    const pipes = S.edges.filter(e => e.from === n.id && e.type !== 'spawn').map(e => `${e.type} → ${S.nodes[e.to]?.name}`);
    $('.ol-meta', r)!.textContent = [meta, ...pipes].filter(Boolean).join(' · ');
    const acts = $('.ol-acts', r)!, B = (t: string, title: string, fn: () => unknown) => { const b = el('button', 'mini'); b.textContent = t; b.title = title; b.onclick = fn; acts.append(b); };
    B('canvas', 'Show on the canvas', () => { setView('canvas'); jumpNode(n); });
    if (n.kind === 'buffer') B('edit', 'Open in the editor', () => edOpen(n));
    box.append(r);
    if (n.kind === 'buffer') for (const h of headingsOf(pageText(n)).filter(h => h.level > 1 || headingsOf(pageText(n)).length > 1)) {
      const hr = el('button', 'ol-h'); hr.style.setProperty('--d', depth + h.level - 1 as unknown as string); hr.textContent = h.text; hr.onclick = () => edOpen(n, h.pos); box.append(hr);
    }
    for (const c of childrenOf(n.id, 'spawn')) row(c, depth + 1, box);
  };
  for (const [k, g] of groups) {
    if (!g.items.length) continue;
    const d = el('details', 'ol-group'); d.dataset.k = k || 'loose'; d.open = !open.has(d.dataset.k);
    const sm = el('summary'); sm.innerHTML = '<b></b> <span class="muted"></span>';
    $('b', sm)!.textContent = g.f ? fullPath(g.f) + '/' : 'Loose on the canvas'; $('span', sm)!.textContent = `${g.items.length} node${g.items.length > 1 ? 's' : ''}`;
    d.append(sm);
    const roots = g.items.filter(n => { const p = parentOf(n.id); return !p || !S.nodes[p] || groupOf(S.nodes[p]) !== k; });
    for (const n of roots.sort((a, b) => a.y - b.y || a.x - b.x)) row(n, 0, d);
    list.append(d);
  }
}

// ------------------------------------------------------------------ brain tasks: server snapshots, never a browser-side writer or cache
type BrainTask = {
  id: string; number: string; revision: number; title: string; body?: string; tags: string[];
  props: { state: string; priority?: string | null; due?: string | null; scheduled?: string | null };
  owner?: string; owner_title?: string; created_by?: string; created_by_title?: string; why?: string; warning?: string; date_list_ended?: boolean;
};
type BrainAgenda = { overdue: BrainTask[]; dated: Record<string, BrainTask[]>; next: BrainTask[] };
type BrainFields = { title?: string; body?: string; state?: string; priority?: string | null; due?: string | null; scheduled?: string | null; tags?: string[]; add_tags?: string[]; remove_tags?: string[]; expect_revision?: number };
type BrainArrangement = 'columns' | 'agenda';
type BrainFilter = { q: string; tag: string; state: string };
type BrainGroup = { id: string; title: string; days: { date?: string; tasks: BrainTask[] }[] };
type BrainRow = { key: string; task: BrainTask };
const BRAIN_KEYWORDS = ['TODO', 'NEXT', 'WAITING', 'HOLD', 'SOMEDAY', 'DONE', 'CANCELLED'];
const BRAIN_COLUMN: Record<string, string> = { TODO: 'TODO', SOMEDAY: 'TODO', LATER: 'TODO', NEXT: 'NEXT', DOING: 'NEXT', NOW: 'NEXT', WAITING: 'WAITING', HOLD: 'WAITING', DONE: 'DONE', CANCELLED: 'DONE' };
const BRAIN_GROUPS = { TODO: 'To do', NEXT: 'Next', WAITING: 'Waiting', DONE: 'Done' };
const BRAIN_STEP = Object.keys(BRAIN_GROUPS).map(k => k.toLowerCase());
const brainEmptyFilter = (): BrainFilter => ({ q: '', tag: '', state: '' });
const brainToday = () => new Date().toISOString().slice(0, 10);
const BT = {
  arrangement: 'columns' as BrainArrangement,
  availability: 'checking' as 'checking' | 'online' | 'offline' | 'unconfigured',
  error: '', truncated: false, filter: brainEmptyFilter(), today: brainToday(), groups: [] as BrainGroup[],
  selected: null as BrainRow | null, rows: [] as BrainRow[], detail: null as string | null,
  editing: null as BrainTask | null, feedback: new Map<string, string>(), message: '', writing: false,
  feed: null as EventSource | null, feedDown: false, timer: 0,
  refreshing: null as Promise<void> | null, queued: null as Promise<void> | null,
};
const brainPane = $('#tk-brain')!, brainQuick = $<HTMLInputElement>('#tk-brain-quick')!;
const brainDetail = $<HTMLDialogElement>('#tk-brain-detail')!, brainEditor = $<HTMLDialogElement>('#tk-brain-editor')!, brainFilter = $<HTMLDialogElement>('#tk-brain-filter')!;
const brainEditorForm = $<HTMLFormElement>('form', brainEditor)!, brainFilterForm = $<HTMLFormElement>('form', brainFilter)!;
const brainField = (f: HTMLFormElement, name: string) => f.elements.namedItem(name) as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;
const brainPriority = $<HTMLSelectElement>('[name="priority"]', brainEditorForm)!;
for (const kw of BRAIN_KEYWORDS) {
  for (const f of [brainEditorForm, brainFilterForm]) {
    const opt = el('option', '', kw); opt.value = kw.toLowerCase(); brainField(f, 'state').append(opt);
  }
}
class BrainHttpError extends Error {
  code: string; status: number;
  constructor(message: string, code: string, status: number) { super(message); this.code = code; this.status = status; }
}
async function brainRequest<T>(path: string, method = 'GET', body?: BrainFields): Promise<T> {
  const r = await hFetch(null, '/api/brain/' + path, { method, ...(body && { body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } }) });
  const value = await r.json().catch(() => null);
  if (!r.ok || !value) throw new BrainHttpError(value?.error || 'brain is unavailable', value?.code || '', r.status);
  return value;
}
async function brainList({ q, tag, state }: BrainFilter) {
  const limit = 100, params = new URLSearchParams({ state: state || 'all', limit: String(limit) });
  if (q) params.set('q', q);
  if (tag) params.set('tag', tag);
  const tasks = new Map<string, BrainTask>();   // Offset pages can overlap if an external write changes the order mid-read.
  for (let offset = 0; ; offset += limit) {
    params.set('offset', String(offset));
    const page = (await brainRequest<{ tasks: BrainTask[] }>('tasks?' + params)).tasks;
    const previousSize = tasks.size;
    for (const task of page) tasks.set(task.id, task);
    const truncated = page.length > 0 && tasks.size === previousSize;
    if (truncated || page.length < limit) return { tasks: [...tasks.values()], truncated };
  }
}
async function brainGroups(arrangement: typeof BT.arrangement, filter: BrainFilter, today: string): Promise<{ groups: BrainGroup[]; truncated: boolean }> {
  if (arrangement === 'columns') {
    const { tasks, truncated } = await brainList(filter);
    const groups = Object.entries(BRAIN_GROUPS).map(([id, title]) => ({ id, title, days: [{ tasks: [] as BrainTask[] }] }));
    for (const task of tasks) {
      const col = BRAIN_COLUMN[task.props.state.toUpperCase()] || 'TODO';
      groups[BRAIN_STEP.indexOf(col.toLowerCase())].days[0].tasks.push(task);
    }
    return { groups, truncated };
  }
  const params = new URLSearchParams({ from: today, days: '7' });
  if (filter.tag) params.set('tag', filter.tag);
  // Agenda has a tag filter but no q or state parameter: intersect by id, keeping brain's agenda order and reasons.
  const [agenda, matches] = await Promise.all([
    brainRequest<BrainAgenda>('agenda?' + params),
    filter.q || filter.state ? brainList(filter) : null,
  ]);
  const ids = matches && new Set(matches.tasks.map(t => t.id));
  const keep = (tasks: BrainTask[] = []) => ids ? tasks.filter(t => ids.has(t.id)) : tasks;
  const coming = Object.keys(agenda.dated).sort().filter(date => date > today).map(date => ({ date, tasks: keep(agenda.dated[date]) })).filter(day => day.tasks.length);
  return { groups: [
    { id: 'overdue', title: 'Overdue', days: [{ tasks: keep(agenda.overdue) }] },
    { id: 'today', title: 'Today', days: [{ tasks: keep(agenda.dated[today]) }] },
    { id: 'coming', title: 'Coming days', days: coming },
    { id: 'next', title: 'Next actions', days: [{ tasks: keep(agenda.next) }] },
  ], truncated: matches?.truncated ?? false };
}
function brainTasksShowing() { return BT.availability === 'online'; }
function brainTasksChrome() {
  const show = brainTasksShowing();
  $('#tk-arrangements')!.hidden = !show; brainPane.hidden = !show; $('#tk-brain-tools')!.hidden = !show;
  $('#tk-retry')!.hidden = show || BT.availability === 'checking';
  $('#tk-brain-keys')!.hidden = !show;
  for (const b of $$<HTMLButtonElement>('[data-task-view]')) {
    b.setAttribute('aria-pressed', String(b.dataset.taskView === BT.arrangement));
  }
  $('#tk-status')!.textContent = BT.availability === 'checking' ? 'Checking brain…'
    : BT.availability === 'unconfigured' ? 'brain is not configured.'
    : BT.availability === 'offline' ? `brain is unavailable. ${BT.error}`.trim()
    : BT.error || (show && !BT.groups.length ? 'Loading brain tasks…' : [
      show && BT.truncated ? 'Task list cut short: brain returned a page with no new tasks.' : '',
      BT.feedDown ? 'brain change feed unavailable. Refreshing periodically.' : '',
    ].filter(Boolean).join(' '));
  $('#tk-brain-filters')!.textContent = [BT.filter.q, BT.filter.tag && `tag: ${BT.filter.tag}`, BT.filter.state && `state: ${BT.filter.state}`].filter(Boolean).join(' · ');
  const message = $('#tk-brain-message')!;
  message.textContent = BT.message; message.hidden = !BT.message;
}
function brainTasksArrange(arrangement: BrainArrangement) {
  if (BT.arrangement !== arrangement) { BT.arrangement = arrangement; BT.groups = []; }
  brainTasksChrome(); brainTasksRender(); void brainTasksRefresh();
}
function brainTasksStart() {
  BT.availability = 'checking';
  brainTasksChrome();
  void brainTasksRefresh();
  // A task newly hidden from this token disappears without a feed event; also recheck the UTC agenda date.
  BT.timer = window.setInterval(() => void brainTasksRefresh(), 60000);
}
function brainTasksStop() {
  BT.feed?.close(); BT.feed = null; clearInterval(BT.timer); BT.feedDown = false;
  BT.groups = []; BT.rows = []; BT.selected = null; brainPane.replaceChildren();
  for (const d of [brainDetail, brainEditor, brainFilter]) if (d.open) d.close();
}
document.addEventListener('visibilitychange', () => {
  if (VIEW === 'tasks' && document.visibilityState === 'visible') void brainTasksRefresh();
});
function brainTasksFeed() {
  if (BT.availability === 'unconfigured') { BT.feed?.close(); BT.feed = null; return; }
  if (BT.feed && BT.feed.readyState !== EventSource.CLOSED) return;
  const feed = BT.feed = new EventSource('/api/brain/changes');
  const update = (up: boolean) => {
    if (BT.feed !== feed) return;
    const refresh = up || !BT.feedDown;
    BT.feedDown = !up; brainTasksChrome();
    if (refresh) void brainTasksRefresh();
  };
  feed.addEventListener('tasks', (e: MessageEvent<string>) => update(e.data === 'ready' || e.data === 'changed'));
  feed.onerror = () => update(false);
}
function brainTasksRefresh(): Promise<void> | null {
  if (VIEW !== 'tasks') return null;
  if (!BT.refreshing) return BT.refreshing = brainTasksRead().finally(() => { BT.refreshing = null; });
  // One trailing snapshot if changes arrived during the current read.
  return BT.queued ??= BT.refreshing.then(async () => { BT.queued = null; await brainTasksRefresh(); });
}
async function brainTasksRead() {
  const { arrangement, filter } = BT, today = brainToday();
  let groups: BrainGroup[] = [], truncated = false, error = '', availability: typeof BT.availability = 'online';
  try { ({ groups, truncated } = await brainGroups(arrangement, filter, today)); }
  catch (e) {
    if (e instanceof BrainHttpError && e.code === 'brain_not_configured') availability = 'unconfigured';
    else if (e instanceof BrainHttpError && e.status === 400) error = e.message;
    else { availability = 'offline'; if (e instanceof BrainHttpError && e.code !== 'brain_unavailable') error = e.message; }
  }
  if (VIEW !== 'tasks' || arrangement !== BT.arrangement || filter !== BT.filter) return;
  Object.assign(BT, { groups, truncated, today, error, availability });
  brainTasksChrome();
  if (brainTasksShowing()) brainTasksRender();
  else {
    brainPane.replaceChildren(); BT.rows = []; BT.selected = null;
    if (brainDetail.open) brainDetail.close();
  }
  brainTasksFeed();
}
function brainTaskMeta(t: BrainTask): [string, string?][] {
  const { state, priority, scheduled, due } = t.props;
  const open = state !== 'done' && state !== 'cancelled';
  const overdue = (date: string) => open && date.slice(0, 10) < BT.today;
  const date = (label: string, value: string, over: boolean): [string, string?] => [label + ' ' + value + (over ? ' · overdue' : ''), over ? 'over' : ''];
  const parts: [string, string?][] = [[state.toUpperCase()]];
  if (priority) parts.push(['#' + priority, 'prio']);
  if (scheduled) parts.push(date('Scheduled', scheduled, !due && overdue(scheduled)));
  if (due) parts.push(date('Deadline', due, overdue(due)));
  if (t.why) parts.push([t.why === 'due+scheduled' ? 'Due and scheduled' : t.why === 'due' ? 'Due' : t.why === 'scheduled' ? 'Scheduled' : t.why]);
  if (t.tags.length) parts.push([t.tags.map(tag => '#' + tag).join(' ')]);
  parts.push(['For: ' + (t.owner_title || t.owner || 'not reported')], ['By: ' + (t.created_by_title || t.created_by || 'not reported')]);
  return parts;
}
function brainTasksRender() {
  const focus = document.activeElement?.closest<HTMLElement>('#tk-brain .tk-card')?.dataset.key;
  const rows: BrainRow[] = [];
  const cols = BT.groups.map(({ id, title, days }) => {
    const column = el('section', 'tk-col'); column.dataset.col = id;
    const h = el('h3', '', title), cards = el('div', 'tk-cards');
    h.append(el('span', 'tk-n', days.reduce((n, day) => n + day.tasks.length, 0)));
    column.append(h, cards);
    for (const { date, tasks } of days) {
      if (date) cards.append(el('h4', 'tk-agenda-day', date));
      for (const task of tasks) {
        const key = `${id}:${date || ''}:${task.id}:${task.why || ''}`, row = { key, task }; rows.push(row);
        const card = el('div', 'tk-card' + (BRAIN_COLUMN[task.props.state.toUpperCase()] === 'DONE' ? ' done' : ''));
        card.dataset.key = key; card.dataset.taskId = task.id; card.tabIndex = -1;
        const meta = el('div', 'tk-meta');
        meta.append(...brainTaskMeta(task).map(([text, cls]) => el('span', cls, text)));
        const open = el('button', 'tk-ref', `task:${task.number}`); open.type = 'button'; open.title = 'Open task (Enter)';
        open.onclick = () => brainTaskOpen(task);
        card.append(el('div', 'tk-t', task.title), meta, open);
        const feedback = BT.feedback.get(task.id);
        if (feedback) card.append(el('p', 'tk-feedback', feedback));
        card.onclick = () => brainTaskSelect(row);
        card.ondblclick = () => brainTaskOpen(task);
        cards.append(card);
      }
    }
    if (!cards.childElementCount) cards.append(el('p', 'muted small', 'Nothing here.'));
    return column;
  });
  BT.rows = rows;
  const selected = rows.find(r => r.key === BT.selected?.key) || rows.find(r => r.task.id === BT.selected?.task.id) || null;
  brainPane.replaceChildren(...cols);
  brainTaskSelect(selected);
  if (focus) ($$('.tk-card', brainPane).find(c => c.dataset.key === focus) || $('.tk-card.on', brainPane))?.focus({ preventScroll: true });
  if (brainDetail.open) {
    const task = rows.find(r => r.task.id === BT.detail)?.task;
    if (task) brainTaskDetail(task); else brainDetail.close();
  }
}
function brainTaskSelect(row: BrainRow | null) {
  BT.selected = row;
  for (const card of $$('.tk-card', brainPane)) card.classList.toggle('on', card.dataset.key === row?.key);
}
function brainTaskDetail(t: BrainTask) {
  $('#tk-brain-detail-title')!.textContent = t.title;
  $('.tk-detail-meta', brainDetail)!.textContent = [`task:${t.number}`, ...brainTaskMeta(t).map(([text]) => text)].join(' · ');
  $('.tk-body', brainDetail)!.textContent = t.body || '(No body)';
  $('#tk-brain-edit')!.hidden = BT.writing;
}
function brainTaskOpen(t: BrainTask) {
  BT.detail = t.id; brainTaskDetail(t); if (!brainDetail.open) brainDetail.showModal();
}
function brainFormMessage(message: string) {
  const p = $('.tk-form-message', brainEditor)!; p.textContent = message; p.hidden = !message;
}
function brainTaskEdit(t: BrainTask | null, title = '', hint = '') {
  if (BT.writing || !brainTasksShowing()) return;
  if (brainDetail.open) brainDetail.close();
  BT.editing = t;
  $('#tk-brain-editor-title')!.textContent = t ? `Edit task:${t.number}` : 'New brain task';
  const priority = t?.props.priority ?? '';
  brainPriority.querySelector('[data-stored-priority]')?.remove();
  if (![...brainPriority.options].some(option => option.value === priority)) {
    const option = new Option(priority, priority);
    option.dataset.storedPriority = '';
    brainPriority.add(option);
  }
  const values = { title: t?.title ?? title, body: t?.body || '', state: t?.props.state || 'todo', priority, scheduled: t?.props.scheduled || '', due: t?.props.due || '', add_tags: '', remove_tags: '' };
  for (const [key, value] of Object.entries(values)) brainField(brainEditorForm, key).value = value;
  $('#tk-edit-tags-label')!.textContent = t ? 'Add tags' : 'Tags';
  $('#tk-brain-remove-tags')!.hidden = !t;
  brainFormMessage(hint);
  brainEditor.showModal();
}
async function brainTaskWrite(t: BrainTask | null, fields: BrainFields): Promise<string | null> {
  if (BT.writing) return 'A brain save is already in progress.';
  if (!brainTasksShowing()) return 'brain is unavailable. Nothing was sent.';
  BT.writing = true; BT.message = '';
  if (t) BT.feedback.delete(t.id);
  let failure: string | null = null;
  try {
    const saved = t
      ? await brainRequest<BrainTask>(`tasks/${encodeURIComponent(t.id)}`, 'PATCH', { ...fields, expect_revision: t.revision })
      : await brainRequest<BrainTask>('tasks', 'POST', fields);
    const message = saved.warning || (saved.date_list_ended ? 'Date list ended.' : '');
    if (message) { BT.feedback.set(saved.id, message); BT.message = message; }
    if (!t) toast(`Added task:${saved.number}.`);
  } catch (e) {
    failure = e instanceof BrainHttpError ? e.message : 'Could not reach brain. Check the current task before trying again.';
    BT.message = failure;
    if (t) BT.feedback.set(t.id, failure);
  } finally {
    // Never move or rewrite a card from a draft. A repeat, refusal or ambiguous network failure can all differ from it.
    await brainTasksRefresh();
    BT.writing = false;
    if (VIEW === 'tasks') brainTasksChrome();
  }
  return failure;
}
function brainTaskCycle(t: BrainTask, back: boolean) {
  const i = BRAIN_STEP.indexOf((BRAIN_COLUMN[t.props.state.toUpperCase()] || 'TODO').toLowerCase());
  void brainTaskWrite(t, { state: BRAIN_STEP[(i + (back ? 3 : 1)) % 4] });
}
function brainOpenFilter() {
  for (const [key, value] of Object.entries(BT.filter)) brainField(brainFilterForm, key).value = value;
  brainFilter.showModal();
}
function brainApplyFilter(filter: BrainFilter) {
  BT.filter = filter; BT.groups = []; brainFilter.close(); brainTasksChrome(); brainTasksRender(); void brainTasksRefresh();
}
function brainTasksKey(k: string): boolean {
  if (k === 'r') { void brainTasksRefresh(); return true; }
  if (!brainTasksShowing()) return false;
  if (k === 'a') { brainTasksArrange(BT.arrangement === 'columns' ? 'agenda' : 'columns'); return true; }
  if (k === 'j' || k === 'k' || k === 'ArrowDown' || k === 'ArrowUp') {
    const i = BT.rows.indexOf(BT.selected!), d = k === 'j' || k === 'ArrowDown' ? 1 : -1;
    brainTaskSelect(BT.rows[clamp(i < 0 ? 0 : i + d, 0, BT.rows.length - 1)] || null);
    const card = $('.tk-card.on', brainPane);
    card?.focus({ preventScroll: true }); card?.scrollIntoView({ block: 'nearest' }); return true;
  }
  if (k === '/') { brainOpenFilter(); return true; }
  if (k === 'n') { brainQuick.focus(); return true; }
  if (k === 'N') { brainTaskEdit(null); return true; }
  if (!['Enter', 'e', 't', 'T'].includes(k)) return false;
  const t = BT.selected?.task;
  if (!t) toast('Pick a task first (j / k or click).');
  else if (k === 'Enter') brainTaskOpen(t);
  else if (k === 'e') brainTaskEdit(t);
  else brainTaskCycle(t, k === 'T');
  return true;
}
function brainQuickFields(text: string): BrainFields | null {
  // The separator opts in to parsing, so prose containing # or a date is always a literal title.
  const i = text.lastIndexOf(' -- ');
  if (i < 0) return { title: text };
  const title = text.slice(0, i).trim(), tags: string[] = [], fields: BrainFields = { title };
  if (!title) return null;
  for (const token of text.slice(i + 4).trim().split(/\s+/)) {
    const tag = token.slice(1);
    if (token[0] === '#' && [...tag].length <= 64 && /^(?![+.-])[^\s"(),:\p{C}]+$/u.test(tag)) { tags.push(tag); continue; }
    const m = /^(due|scheduled):(\d{4}-\d{2}-\d{2})$/.exec(token);
    if (!m) return null;
    const field = m[1] as 'due' | 'scheduled', day = m[2], date = new Date(day);
    if (field in fields || day.startsWith('0000') || !Number.isFinite(+date) || date.toISOString().slice(0, 10) !== day) return null;
    fields[field] = day;
  }
  if (tags.length) fields.tags = tags;
  return fields;
}
$('#tk-retry')!.onclick = () => { void brainTasksRefresh(); };
for (const b of $$<HTMLButtonElement>('[data-task-view]')) b.onclick = () => brainTasksArrange(b.dataset.taskView as BrainArrangement);
$('#tk-brain-new')!.onclick = () => brainTaskEdit(null);
$('#tk-brain-search')!.onclick = brainOpenFilter;
$('#tk-brain-edit')!.onclick = () => brainTaskEdit(BT.rows.find(r => r.task.id === BT.detail)?.task ?? null);
$('#tk-brain-clear-filter')!.onclick = () => brainApplyFilter(brainEmptyFilter());
brainQuick.addEventListener('keydown', e => { if (e.key === 'Escape') brainQuick.blur(); });
$('#tk-brain-capture')!.onsubmit = async e => {
  e.preventDefault();
  const value = brainQuick.value, text = value.trim();
  if (!text || BT.writing) return;
  const fields = brainQuickFields(text);
  if (!fields) { brainTaskEdit(null, text, 'Could not read the capture suffix. Use the date and tag fields.'); return; }
  if (await brainTaskWrite(null, fields) === null && brainQuick.value === value) brainQuick.value = '';
};
brainFilterForm.onsubmit = e => {
  if ((e.submitter as HTMLButtonElement | null)?.formMethod === 'dialog') return;
  e.preventDefault();
  brainApplyFilter({ q: brainField(brainFilterForm, 'q').value.trim(), tag: brainField(brainFilterForm, 'tag').value.trim(), state: brainField(brainFilterForm, 'state').value });
};
brainEditorForm.onsubmit = async e => {
  if ((e.submitter as HTMLButtonElement | null)?.formMethod === 'dialog') return;
  e.preventDefault();
  if (brainEditorForm.inert) return;
  const t = BT.editing, value = (key: string) => brainField(brainEditorForm, key).value;
  const fields: BrainFields = {}, title = value('title'), body = value('body'), state = value('state');
  if (!title.trim()) { brainFormMessage('Title is required.'); return; }
  if (!t || title !== t.title) fields.title = title.trim();
  if (t ? body !== (t.body || '').replace(/\r\n?/g, '\n') : body) fields.body = body;
  if (!t || state !== t.props.state) fields.state = state;
  const priority = brainPriority.value;
  if (priority !== (t?.props.priority ?? '')) fields.priority = priority || null;
  for (const key of ['due', 'scheduled'] as const) {
    const v = value(key).trim() || null;
    if (t ? v !== (t.props[key] || null) : v) fields[key] = v;
  }
  const tags = (key: string) => value(key).split(/[\s,]+/).filter(Boolean);
  const add = tags('add_tags'), remove = tags('remove_tags');
  if (add.length) fields[t ? 'add_tags' : 'tags'] = add;
  if (t && remove.length) fields.remove_tags = remove;
  if (t && !Object.keys(fields).length) { brainEditor.close(); return; }
  const focused = document.activeElement as HTMLElement | null;
  brainEditorForm.inert = true;
  try {
    const failure = await brainTaskWrite(t, fields);
    if (!brainEditor.open) return;
    if (failure !== null) brainFormMessage(failure);
    else { brainEditor.close(); if (!t) brainQuick.value = ''; }
  } finally {
    brainEditorForm.inert = false;
    if (brainEditor.open) focused?.focus();
  }
};

export function toggleSide(open?: boolean | null) {
  open = open ?? !document.body.classList.contains('side-open');
  document.body.classList.toggle('side-open', open);
  if (S) { S.side = open; dirty(); }
  if (open) meshRender();
  if (VIEW === 'graph') setTimeout(graphDraw, 220);
}
export const PANE_W = 400, TREE_W = 240;
export function setTreeW(w: number, save?: boolean) {
  w = Math.round(Math.max(180, Math.min(w, 560, innerWidth * 0.5)));
  document.documentElement.style.setProperty('--tree-w', w + 'px');
  if (save && S) { S.treeW = w; dirty(); }
}
function wireGrip(g: HTMLElement, widthAt: (ev: PointerEvent) => number, set: (w: number, save: boolean) => void, reset: number) {
  g.addEventListener('pointerdown', e => {
    if (e.button !== 0) return; e.preventDefault(); g.setPointerCapture(e.pointerId);
    document.body.classList.add('pane-drag');
    const move = (ev: PointerEvent) => set(widthAt(ev), false);
    const up = (ev: PointerEvent) => { g.removeEventListener('pointermove', move); g.removeEventListener('pointerup', up); g.removeEventListener('pointercancel', up);
      document.body.classList.remove('pane-drag'); set(widthAt(ev), true); };
    g.addEventListener('pointermove', move); g.addEventListener('pointerup', up); g.addEventListener('pointercancel', up);
  });
  g.addEventListener('dblclick', () => set(reset, true));
}
// setPaneW keeps its graph redraw timer on itself (setPaneW.t).
type PaneWidthFn = typeof setPaneW & { t?: number };
export function setPaneW(w: number, save?: boolean) {
  w = Math.round(Math.max(280, Math.min(w, innerWidth * 0.85)));
  document.documentElement.style.setProperty('--pane-w', w + 'px');
  if (save && S) { S.paneW = w; dirty(); }
  if (VIEW === 'graph') { clearTimeout((setPaneW as PaneWidthFn).t); (setPaneW as PaneWidthFn).t = setTimeout(graphDraw, 60); }
}
function setMeshW(w?: number, save = false): void {
  const box = $('#v-agents')!, width = box.getBoundingClientRect().width; if (width < 700) return;
  const max = Math.max(200, Math.floor(width - 366));
  w = Math.round(clamp(Number.isFinite(w) ? w! : Math.max(260, width * .34), 200, max));
  box.style.setProperty('--mesh-w', w + 'px');
  const grip = $('#mesh-grip')!;
  grip.setAttribute('aria-valuemin', '200'); grip.setAttribute('aria-valuemax', String(max)); grip.setAttribute('aria-valuenow', String(w));
  if (save) { S.meshW = w; dirty(); }
  meshViewer()?.fitNow?.();
}
export function wirePaneGrip() {
  wireGrip($('#side-grip')!, ev => innerWidth - ev.clientX, setPaneW, PANE_W);
  wireGrip($('#tree-grip')!, ev => ev.clientX - $('#tree-pane')!.getBoundingClientRect().left, setTreeW, TREE_W);
  const grip = $('#mesh-grip')!;
  wireGrip(grip, ev => ev.clientX - $('#v-agents')!.getBoundingClientRect().left, setMeshW, NaN);
  grip.addEventListener('keydown', e => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault(); e.stopPropagation();
    setMeshW($('.mesh-side')!.getBoundingClientRect().width + (e.key === 'ArrowLeft' ? -16 : 16), true);
  });
  new ResizeObserver(() => { if (!document.body.classList.contains('pane-drag')) setMeshW(S.meshW); }).observe($('#v-agents')!);
  $('#pick-chip [data-act=compact]')!.onclick = () => compact('selection');
  $('#pick-chip [data-act=clear]')!.onclick = () => pickClear();
  const wu = $('#ws-up'); if (wu) wu.onclick = () => wsLeave();
  $('#pick-chip [data-act=delete]')!.onclick = () => removeSelection();
  $('#pick-chip [data-act=sketch]')!.onclick = () => sketchFromSelection();
  $('#pick-chip [data-act=png]')!.onclick = () => sketchCopy('png');
  $('#pick-chip [data-act=svg]')!.onclick = () => sketchCopy('svg');
}
$('#side-close')!.onclick = () => toggleSide(false);
AGENT_TOOLS.push({
  name: 'read_pdf', description: 'Read the text of a PDF card, with "--- name p. N ---" page markers. from and to are page numbers (from 1; default: the page the reader is on and the nine after it). Scanned pages have no text.',
  inputSchema: { type: 'object', properties: { path: { type: 'string', description: 'the PDF card, as read_node takes it' }, from: { type: 'number' }, to: { type: 'number' } }, required: ['path'] },
  run: async ({ path, from, to }: { path: string; from?: number; to?: number }) => {
    const n = findNode(path); if (!n || n.kind !== 'pdf') throw new Error('no PDF card at ' + path);
    if (!live[n.id]?.pdf) throw new Error(n.name + ' is not open in this tab');
    const a = Number(from) || n.pos?.page || 1; return pdfText(n, a, Number(to) || a + 9);
  },
}, {
  name: 'open_pdf', description: 'Open a PDF file on this host as a PDF card on the canvas (a path; ~ is the home directory). Answers the card\'s path for read_pdf.',
  inputSchema: { type: 'object', properties: { file: { type: 'string' } }, required: ['file'] },
  run: ({ file }: { file: string }) => {
    if (!/\.pdf$/i.test(str(file))) throw new Error('not a .pdf file: ' + file);
    return pathOf(pdfFromPath(str(file)).id);
  },
}, {
  name: 'open_file', description: 'Open a file on this host in an Edwin frame, or focus its existing frame. Use an absolute path or ~/ for the home directory. An optional line moves point to that line (from 1). Answers the file and line.',
  inputSchema: { type: 'object', properties: { file: { type: 'string' }, line: { type: 'integer', minimum: 1 } }, required: ['file'] },
  run: async ({ file, line }: { file: string; line?: number }) => {
    if (typeof file !== 'string' || !/^(\/|~(?:\/|$))/.test(file)) throw new Error('file must be an absolute path or start with ~/');
    if (line !== undefined && (!Number.isInteger(line) || line < 1)) throw new Error('line must be a positive integer');
    const c = viewCenterWorld();
    const n = await frFileOpen(file, freeSpot(c.x - 210, c.y - 150, 420, 300), line, message => { throw new Error(message); });
    if (!n || !(await frWhenWritable(n))) throw new Error(frDown() ? 'edwind is not running' : `Could not open ${file} in Edwin`);
    const doc = pageState(n)!.doc;
    return { file, line: line === undefined ? doc.lineAt(pagePoint(n)).number : Math.min(line, doc.lines) };
  },
});
AGENT_TOOLS.push({
  name: 'open_view', description: 'Switch the main area to a view: canvas, ranger, graph, editor, outline, tasks, review or agents. With editor, page opens that page (created if missing). With canvas, target is anything move_view accepts. With graph, target selects that node.',
  inputSchema: { type: 'object', properties: { view: { type: 'string', enum: VIEWS }, page: { type: 'string' }, target: { type: 'string' } }, required: ['view'] },
  run: ({ view, page, target }: { view: ViewName; page?: string; target?: string }) => {
    if (!VIEWS.includes(view)) throw new Error('unknown view ' + view);
    if (view === 'editor' && (page || target)) {
      const nm = str(page || target), n = findNode(nm) || openPage(nm, null, true);
      if (n.kind !== 'buffer') throw new Error(nm + ' is not a page');
      edOpen(n); return 'editor showing ' + n.name;
    }
    setView(view);
    if (view === 'canvas' && target) { const r = palSearch(str(target))[0]; if (r) r.run(); }
    if (view === 'graph' && target) { const n = findNode(target); if (n && G.N.has(n.id)) { graphSelect(n.id); graphCenter(n.id); } }
    return 'showing ' + view;
  },
});
registerArtifact();

// ------------------------------------------------------------------ flashcards: a review view over cards from notes
// Cards are blocks in notes (card:: basic|reverse|cloze|type|pen; back::; deck::), read through the daemon's index.
// Scheduling is FSRS-6 computed from the append-only review log (.reviews/<host>.jsonl). No scheduling data is written into a note.
/* A flashcard: a block of a note (/api/cards), or one of the sample deck. Cloze cards carry text and cloze, the others front and back. */
interface RvCard { id: string; file: string; line?: number; deck?: string; kind: string; front?: string; back?: string; text?: string; cloze?: number; extra?: string; src: string; status?: string; title?: string; props?: Record<string, string>; body?: string }
/* A line of the review log as the review view writes it: a grade (1-4), an undo (0), a suspend (-1) or a bury (-2). */
type RvLogLine = ReviewLine;
/* A card's FSRS memory state after its reviews. */
interface FsrsState { d: number; s: number; last: number; n: number; lapses: number }
/* How the answer is produced before grading. */
type RvMode = 'basic' | 'type' | 'pen';
interface RvInkPoint { x: number; y: number; p: number }
/* The review view's state. */
interface RvState { cards: RvCard[]; log: RvLogLine[]; mode: RvMode; cur: RvCard | null | undefined; revealed: boolean; ret: number; shownAt: number; undo: string[]; deck: string; done: number; ink: RvInkPoint[][]; drawing: boolean; loaded: boolean; touched: boolean; source: string }
const FSRS_W = [0.212, 1.2931, 2.3065, 8.2956, 6.4133, 0.8334, 3.0194, 0.001, 1.8722, 0.1666, 0.796, 1.4835, 0.0614, 0.2629, 1.6483, 0.6014, 1.8729, 0.5425, 0.0912, 0.0658, 0.1542];
const FSRS = (() => {
  const W = FSRS_W, DECAY = -W[20], FACTOR = Math.pow(0.9, 1 / DECAY) - 1, DAY = 86400000;
  const R = (t: number, s: number): number => (s <= 0 ? 0 : Math.pow(1 + FACTOR * t / s, DECAY));
  const ivl = (s: number, r: number): number => Math.max(1, Math.round(s / FACTOR * (Math.pow(r, 1 / DECAY) - 1)));
  const initS: (g: number) => number = g => W[g - 1], initD: (g: number) => number = g => clamp(W[4] - Math.exp(W[5] * (g - 1)) + 1, 1, 10);
  const nextD = (d: number, g: number): number => clamp(W[7] * initD(4) + (1 - W[7]) * (d + (-W[6] * (g - 3)) * (10 - d) / 9), 1, 10);
  const nextS = (d: number, s: number, r: number, g: number, sameDay: boolean): number => {
    if (sameDay) return s * Math.exp(W[17] * (g - 3 + W[18])) * Math.pow(s, -W[19]);
    if (g === 1) return Math.min(W[11] * Math.pow(d, -W[12]) * (Math.pow(s + 1, W[13]) - 1) * Math.exp(W[14] * (1 - r)), s);
    return s * (Math.exp(W[8]) * (11 - d) * Math.pow(s, -W[9]) * (Math.exp(W[10] * (1 - r)) - 1) * (g === 2 ? W[15] : 1) * (g === 4 ? W[16] : 1) + 1);
  };
  const state: (reviews: RvLogLine[]) => FsrsState | null = reviews => {
    let st: FsrsState | null = null;
    for (const r of reviews) {
      const t = Date.parse(r.t);
      if (!st) { st = { d: initD(r.g), s: initS(r.g), last: t, n: 1, lapses: r.g === 1 ? 1 : 0 }; continue; }
      const el: number = (t - st.last) / DAY, sd: boolean = el < 1, r0: number = sd ? 1 : R(el, st.s);
      st = { d: nextD(st.d, r.g), s: nextS(st.d, st.s, r0, r.g, sd), last: t, n: st.n + 1, lapses: st.lapses + (r.g === 1 ? 1 : 0) };
    }
    return st;
  };
  const preview = (st: FsrsState | null, now: number, ret: number) => { const o: Record<number, number> = {}; for (const g of [1, 2, 3, 4]) { let s: number; if (!st) s = initS(g); else { const el = (now - st.last) / DAY, sd = el < 1; s = nextS(st.d, st.s, sd ? 1 : R(el, st.s), g, sd); } o[g] = s < 1 ? 0 : ivl(s, ret); } return o; };
  return { R, ivl, state, preview, DAY };
})();
const SAMPLE_CARDS: RvCard[] = [
  { id: 'c4f2a#^k3m9x2#fwd', file: 'roam/grc/vocab.md', line: 12, deck: 'grc/vocab', kind: 'basic', front: 'ἀρετή', back: 'excellence, virtue', extra: 'Aristotle, EN 1103a. Pen answer in Greek script is the point of this deck.', src: '## ἀρετή ^k3m9x2\ncard:: reverse\ndeck:: grc/vocab\nback:: excellence, virtue\nAristotle, EN 1103a. See [[Nicomachean Ethics notes#^q81ab]].' },
  { id: 'c4f2a#^k3m9x2#rev', file: 'roam/grc/vocab.md', line: 12, deck: 'grc/vocab', kind: 'reverse', front: 'excellence, virtue', back: 'ἀρετή', extra: 'Reverse card of the same block.', src: '## ἀρετή ^k3m9x2\ncard:: reverse          ; one block, two cards: #fwd and #rev\ndeck:: grc/vocab\nback:: excellence, virtue' },
  { id: 'c4f2a#^p01x7', file: 'roam/grc/vocab.md', line: 20, deck: 'grc/vocab', kind: 'basic', front: 'λόγος', back: 'word, reason, account', extra: '', src: '## λόγος ^p01x7\ncard:: basic\ndeck:: grc/vocab\nback:: word, reason, account' },
  { id: 'c4f2a#^a0r1s', file: 'roam/grc/grammar.md', line: 4, deck: 'grc/grammar', kind: 'type', front: 'aorist of λύω, 1 sg. active indicative', back: 'ἔλυσα', extra: 'Augment ε + stem λυ + σ + α.', src: '- aorist of λύω, 1 sg. active indicative ^a0r1s\n  card:: type\n  deck:: grc/grammar\n  back:: ἔλυσα\n  Augment ε + stem λυ + σ + α.' },
  { id: '7d3e5#^nx0m1#c1', file: 'roam/nixos/modules.md', line: 9, deck: 'nixos', kind: 'cloze', text: 'In a NixOS module, {{c1::mkIf}} guards a config block on a condition, and {{c2::mkEnableOption}} declares a boolean `enable` option.', cloze: 1, extra: 'From the anki-sync-server module notes.', src: '## NixOS module helpers ^nx0m1\ncard:: cloze\ndeck:: nixos\nIn a NixOS module, {{c1::mkIf}} guards a config block on a\ncondition, and {{c2::mkEnableOption}} declares a boolean\n`enable` option. Source: [[anki-sync-server module notes]]' },
  { id: '7d3e5#^nx0m1#c2', file: 'roam/nixos/modules.md', line: 9, deck: 'nixos', kind: 'cloze', text: 'In a NixOS module, {{c1::mkIf}} guards a config block on a condition, and {{c2::mkEnableOption}} declares a boolean `enable` option.', cloze: 2, extra: 'Second cloze of the same block.', src: '## NixOS module helpers ^nx0m1\ncard:: cloze            ; one block, two cards: #c1 and #c2' },
  { id: 'b8a2e#^fsrs1', file: 'roam/fsrs.md', line: 7, deck: 'workbench', kind: 'basic', front: 'FSRS: what does stability S mean?', back: 'The interval (days) at which the probability of recall falls to 90 %.', extra: 'R(t) = (1 + F·t/S)^(−w20)', src: '## FSRS: what does stability S mean? ^fsrs1\ncard:: basic\ndeck:: workbench\nback:: The interval (days) at which the probability of recall falls to 90 %.\nR(t) = (1 + F·t/S)^(−w20)' },
  { id: 'b8a2e#^rvlg0', file: 'roam/fsrs.md', line: 14, deck: 'workbench', kind: 'basic', front: 'Which Anki table holds the review history?', back: 'revlog', extra: 'Columns: id (ms), cid, usn, ease 1–4, ivl, lastIvl, factor, time, type.', src: '## Which Anki table holds the review history? ^rvlg0\ncard:: basic\ndeck:: workbench\nback:: revlog' },
  { id: 'e07f3#^bx9dy', file: 'roam/rust/ownership.md', line: 30, deck: 'rust', kind: 'basic', front: 'Rust: what does `Box<dyn Trait>` give you that `impl Trait` does not?', back: 'Dynamic dispatch and a single concrete type: heterogeneous collections and runtime choice of implementation.', extra: '', src: '## Rust: what does `Box<dyn Trait>` give you that `impl Trait` does not? ^bx9dy\ncard:: basic\ndeck:: rust\nback:: Dynamic dispatch and a single concrete type: heterogeneous collections and runtime choice of implementation.' },
  { id: 'f912a#^csw01', file: 'roam/maths/analysis.md', line: 3, deck: 'maths', kind: 'pen', front: 'State the Cauchy–Schwarz inequality', back: '|⟨u, v⟩| ≤ ‖u‖ · ‖v‖', extra: 'Equality iff u and v are linearly dependent. Write it by hand.', src: '## State the Cauchy–Schwarz inequality ^csw01\ncard:: pen              ; default answer mode for this card\ndeck:: maths\nback:: |⟨u, v⟩| ≤ ‖u‖ · ‖v‖\nEquality iff u and v are linearly dependent.' },
];
export const RV: RvState = { cards: [], log: [], mode: 'basic', cur: null, revealed: false, ret: 0.9, shownAt: 0, undo: [], deck: 'all', done: 0, ink: [], drawing: false, loaded: false, touched: false, source: '' };
const rvAnswer: (c: RvCard) => string = c => (c.kind === 'cloze' ? ([...String(c.text || '').matchAll(/\{\{c(\d+)::(.*?)\}\}/g)].find(m => +m[1] === c.cloze)?.[2] || '') : c.back || '');
const rvFront: (c: RvCard) => string = c => (c.kind === 'cloze' ? c.text! : c.front!);
function rvReviewsFor(id: string): RvLogLine[] { const out: RvLogLine[] = []; for (const r of RV.log) { if (r.card !== id) continue; if (r.g === 0) { out.pop(); continue; } if (r.g < 0) continue; out.push(r); } return out; }
function rvFlags(id: string) { let f: { suspended?: boolean; buried?: string } = {}; for (const r of RV.log) { if (r.card !== id) continue; if (r.g === -1) f.suspended = true; if (r.g === -2) f.buried = r.t; if (r.g === 0) f = {}; } return f; }
async function rvLoad(force?: boolean) {
  if (RV.loaded && !force) return;
  RV.cards = SAMPLE_CARDS; RV.log = [];
  try {
    const [c, r] = await Promise.all([fetch('/api/cards').then(x => x.json()), fetch('/api/reviews').then(x => x.json())]);
    if (c.error) RV.source = `sample deck (${c.error})`;
    else if (c.cards?.length) { RV.cards = c.cards.filter((x: RvCard) => x.status !== 'retired').map((x: RvCard) => ({ ...x, src: x.src || `${x.title}\n${Object.entries(x.props || {}).map(([k, v]) => `${k.toLowerCase()}:: ${v}`).join('\n')}\n${x.body || ''}`.trim() })); RV.source = c.root; }
    else RV.source = `sample deck (no cards under ${c.root}${c.exists ? '' : ', which does not exist'})`;
    RV.log = r.reviews || [];
  } catch { RV.source = 'sample deck (daemon unreachable)'; }
  RV.loaded = true;
  const sel = $('#rv-deck') as HTMLSelectElement; const decks = ['all', ...new Set(RV.cards.map(c => c.deck || 'none'))];
  sel.replaceChildren(...decks.map(d => { const o = el('option') as HTMLOptionElement; o.value = d; o.textContent = d; return o; })); sel.value = decks.includes(RV.deck) ? RV.deck : 'all';
}
export function rvQueue() {
  const now = Date.now();
  const list = RV.cards.filter(c => RV.deck === 'all' || (c.deck || 'none') === RV.deck).map(c => {
    const st = FSRS.state(rvReviewsFor(c.id)), fl = rvFlags(c.id);
    const due = st ? (st.s < 1 ? st.last + 600000 : st.last + FSRS.ivl(st.s, RV.ret) * FSRS.DAY) : 0;
    return { c, st, due, skip: fl.suspended || (fl.buried && now - Date.parse(fl.buried) < FSRS.DAY) };
  });
  return { list, dueNow: list.filter(x => !x.skip && (!x.st || x.due <= now)).sort((a, b) => (a.due || 0) - (b.due || 0)) };
}
const fmtIv: (d: number) => string = d => (d === 0 ? '<10 min' : d < 30 ? d + 'd' : d < 365 ? (d / 30).toFixed(1) + 'mo' : (d / 365).toFixed(1) + 'y');
function rvCloze(c: RvCard, show: boolean): DocumentFragment {
  const frag = document.createDocumentFragment(); const re = /\{\{c(\d+)::(.*?)\}\}/g; let last = 0, m: RegExpExecArray | null;
  while ((m = re.exec(c.text!))) { frag.append(c.text!.slice(last, m.index)); const s = el('span'); if (+m[1] === c.cloze) { s.className = show ? 'cloze' : 'blank'; s.textContent = m[2]; } else s.textContent = m[2]; frag.append(s); last = re.lastIndex; }
  frag.append(c.text!.slice(last)); return frag;
}
async function renderReview() {
  await rvLoad();
  const q = rvQueue();
  $('#rv-due')!.textContent = q.dueNow.length as unknown as string; $('#rv-new')!.textContent = q.list.filter(x => !x.st && !x.skip).length as unknown as string;
  $('#rv-learnt')!.textContent = q.list.filter(x => x.st && x.st.s >= 21).length as unknown as string; $('#rv-done')!.textContent = RV.done as unknown as string;
  $('#rv-source')!.textContent = RV.source;
  if (!RV.cur || !q.dueNow.some(x => x.c.id === RV.cur!.id)) RV.cur = q.dueNow[0]?.c || null;
  RV.revealed = false; RV.shownAt = Date.now();
  ['#rv-answer', '#rv-diff', '#rv-ai', '#rv-done-box', '#rv-typebox', '#rv-inkwrap'].forEach(s => { $(s)!.hidden = true; });
  $('#rv-grades')!.hidden = true; $('#rv-reveal')!.hidden = false;
  const c = RV.cur;
  if (!c) { $('#rv-face')!.textContent = ''; $('#rv-cdeck')!.textContent = RV.deck; $('#rv-ckind')!.textContent = ''; $('#rv-done-box')!.hidden = false; $('#rv-reveal')!.hidden = true; rvSide(null); return; }
  if (!RV.touched && (c.kind === 'type' || c.kind === 'pen')) rvSetMode(c.kind, true);
  $('#rv-cdeck')!.textContent = `${c.file} · ${c.deck || 'no deck'}`; $('#rv-ckind')!.textContent = `${c.kind} · ${c.id}`;
  const face = $('#rv-face')!; face.replaceChildren(c.kind === 'cloze' ? rvCloze(c, false) : el('div', 'q', null));
  if (c.kind !== 'cloze') $('.q', face)!.textContent = c.front!;
  if (RV.mode === 'type') { $('#rv-typebox')!.hidden = false; ($('#rv-typein') as HTMLInputElement).value = ''; setTimeout(() => $('#rv-typein')!.focus(), 0); }
  if (RV.mode === 'pen') { $('#rv-inkwrap')!.hidden = false; $('#rv-ghost')!.hidden = true; rvClearInk(); setTimeout(rvResizeInk, 0); }
  rvSide(c);
}
function rvSide(c: RvCard | null | undefined) {
  $('#rv-src')!.textContent = c ? c.src : ''; $('#rv-srcfile')!.textContent = c ? `${c.file}${c.line ? ':' + c.line : ''}` : '';
  const kv = $('#rv-state')!; kv.replaceChildren();
  if (c) {
    const st = FSRS.state(rvReviewsFor(c.id)); const rows: [string, string][] = [];
    if (!st) rows.push(['state', 'new'], ['reviews', '0']);
    else { const r = FSRS.R((Date.now() - st.last) / FSRS.DAY, st.s); rows.push(['difficulty D', st.d.toFixed(2) + ' / 10'], ['stability S', st.s.toFixed(2) + ' d'], ['retrievability R', (r * 100).toFixed(1) + ' %'], ['interval @' + RV.ret.toFixed(2), fmtIv(FSRS.ivl(st.s, RV.ret))], ['reviews', st.n + (st.lapses ? ` (${st.lapses} lapses)` : '')], ['last', new Date(st.last).toLocaleString()]); }
    for (const [k, v] of rows) { const a = el('span'); a.textContent = k; const b = el('span'); b.textContent = v; kv.append(a, b); }
  }
  const lg = $('#rv-log')!; lg.replaceChildren(...RV.log.slice(-12).reverse().map(l => { const p = el('pre'); p.textContent = JSON.stringify(l); return p; }));
  if (!RV.log.length) lg.innerHTML = '<pre class="muted">(empty: grade a card)</pre>';
  $('#rv-logfile')!.textContent = '.reviews/<host>.jsonl via wb-web';
}
function rvReveal() {
  const c = RV.cur; if (!c || RV.revealed) return; RV.revealed = true;
  if (c.kind === 'cloze') $('#rv-face')!.replaceChildren(rvCloze(c, true));
  const a = $('#rv-answer')!; a.hidden = false; a.replaceChildren(); const b = el('div'); b.textContent = rvAnswer(c); a.append(b);
  if (c.extra) { const e = el('div', 'extra'); e.textContent = c.extra; a.append(e); }
  if (RV.mode === 'type') rvDiff(($('#rv-typein') as HTMLInputElement).value, rvAnswer(c));
  if (RV.mode === 'pen') { $('#rv-ghost')!.hidden = false; $('#rv-ghost')!.textContent = rvAnswer(c); }
  const pv = FSRS.preview(FSRS.state(rvReviewsFor(c.id)), Date.now(), RV.ret);
  for (const g of [1, 2, 3, 4]) $('#rv-iv' + g)!.textContent = fmtIv(pv[g]);
  $('#rv-reveal')!.hidden = true; $('#rv-grades')!.hidden = false;
}
const rvNorm: (s: string) => string = s => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^\p{L}\p{N} ]/gu, '').trim();
function rvDiff(typed: string, truth: string) {
  const d = $('#rv-diff')!; d.hidden = false; d.replaceChildren();
  const a = rvNorm(typed).split(/\s+/).filter(Boolean), b = rvNorm(truth).split(/\s+/).filter(Boolean);
  if (!a.length) { d.textContent = '(no answer given)'; return; }
  const bset = new Set(b), aset = new Set(a);
  for (const w of a) { const s = el('span', bset.has(w) ? 'ok' : 'no'); s.textContent = w + ' '; d.append(s); }
  for (const w of b) if (!aset.has(w)) { const s = el('span', 'miss'); s.textContent = '+' + w + ' '; d.append(s); }
  if (rvNorm(typed) === rvNorm(truth)) { const s = el('span', 'ok'); s.textContent = ' ✓ exact (accents ignored)'; d.append(s); }
}
async function rvAppend(lines: RvLogLine[]) {
  try { await fetch('/api/reviews', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ reviews: lines }) }); } catch { toast('Could not write the review log; the daemon is unreachable.'); }
  RV.log.push(...lines);
}
async function rvGrade(g: number) {
  const c = RV.cur; if (!c || !RV.revealed) return;
  const st = FSRS.state(rvReviewsFor(c.id));
  const line: RvLogLine = { t: new Date().toISOString(), card: c.id, g, ms: Date.now() - RV.shownAt, mode: RV.mode };
  if (st) line.pre = { d: +st.d.toFixed(2), s: +st.s.toFixed(2), r: +FSRS.R((Date.now() - st.last) / FSRS.DAY, st.s).toFixed(3) };
  if (RV.mode === 'pen' && RV.ink.length) line.ink = { strokes: RV.ink.length, points: RV.ink.reduce((n, s) => n + s.length, 0) };
  await rvAppend([line]); RV.done++; RV.undo.push(c.id); RV.cur = null; renderReview();
}
async function rvUndo() { const id = RV.undo.pop(); if (!id) return; await rvAppend([{ t: new Date().toISOString(), card: id, g: 0, note: 'retract previous' }]); RV.done = Math.max(0, RV.done - 1); RV.cur = RV.cards.find(c => c.id === id); renderReview(); }
async function rvFlag(g: number) { if (!RV.cur) return; await rvAppend([{ t: new Date().toISOString(), card: RV.cur.id, g, note: g === -1 ? 'suspend' : 'bury' }]); RV.cur = null; renderReview(); }
function rvSetMode(m: RvMode, auto?: boolean) {
  RV.mode = m; if (!auto) RV.touched = true;
  ($$('#rv-modes button') as HTMLButtonElement[]).forEach(b => b.setAttribute('aria-pressed', String(b.dataset.mode === m)));
  $('#rv-modenote')!.textContent = { basic: 'Grade from memory.', type: 'Diff ignores accents and case.', pen: 'Write the answer, then reveal the back to compare.' }[m];
}
function rvResizeInk() { const cv = $('#rv-ink') as HTMLCanvasElement; const r = cv.getBoundingClientRect(); if (!r.width) return; const dpr = devicePixelRatio || 1; cv.width = r.width * dpr; cv.height = r.height * dpr; cv.getContext('2d')!.setTransform(dpr, 0, 0, dpr, 0, 0); rvRedraw(); }
function rvRedraw() { const cv = $('#rv-ink') as HTMLCanvasElement, g = cv.getContext('2d')!; g.clearRect(0, 0, cv.width, cv.height); g.lineCap = g.lineJoin = 'round'; g.strokeStyle = cssVar('--accent') || '#0031a9'; for (const s of RV.ink) { g.beginPath(); s.forEach((p, i) => { g.lineWidth = 2 + p.p * 3; i ? g.lineTo(p.x, p.y) : g.moveTo(p.x, p.y); }); g.stroke(); } }
function rvClearInk() { RV.ink = []; rvRedraw(); }
export function wireReview() {
  const cv = $('#rv-ink') as HTMLCanvasElement;
  const pt: (e: PointerEvent) => RvInkPoint = e => { const r = cv.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top, p: e.pressure || 0.5 }; };
  cv.addEventListener('pointerdown', e => { RV.drawing = true; cv.setPointerCapture(e.pointerId); RV.ink.push([pt(e)]); });
  cv.addEventListener('pointermove', e => { if (!RV.drawing) return; RV.ink[RV.ink.length - 1].push(pt(e)); rvRedraw(); });
  ['pointerup', 'pointercancel'].forEach(t => cv.addEventListener(t, () => { RV.drawing = false; }));
  $('#rv-clearink')!.onclick = rvClearInk;
  window.addEventListener('resize', () => { if (VIEW === 'review') rvResizeInk(); });
  $('#rv-reveal')!.onclick = rvReveal;
  ($$('#rv-grades button') as HTMLButtonElement[]).forEach(b => b.onclick = () => rvGrade(+b.dataset.g!));
  ($$('#rv-modes button') as HTMLButtonElement[]).forEach(b => b.onclick = () => { rvSetMode(b.dataset.mode as RvMode); renderReview(); });
  $('#rv-undo')!.onclick = rvUndo; $('#rv-suspend')!.onclick = () => rvFlag(-1); $('#rv-bury')!.onclick = () => rvFlag(-2);
  $('#rv-ask')!.onclick = rvAsk;
  $('#rv-reload')!.onclick = () => { RV.cur = null; rvLoad(true).then(renderReview); };
  $('#rv-typein')!.addEventListener('keydown', (e: KeyboardEvent) => { if (e.key === 'Enter') { e.preventDefault(); rvReveal(); (e.target as HTMLElement).blur(); } });
  $('#rv-deck')!.onchange = (e: Event) => { RV.deck = (e.target as HTMLSelectElement).value; RV.cur = null; renderReview(); };
  $('#rv-ret')!.oninput = (e: Event) => { RV.ret = +(e.target as HTMLInputElement).value; $('#rv-retv')!.textContent = RV.ret.toFixed(2); if (RV.revealed) { const pv = FSRS.preview(FSRS.state(rvReviewsFor(RV.cur!.id)), Date.now(), RV.ret); for (const g of [1, 2, 3, 4]) $('#rv-iv' + g)!.textContent = fmtIv(pv[g]); } rvSide(RV.cur); };
  $('#rv-open')!.onclick = () => rvOpenSource();
}
async function rvOpenSource() {
  const c = RV.cur; if (!c) return;
  if (!String(c.file).startsWith('roam/')) { const p = `${INFO!.notes}/${c.file}`; RG.home = INFO!.notes; setView('ranger'); rgGo(FS_PREFIX + p.replace(/\/[^/]*$/, ''), FS_PREFIX + p); return; }
  const name = (c.file || 'card').replace(/^roam\//, '').replace(/\.md$/, ''); const p = (findPage(name) || openPage(name, null, true)) as PageNode;
  let t: string; try { t = await pageTextFull(p); } catch (e) { t = '-'; toast(`${p.name}: ${(e as Error).message}`); }   // a closed replica's snapshot is not the page
  if (t === '' && !(await pageSetText(p, `# ${name}\n\n${c.src}\n`))) toast(`${p.name} takes no edit now, so the card's source was not written into it`);
  jumpNode(p);
}
async function rvAsk() {
  const c = RV.cur; if (!c) return; const box = $('#rv-ai')!; box.hidden = false;
  const sample = await getSample(); if (!sample) { box.textContent = SAMPLE_OFF; return; }
  box.textContent = 'Thinking…';
  try { await sample(`You are helping someone review a flashcard. Give context, one example and, if useful, a mnemonic, in at most 80 words. Plain text.\nFront: ${rvFront(c)}\nBack: ${rvAnswer(c)}\nExtra: ${c.extra || ''}\nSource: ${c.file}`, { modelTier: 'quick', onText: ({ text }: { text: string }) => { box.textContent = text; } }); }
  catch (e) { box.textContent = `Assistant unavailable (${e?.code || 'error'}).`; }
}
function reviewKey(e: KeyboardEvent): boolean {
  if (e.altKey || e.ctrlKey || e.metaKey) return false;
  if (e.key === ' ' || e.key === 'Enter') { rvReveal(); return true; }
  if (['1', '2', '3', '4'].includes(e.key) && RV.revealed) { rvGrade(+e.key); return true; }
  const map: Record<string, () => unknown> = { u: rvUndo, s: () => rvFlag(-1), b: () => rvFlag(-2), '?': rvAsk, o: rvOpenSource, r: () => $('#rv-reload')!.click() };
  if (map[e.key]) { map[e.key](); return true; }
  return false;
}
AGENT_TOOLS.push(
  { name: 'list_due', description: 'Flashcards due now (FSRS-6 over the review log), with their state. deck filters; limit defaults to 20.',
    inputSchema: { type: 'object', properties: { deck: { type: 'string' }, limit: { type: 'number' } } },
    run: async ({ deck, limit }: { deck?: string; limit?: number }) => { await rvLoad(); const q = rvQueue().dueNow.filter(x => !deck || x.c.deck === deck).slice(0, +limit! || 20); return q.map(x => `${x.c.id} [${x.c.deck}] ${rvFront(x.c).slice(0, 80)} → ${rvAnswer(x.c).slice(0, 60)}${x.st ? ` (D ${x.st.d.toFixed(1)}, S ${x.st.s.toFixed(1)}d)` : ' (new)'}`).join('\n') || 'nothing due'; } },
  { name: 'create_flashcard', description: 'Write a flashcard as a block in a note: "## front ^anchor" with card::, deck::, back:: fields and the extra as body. It is appended to roam/inbox/cards.md (or path) and indexed. Use it after suggesting cards and getting agreement.',
    inputSchema: { type: 'object', properties: { front: { type: 'string' }, back: { type: 'string' }, deck: { type: 'string' }, kind: { type: 'string', enum: ['basic', 'reverse', 'cloze', 'type', 'pen'] }, extra: { type: 'string' }, source: { type: 'string', description: 'a [[link]] to the note it came from' }, path: { type: 'string' } }, required: ['front'] },
    run: async ({ front, back, deck, kind, extra, source, path }: { front: string; back?: string; deck?: string; kind?: string; extra?: string; source?: string; path?: string }) => {
      const anchor = Math.random().toString(36).slice(2, 8);
      const block = `## ${str(front)} ^${anchor}\ncard:: ${kind || 'basic'}${deck ? `\ndeck:: ${deck}` : ''}${back ? `\nback:: ${str(back)}` : ''}${extra ? `\n${str(extra)}` : ''}${source ? `\nSource: ${source}` : ''}\n`;
      const r = await fetch('/api/notes/append', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: path || 'roam/inbox/cards.md', text: block, by: 'assistant' }) }); const j = await r.json(); RV.loaded = false; return `written to ${j.path} as ^${anchor}`;
    } },
);
cmd('View: Review (flashcards)', () => setView('review'), '@view.review');
cmd('Review: reload cards from notes', () => { RV.cur = null; rvLoad(true).then(renderReview); }, '', () => VIEW === 'review');

// ------------------------------------------------------------------ device mode: desktop | phone | tablet
// One breakpoint; a pen promotes the session to tablet whatever the width. Views read document.body.dataset.mode.
/* The device mode Workbench lays itself out for. */
type DeviceMode = 'desktop' | 'phone' | 'tablet';
export const MODE: { v: DeviceMode } = { v: 'desktop' };
function setDeviceMode(v: DeviceMode) { if (MODE.v === v) return; MODE.v = v; document.body.dataset.mode = v; if (v !== 'desktop' && VIEW === 'canvas' && !S?.modeToastShown) { toast(v === 'phone' ? 'Phone mode: navigator, pages, review and the assistant. The canvas is a viewer here.' : 'Tablet mode: a pen draws anywhere.', 5000); if (S) S.modeToastShown = true; } }
export function detectMode() { setDeviceMode(penSeen ? 'tablet' : (innerWidth < 700 ? 'phone' : 'desktop')); }
window.addEventListener('resize', detectMode);
window.addEventListener('pointerdown', e => { if (e.pointerType === 'pen' && MODE.v !== 'tablet') { setPenSeen(true); setDeviceMode('tablet'); } }, true);
registerReadonly();
registerImages();
registerPdf();
// ------------------------------------------------------------------ tags on nodes; agents are terminals; no assistant pane
// A node carries tags. Some are read off the node itself (auto), the rest are the user's. #agent: a terminal whose foreground
// process is an agent CLI. #aggregator: the node is a container (folders always are; a tagged terminal gets a folder of its own).
const AGENT_RE = /^(claude|claude-code|oh-my-pi|omp|aider|codex|gemini|goose|opencode|copilot|cursor-agent|amp|crush|pi)$/i;
let TAG_FILTER = '';
function autoTags(n: BoardNode): string[] {
  const t: string[] = [];
  if (n.kind === 'frame') { t.push('aggregator'); if (n.host) t.push('host'); }
  if (n.kind === 'term') { const first = (n.cmd || '').trim().split(/\s+/)[0]?.split('/').pop() || ''; if ((n.fg && AGENT_RE.test(n.fg)) || AGENT_RE.test(first)) t.push('agent'); }
  if (n.kind === 'acp') t.push('agent');   // the state is never a tag: tags write the board
  return t;
}
export function tagsOf(n: BoardNode | null | undefined): string[] { return n ? [...new Set([...autoTags(n), ...(n.tags || [])])] : []; }
function cleanTags(v: unknown): string[] { return [...new Set(String(Array.isArray(v) ? v.join(' ') : v || '').toLowerCase().split(/[\s,#]+/).map(x => x.replace(/[^a-z0-9_\-:.\/]/g, '')).filter(Boolean))]; }
function renderTags(n: BoardNode, L: LiveEntry) {
  const box = L?.hdr && $('.tags', L.hdr); if (!box) return;
  const auto = new Set(autoTags(n)); box.replaceChildren();
  for (const t of tagsOf(n)) { if (n.kind === 'frame' && t === 'aggregator') continue; const sp = el('span', auto.has(t) ? 'auto' : ''); sp.textContent = '#' + t; sp.title = (auto.has(t) ? 'from the node itself · ' : '') + 'click to filter by #' + t; sp.onclick = ev => { ev.stopPropagation(); tagFilter(TAG_FILTER === t ? '' : t); }; box.append(sp); }
  if (L.el) L.el.classList.toggle('dim', !!TAG_FILTER && !tagsOf(n).includes(TAG_FILTER));
}
export function retag(n: BoardNode) { const L = live[n.id]; if (L) renderTags(n, L); if (tagsOf(n).includes('aggregator') && n.kind !== 'frame' && !n.agg) aggWrap(n); renderTree(); dirty(); }
function setTags(n: BoardNode | null | undefined, tags: unknown, { remove }: { remove?: boolean } = {}): string[] {
  if (!n) return [];
  const t = cleanTags(tags);
  n.tags = remove ? (n.tags || []).filter(x => !t.includes(x)) : [...new Set([...(n.tags || []), ...t])];
  if (!n.tags.length) delete n.tags;
  if (n.kind !== 'frame') {
    if (tagsOf(n).includes('aggregator') && !n.agg) aggWrap(n);
    else if (!tagsOf(n).includes('aggregator') && n.agg) { const f = S.nodes[n.agg] as FrameNode | undefined; if (f) delete f.owner; delete n.agg; if (f) updateTitle(f); }
  }
  updateTitle(n); renderTree(); if (VIEW === 'ranger') renderRanger(); dirty();
  return tagsOf(n);
}
// An aggregator that is not a folder gets one: the node moves inside it, and its spawned children land there too.
function aggWrap(n: BoardNode) {
  if (n.kind === 'frame' || (n.agg && S.nodes[n.agg])) return S.nodes[n.agg!];
  const f = addNode({ kind: 'frame', name: n.name, mode: 'free', shape: 'folder', x: n.x - 24, y: n.y - 56, w: Math.max(n.w + 48, 520), h: Math.max(n.h + 96, 420), in: n.in, owner: n.id }) as FrameNode;
  n.agg = f.id; adopt(n, f, null); n.x = f.x + 16; n.y = f.y + 44; place(n); updateTitle(f); updateTitle(n);
  for (const k of childrenOf(n.id, 'spawn')) if (S.nodes[k.id] && (k.in || null) === (f.in || null)) adopt(k, f, null);
  return f;
}
function tagPrompt(n: BoardNode | null | '') {
  if (!n) { toast('Click a node first, then press # to tag it.'); return; }
  const known = [...new Set(nodeList().flatMap(tagsOf))].filter(t => t !== 'aggregator').slice(0, 12);
  askName(`Tags for ${n.name}${known.length ? ' (known: ' + known.map(t => '#' + t).join(' ') + ')' : ''}. Prefix - to remove.`, (n.tags || []).map(t => '#' + t).join(' '), v => {
    const parts = String(v).split(/\s+/), rm = parts.filter(p => p.startsWith('-')).map(p => p.slice(1)), add = parts.filter(p => !p.startsWith('-'));
    if (rm.length) setTags(n, rm, { remove: true });
    n.tags = []; setTags(n, add);
    toast(tagsOf(n).length ? n.name + ': ' + tagsOf(n).map(t => '#' + t).join(' ') : n.name + ': no tags');
  });
}
export function tagFilter(tag: string) {
  TAG_FILTER = cleanTags(tag)[0] || '';
  for (const n of nodeList()) { const L = live[n.id]; if (L?.el) L.el.classList.toggle('dim', !!TAG_FILTER && !tagsOf(n).includes(TAG_FILTER)); }
  let chip = $('#tag-chip');
  if (!TAG_FILTER) { chip?.remove(); renderTree(); return; }
  if (!chip) { chip = el('div'); chip.id = 'tag-chip'; document.body.append(chip); }
  const n = nodeList().filter(x => tagsOf(x).includes(TAG_FILTER)).length;
  chip.innerHTML = ''; chip.append(`#${TAG_FILTER} · ${n} node${n === 1 ? '' : 's'}`); const x = el('button', 'mini', '✕'); x.title = 'Clear the filter (Esc)'; x.onclick = () => tagFilter(''); chip.append(x);
  renderTree();
}
cmd('Tag the active node… (#)', () => tagPrompt(activeId && S.nodes[activeId]), '#');
cmd('Filter nodes by tag…', () => askName('Tag to show (empty clears)', TAG_FILTER ? '#' + TAG_FILTER : '#', v => tagFilter(v)));
cmd('Clear the tag filter', () => tagFilter(''), '', () => !!TAG_FILTER);
cmd('Tags: make the active node an aggregator (a folder of its own)', () => { const n = activeId && S.nodes[activeId]; if (n) setTags(n, ['aggregator']); }, '', () => !!activeId);
AGENT_TOOLS.push(
  { name: 'tag_node', description: 'Add tags to a node (or remove them with remove: true). Tags: agent, aggregator (makes the node a container with its own folder), or any word.', inputSchema: { type: 'object', properties: { path: { type: 'string' }, tags: { type: 'string', description: 'space-separated' }, remove: { type: 'boolean' } }, required: ['path', 'tags'] },
    run: ({ path, tags, remove }: { path: string; tags: string; remove?: boolean }) => { const n = findNode(path); if (!n) throw new Error('no node at ' + path); return pathOf(n.id) + ': ' + (setTags(n, tags, { remove: !!remove }).map(t => '#' + t).join(' ') || 'no tags'); } },
  { name: 'list_nodes', description: 'List nodes on the board: path, kind and tags. tag filters.', inputSchema: { type: 'object', properties: { tag: { type: 'string' } } },
    run: ({ tag }: { tag?: string } = {}) => nodeList().filter(n => !tag || tagsOf(n).includes(cleanTags(tag)[0])).map((n: BoardNode & { fg?: string }) => `${pathOf(n.id)} · ${n.kind === 'frame' ? 'folder' : n.kind}${n.fg ? ' (' + n.fg + ')' : ''}${tagsOf(n).map(t => ' #' + t).join('')}`).join('\n') || '(no nodes)' },
  { name: 'list_tools', description: 'List the board tools and their input fields.', inputSchema: { type: 'object', properties: {} },
    run: () => AGENT_TOOLS.map(t => `${t.name}(${Object.keys(t.inputSchema?.properties || {}).join(', ')}): ${t.description}`).join('\n') },
);
// ------------------------------------------------------------------ workspaces, focus tabs, leader key, optimiser
// ---- workspaces: an entered aggregator is the desktop; everything outside dims; Esc steps up a level
/* Ids are typed string & {} so that `cur && S.nodes[cur]` is a node or null, never ''. */
export const WS: { cur: (string & {}) | null; last: (string & {}) | null } = { cur: null, last: null };
function wsTop() { return frameList().filter(f => !f.in || !S.nodes[f.in]).sort((a, b) => a.y - b.y || a.x - b.x); }
export function wsApply(animateCam = true): void {
  const f = WS.cur && S.nodes[WS.cur];
  if (WS.cur && !f) WS.cur = null;
  const inside = f ? new Set([f.id, ...descendants(f.id).map(d => d.id)]) : null;
  for (const n of Object.values(S.nodes)) live[n.id]?.el!.classList.toggle('outside', !!inside && !inside.has(n.id));
  document.body.classList.toggle('in-ws', !!f);
  const h = f && hostOf(f), label = f ? '⌂ ' + pathOf(f.id) + (h ? ' @' + h.name : '') : '';
  const st = $('#st-ws'); if (st) st.textContent = label;
  const bar = $('#ws-bar') as HTMLElement | null; if (bar) { bar.hidden = !f; if (f) $('#ws-name', bar)!.textContent = label; }   // the way out stays on screen (user, 18:15)
  for (const n of Object.values(S.nodes)) if (n.kind === 'frame') live[n.id]?.el!.classList.toggle('ws-cur', !!f && n.id === f.id);
  S.ws = f ? f.id : null; viewSave();
}
function wsEnter(f: BoardNode | null | undefined, quiet?: boolean) {
  if (!f || f.kind !== 'frame') return;
  if (VIEW !== 'canvas') setView('canvas');
  deskReveal(f);
  if (FOCUS.cur) focusHide();
  if (WS.cur !== f.id) WS.last = WS.cur;
  WS.cur = f.id; reveal(f); pushHistory(); activate(f.id);
  wsFill(f);
  { const h = hostOf(f); if (h && HOSTCONN[h.url]?.down) hostRetry(h.url); }
  animateTo(camTarget(f.x, f.y - LABEL_H, f.w, f.h + LABEL_H, 1));
  wsApply(); dirty();
  if (!quiet) toast(`Workspace ${pathOf(f.id)}: the other folders are dimmed. ⇱ Leave at the top, Esc, or a click on a dimmed folder steps out.`);
}
// a tiled folder in the screen's ratio is a desktop: entering it as a workspace grows it to the screen's size (at zoom 1)
// when it is smaller, so its panes take the whole view. It keeps that size afterwards; ⊞ or a drag changes it again.
function wsFill(f: FrameNode) {
  if (f.mode !== 'tile' || f.aspect !== 'screen') return;
  const p = f.in && S.nodes[f.in] as FrameNode | undefined; if (p && p.mode === 'tile') return;
  const a = camArea(), W = Math.round(a.vw * 0.88), H = Math.round(a.vh * 0.86) - LABEL_H;
  if (f.w >= W - 1 && f.h >= H - 1) return;
  settle(); f.w = Math.max(f.w, W); f.h = Math.max(f.h, H); tileFolder(f); placeFrame(f);
  SEP.keep = f; if (p) relayout(p); else separate(null, f); SEP.keep = null; restack(); renderLinks(); dirty();
}
function wsLeave() {
  const f = WS.cur && S.nodes[WS.cur]; const p = f?.in && S.nodes[f.in];
  WS.last = WS.cur; WS.cur = p ? p.id : null;
  if (p) { activate(p.id); pushHistory(); animateTo(camTarget(p.x, p.y - LABEL_H, p.w, p.h + LABEL_H, 1)); } else fitAll();
  wsApply(); dirty();
}
function wsGo(i: number) { const list = wsTop(); const f = list[i - 1]; if (f) wsEnter(f); else toast(`No workspace ${i}: there are ${list.length} top-level folders.`); }
function wsToggleLast() { const f = WS.last && S.nodes[WS.last]; if (f) wsEnter(f); else if (WS.cur) wsLeave(); }
export function wsRestore() { if (S?.ws && S.nodes[S.ws] && !deskOff(S.nodes[S.ws])) { WS.cur = S.ws; wsApply(false); } }

// ---- focus tabs: a node fills the main area at 100 %; the canvas is untouched underneath; tabs persist
/* The focus tabs: their ids, the one shown, the camera it left and the card's own rectangle. */
interface FocusTabsState { tabs: string[]; cur: (string & {}) | null; saved: Cam | null; rect: (BoardPoint & BoardSize) | null }
export const FOCUS: FocusTabsState = { tabs: [], cur: null, saved: null, rect: null };
const FT_TOP = 56, FT_H = 34, FT_BOTTOM = 34;
function focusStrip() {
  const strip = $('#focus-tabs') as HTMLElement | null; if (!strip) return;
  FOCUS.tabs = FOCUS.tabs.filter(id => S.nodes[id]);
  strip.hidden = !FOCUS.tabs.length; strip.replaceChildren();
  S.focusTabs = [...FOCUS.tabs]; viewSave();
  if (!FOCUS.tabs.length) return;
  const home = el('button', 'ft' + (FOCUS.cur ? '' : ' on')); home.innerHTML = '<span class="g">◻</span>canvas'; home.onclick = () => focusHide(); strip.append(home);
  for (const id of FOCUS.tabs) {
    const n = S.nodes[id], b = el('button', 'ft' + (FOCUS.cur === id ? ' on' : '')); b.setAttribute('role', 'tab');
    const g = el('span', 'g'); g.textContent = KIND_GLYPH[n.kind] || '·'; const nm = document.createTextNode(n.name); const x = el('span', 'x', '✕'); x.title = 'Close this tab (back to the canvas)';
    b.append(g, nm, x); b.onclick = ev => { if (ev.target === x) { ev.stopPropagation(); focusClose(id); } else focusShow(id); };
    strip.append(b);
  }
}
export function focusRememberRect({ x, y, w, h }: BoardNode) { FOCUS.rect = { x, y, w, h }; }
export function focusGeometry(n: BoardNode) {
  const w = Math.max(200, VW() - 2), h = Math.max(120, VH() - FT_TOP - FT_H - FT_BOTTOM - 2);
  n.w = w; n.h = h; placeAny(n);
  Object.assign(cam(), { z: 1, x: n.x - 1, y: n.y - FT_TOP - FT_H - 1 }); applyCam();
  live[n.id]?.fitNow?.();
  // The resumed quote jump can find cached text before the resize observer runs.
  if (n.kind === 'pdf' && pdfLayout(n)) pdfSoon(0);
}
function focusShow(id: string) {
  const n = S.nodes[id]; if (!n || n.kind === 'frame') return;
  if (VIEW !== 'canvas') setView('canvas');
  deskReveal(n);
  const flight = camStop(false, id);
  if (!FOCUS.cur) FOCUS.saved = { ...(flight?.target ?? cam()) };
  else if (FOCUS.cur !== id) focusRestoreNode();
  if (FOCUS.cur !== id) { reveal(n); focusRememberRect(n); }
  FOCUS.cur = id; activate(id);
  live[id]?.el!.classList.add('focused'); document.body.classList.add('focus');
  focusGeometry(n); focusStrip(); ringNote();
  if (flight?.card === id) flight.done?.();   // the card is at reading size; finish its quote jump, cursor placement, etc.
}
function focusRestoreNode() {
  const n = FOCUS.cur && S.nodes[FOCUS.cur]; const L = n && live[n.id];
  if (n && FOCUS.rect) { Object.assign(n, FOCUS.rect); placeAny(n); if (n.in && S.nodes[n.in]) relayout(S.nodes[n.in]); L?.fitNow?.(); }
  L?.el!.classList.remove('focused'); document.body.classList.remove('focus');
  FOCUS.cur = null; FOCUS.rect = null;
}
export function focusOpen(n: BoardNode | null | undefined) { if (!n || n.kind === 'frame') return wsEnter(n); if (!FOCUS.tabs.includes(n.id)) FOCUS.tabs.push(n.id); focusShow(n.id); }
// Enter on the active card puts the keyboard in it where it stands: a shell's cursor, an agent's composer, a page's
// text, a web card's address. A card that is off screen, in a closed deck or drawn as a far-zoom snapshot is brought
// into view at reading size first. A card with no text input opens as a focus tab, as Shift-Enter does for any card.
function cardInput(n: BoardNode): { focus(): void } | null { const L = live[n.id]; return L && (L.term || L.ta || (FR.on && n.kind === 'buffer' && L.host && { focus: () => frFocus(n) }) || (n.kind === 'web' && $('.web-bar input', L.body) as HTMLInputElement | null)) || null; }
function typeInto(n: BoardNode) {
  const t = cardInput(n); if (!t) return focusOpen(n);
  const go = () => { activate(n.id); t.focus(); };
  if (FOCUS.cur === n.id) return go();
  const a = w2s(n.x, n.y), b = w2s(n.x + n.w, n.y + n.h);
  if (lastLod || stashed(n) || a.x < 0 || a.y < 0 || b.x > VW() || b.y > VH()) jumpNode(n, 1, go); else go();
}
function focusHide() {
  if (!FOCUS.cur) { focusStrip(); return; }
  focusRestoreNode();
  if (FOCUS.saved) { Object.assign(cam(), FOCUS.saved); applyCam(); FOCUS.saved = null; }
  focusStrip(); renderLinks(); dirty(); ringNote();
}
export function focusClose(id: string | null) {
  if (!id || (FOCUS.cur !== id && !FOCUS.tabs.includes(id))) return;
  const wasCur = FOCUS.cur === id;
  FOCUS.tabs = FOCUS.tabs.filter(x => x !== id);
  if (wasCur) focusHide(); else focusStrip();
  dirty();
}
function focusCycle(d: number) { if (!FOCUS.tabs.length) return; const i = FOCUS.tabs.indexOf(FOCUS.cur!); focusShow(FOCUS.tabs[(i + d + FOCUS.tabs.length) % FOCUS.tabs.length]); }
export function focusRestoreTabs() { FOCUS.tabs = (S?.focusTabs || []).filter(id => S.nodes[id]); focusStrip(); }
window.addEventListener('resize', () => { if (FOCUS.cur && S?.nodes[FOCUS.cur]) focusGeometry(S.nodes[FOCUS.cur]); });

// ---- desks (DESIGN §10.8, D1): named arrangements of some cards, switched as i3 switches workspaces. Desk 0 is the Board,
// the only geometry in the board's nodes. On another desk its members stand at the desk's own rectangles (a folder brings
// what it holds) and every other item is hidden as a deck's cards are. The Board's geometry waits in DESK.snap, so a save
// writes the Board whichever desk is shown, and leaving the desk puts it back. Pinned desks are records in the board
// (S.desks); scratch desks are this device's until pinned, and go when they are left empty.
const DESK_MAX = 8;
export function deskList(): Desk[] { return [...(S.desks || []), ...DESK.scratch].sort((a, b) => a.slot - b.slot); }
export function deskAt(slot: number): Desk | null { return slot === 9 ? DESK.smart : slot ? (S.desks || []).find(d => d.slot === slot) || DESK.scratch.find(d => d.slot === slot) || null : null; }
export const deskPinned = (d: Desk | null | undefined): boolean => !!d && (S.desks || []).includes(d);
const deskName = (d: Desk | null | undefined): string => d ? d.slot + (d.name && d.name !== String(d.slot) ? ' ' + d.name : '') : '0 Board';
// The place the canvas shows: a desk's slot, or a perspective (D3: a perspective is a place of its own beside the Board,
// 'persp:NAME', which the previous-desk key, the ring and the pager go back to; the Board itself is always manual).
const deskPlace = (): number | string => DESK.cur || (perspCur() !== 'manual' ? 'persp:' + perspCur() : 0);
function deskBack() {
  const p = DESK.prev;
  if (typeof p === 'string' && p.startsWith('persp:')) return perspCur() === p.slice(6) ? deskGo(0) : perspSet(p.slice(6) as PerspName);
  deskGo(p === deskPlace() ? 0 : p);
}
// A sticky card is on every desk at its Board place (D2); the scratch overlay's cards are on none until it is shown.
const isSticky = (n: BoardNode): boolean => !!S.sticky?.includes(n.id);
const ovlHas = (n: { id: string }): boolean => OVL.ids.includes(n.id), ovlOff = (n: BoardNode): boolean => !OVL.on && ovlHas(n);
function deskShown(n: BoardNode): boolean { const on = (m: BoardNode) => DESK.mem.has(m.id) || isSticky(m); return on(n) || (OVL.on && ovlHas(n)) || ancestors(n).some(on); }
function deskOff(n: BoardNode): boolean { return !!DESK.cur && !deskShown(n); }
function deskFree(): number { for (let s = 1; s <= DESK_MAX; s++) if (!deskAt(s)) return s; return 0; }
// A pinned desk from another device wins its slot; a scratch desk there moves to a free one.
export function deskSlotsFix() {
  const taken = new Set((S.desks || []).map(d => d.slot));
  for (const d of [...DESK.scratch]) if (taken.has(d.slot)) { const s = deskFree(); if (s) d.slot = s; else DESK.scratch = DESK.scratch.filter(x => x !== d); }
}
// the shown desk's rectangles, from the page (a card in a focus tab keeps its rectangle on the desk)
export function deskRecord() {
  const d = deskAt(DESK.cur); if (!d) return;
  for (const id of [...DESK.mem]) { const n = S.nodes[id]; if (!n) { DESK.mem.delete(id); delete d.members[id]; continue; } const r = FOCUS.cur === id && FOCUS.rect ? FOCUS.rect : OVL.on && OVL.saved[id] || n; d.members[id] = [r.x, r.y, r.w, r.h]; }
}
// The Board as it stands under the shown desk, built without touching the page. An item made on the desk goes to the Board
// with the nearest item that has a place there: its folder, the card it was spawned from, or the closest member.
function deskBoardOf(nodes: Record<string, BoardNode>): Record<string, BoardNode> {
  const snap = DESK.snap!, out: Record<string, BoardNode> = {}, delta: Record<string, [number, number]> = {};
  for (const n of Object.values(nodes)) { const p = snap.pos[n.id]; if (p) delta[n.id] = [p[0] - n.x, p[1] - n.y]; }
  const near = (n: BoardNode): [number, number] => {
    for (let c = n.in && nodes[n.in], g = 0; c && g++ < 32; c = c.in && nodes[c.in]) if (delta[c.id]) return delta[c.id];
    if (n.spawnFrom && delta[n.spawnFrom]) return delta[n.spawnFrom];
    let best: [number, number] = [0, 0], bd = Infinity;
    for (const id of DESK.mem) { const m = nodes[id]; if (!m || !delta[id]) continue; const d = Math.hypot(m.x + m.w / 2 - n.x - n.w / 2, m.y + m.h / 2 - n.y - n.h / 2); if (d < bd) { bd = d; best = delta[id]; } }
    return best;
  };
  for (const n of Object.values(nodes)) {
    const c = { ...n }, p = snap.pos[n.id];
    if (p && isSticky(n) && !DESK.mem.has(n.id) && !ancestorsIn(n, nodes).some(a => DESK.mem.has(a.id))) {   // a sticky card's move on a desk is its move on the Board
      const f = snap.in[n.id]; if (f && nodes[f]) c.in = f; else delete c.in; if (n.id in snap.order) c.order = snap.order[n.id];
    } else if (p) { const f = snap.in[n.id]; if (f && nodes[f]) c.in = f; else delete c.in; [c.x, c.y, c.w, c.h] = p; if (n.id in snap.order) c.order = snap.order[n.id]; else delete c.order; }
    else { const [dx, dy] = near(n); c.x += dx; c.y += dy; }
    out[n.id] = c;
  }
  return out;
}
function ancestorsIn(n: BoardNode, nodes: Record<string, BoardNode>): BoardNode[] { const out: BoardNode[] = []; for (let c = n.in && nodes[n.in], g = 0; c && g++ < 32; c = c.in && nodes[c.in]) out.push(c); return out; }
// The folder a shape goes with on a desk: its deck (in), else the member folder it lay in on the Board when the desk was
// entered (a shape belongs to an open folder by where it lies, as a folder drag finds it), else, for a shape drawn on the
// desk, the deepest shown folder it lies in now. It goes back to the Board by that folder's offset.
const shapeInside = (sh: Shape, f: BoardNode): boolean => sh.x! >= f.x && sh.y! >= f.y - LABEL_H && sh.x! + sh.w! <= f.x + f.w && sh.y! + sh.h! <= f.y + f.h;
function deskShapeFrame(sh: Shape): BoardNode | null {
  if (sh.type === 'arrow') return null;
  if (sh.in) return S.nodes[sh.in] || null;
  if (DESK.shapeOld.has(sh.id)) return S.nodes[DESK.shapeIn.get(sh.id)!] || null;
  let best: BoardNode | null = null, bd = -1;
  for (const f of frameList()) if (!stashed(f) && shapeInside(sh, f)) { const d = depthOf(f); if (d > bd) { bd = d; best = f; } }
  return best;
}
export function deskShapeDelta(sh: Shape): [number, number] | null { const f = DESK.snap && deskShapeFrame(sh), p = f && DESK.snap!.pos[f.id]; return p && (p[0] !== f!.x || p[1] !== f!.y) ? [p[0] - f!.x, p[1] - f!.y] : null; }
export function deskApply(d: Desk) {
  const snap: PerspSnapshot = { in: {}, pos: {}, order: {} };
  for (const n of Object.values(S.nodes)) { snap.in[n.id] = n.in || null; snap.pos[n.id] = [n.x, n.y, n.w, n.h]; if ('order' in n) snap.order[n.id] = n.order!; }
  for (const id of Object.keys(d.members)) if (!S.nodes[id]) delete d.members[id];
  DESK.snap = snap; DESK.cur = d.slot; DESK.mem = new Set(Object.keys(d.members));
  const ms = [...DESK.mem].map(id => S.nodes[id]).sort((a, b) => depthOf(a) - depthOf(b)), mf = ms.filter(n => n.kind === 'frame');
  DESK.shapeOld = new Set(S.shapes.map(sh => sh.id)); DESK.shapeIn = new Map();
  for (const sh of S.shapes) if (sh.type !== 'arrow' && !sh.in) { const f = mf.filter(f => shapeInside(sh, f)).pop(); if (f) DESK.shapeIn.set(sh.id, f.id); }   // ms is shallow first: the deepest member folder wins
  for (const n of ms) if (n.in && S.nodes[n.in] && !deskShown(S.nodes[n.in])) delete n.in;   // a member whose folder is not on the desk stands loose
  for (const id of S.sticky || []) { const n = S.nodes[id]; if (n && !DESK.mem.has(id) && n.in && S.nodes[n.in] && !deskShown(S.nodes[n.in])) delete n.in; }   // so does a sticky card
  for (const n of ms) {   // outer first: a folder carries what it holds, then a member inside it takes its own place
    const r = d.members[n.id]; if (!r) continue;
    if (n.kind === 'frame') { moveTree(n, r[0] - n.x, r[1] - n.y); n.w = r[2]; n.h = r[3]; } else [n.x, n.y, n.w, n.h] = r;
  }
  for (const [id, fid] of DESK.shapeIn) { const sh = S.shapes.find(x => x.id === id), f = S.nodes[fid], p = snap.pos[fid]; if (sh && f) { sh.x! += f.x - p[0]; sh.y! += f.y - p[1]; } }
  for (const n of Object.values(S.nodes)) placeAny(n);
}
export function deskUnapply() {
  if (!DESK.snap) return;
  deskRecord();
  for (const sh of S.shapes) { const d = deskShapeDelta(sh); if (d) { sh.x! += d[0]; sh.y! += d[1]; } }
  const board = deskBoardOf(S.nodes), made = new Set<BoardNode>();
  for (const n of Object.values(S.nodes)) {
    const b = board[n.id];
    if (b.in) n.in = b.in; else delete n.in;
    if ('order' in b) n.order = b.order; else delete n.order;
    n.x = b.x; n.y = b.y; n.w = b.w; n.h = b.h;
    if ((!DESK.snap.pos[n.id] || isSticky(n)) && n.in && S.nodes[n.in]) made.add(S.nodes[n.in]);
  }
  for (const id of DESK.relay) if (S.nodes[id]) made.add(S.nodes[id]);   // a folder a promoted item left
  const promoted = [...DESK.promoted].map(id => S.nodes[id]).filter(Boolean).map((n): [BoardNode, number, number] => [n, board[n.id].x, board[n.id].y]);
  DESK.cur = 0; DESK.snap = null; DESK.mem = new Set(); DESK.shapeIn = new Map(); DESK.shapeOld = new Set(); DESK.smart = null; DESK.promoted = new Set(); DESK.relay = new Set();
  for (const n of Object.values(S.nodes)) placeAny(n);
  for (const f of [...made].sort((a, b) => depthOf(b) - depthOf(a))) relayout(f);   // a folder that took new items on the desk
  for (const [n, x, y] of promoted) { moveTree(n, x - n.x, y - n.y); SEP.keep = n; separate(n.in ? S.nodes[n.in] as FrameNode : null, n); SEP.keep = null; placeAny(n); }   // a folder's relayout may have pushed it: the Board makes room where it now stands
}
// what the page shows after a desk changes; quiet: no save (another device's board is being taken)
export function deskRefresh(quiet?: boolean) {
  document.body.classList.toggle('on-desk', !!DESK.cur);
  const d = deskAt(DESK.cur); if (d?.layout && deskSig() !== DESK.tiled) deskArrange(true);
  for (const n of nodeList()) live[n.id]?.el!.classList.toggle('sticky', isSticky(n));
  restack(); renderTree(); renderLinks(); updateAllTitles(); deskPager();
  if (VIEW === 'ranger') renderRanger();
  if (!quiet) { viewSave(); dirty(); }
}
function deskGo(slot: number | string, quiet?: boolean) {
  slot = Math.trunc(+slot);
  if (!(slot >= 0 && slot <= 9)) return;
  if (slot === DESK.cur && perspCur() === 'manual') { if (!quiet) toast('Already on desk ' + deskName(deskAt(slot)) + '.'); return; }
  let d = slot === 9 ? deskAttention() : deskAt(slot), made = false;
  if (slot === 9 && !d) { toast('Nothing on the board needs a look: the attention desk is empty.'); return; }
  camStop(false); hashCancelRestore();
  if (VIEW !== 'canvas') setView('canvas');
  if (FOCUS.cur) focusHide();
  if (WS.cur) { WS.cur = null; WS.last = null; wsApply(false); }
  const from = DESK.cur, fromD = deskAt(from), fromPlace = deskPlace();
  DESK.cams[fromPlace] = { ...cam() };
  if (perspCur() !== 'manual') perspSwitch('manual');   // a perspective is left for the Board, which it never rewrote
  ovlHide();
  LAYOUT_UNDO = null; pickClear();
  deskUnapply();
  if (fromD && !fromD.smart && !deskPinned(fromD) && !Object.keys(fromD.members).length) { DESK.scratch = DESK.scratch.filter(x => x !== fromD); delete DESK.cams[from]; }   // i3: an empty desk goes when left
  if (slot && slot !== 9 && !d) { d = { slot, name: String(slot), members: {} }; DESK.scratch.push(d); made = true; }
  DESK.prev = fromPlace;
  const away = !WIN.swapping && WIN.who(slot);   // shown in another window: that window takes the place this one leaves
  if (away) { WIN.post({ t: 'swap', to: away, from: slot, desk: typeof fromPlace === 'number' ? fromPlace : 0 }); WIN.seen.set(away, { ...WIN.seen.get(away)!, desk: typeof fromPlace === 'number' ? fromPlace : 0 }); }
  if (d?.smart) DESK.smart = d;
  if (d?.query) deskQueryFill(d);
  if (d) deskApply(d);
  if (d?.layout) deskArrange(true);
  deskRefresh();
  const c = DESK.cams[slot];
  if (d?.layout === 'columns') columnsShow(deskColumnOf(n0()) || deskTops()[0], c, false); else if (d?.layout === 'tile') fitAll(false); else if (c) { Object.assign(cam(), c); applyCam(); } else if (d && Object.keys(d.members).length) fitAll(false);
  dirtyCam(); ringNote();
  if (!quiet) toast(!d ? 'Desk 0: the Board, every card where you put it.' : d.query ? `Desk ${deskName(d)}: ${Object.keys(d.members).length} item(s) match ${d.query}. ${LEADERS[leaderName()].label} d q changes the query.` : d.smart ? `Desk 9: ${Object.keys(d.members).length} card(s) that need a look, tiled. ${LEADERS[leaderName()].label} ! steps through them.`
    : made || !Object.keys(d.members).length
    ? `Desk ${deskName(d)}: empty. ${LEADERS[leaderName()].label} m ${slot} on the Board sends the active card here; cards you make here join it.`
    : `Desk ${deskName(d)}${deskPinned(d) ? '' : ' (this device)'}: ${Object.keys(d.members).length} item(s). ${LEADERS[leaderName()].label} 0 goes back to the Board.`);
}
// A card that is not on the shown desk is found on the Board.
function deskReveal(n: BoardNode | null | undefined) { if (n && deskOff(n)) deskGo(0, true); }
function deskTargets(): BoardNode[] { return (PICKED.size ? [...PICKED] : activeId ? [activeId] : []).map(id => S.nodes[id]).filter(Boolean); }
// The items join desk d in the arrangement they have here, to the right of what the desk already holds.
function deskAdd(d: Pick<Desk, 'slot' | 'members'>, ns: BoardNode[]): number {
  ns = ns.filter(n => !(n.id in d.members)); if (!ns.length) return 0;
  const top = (n: BoardNode) => n.y - (n.kind === 'frame' ? LABEL_H : 0), rs = Object.values(d.members).filter(Boolean) as BoardRect[];
  const x0 = Math.min(...ns.map(n => n.x)), y0 = Math.min(...ns.map(top));
  const ox = rs.length ? Math.max(...rs.map(r => r[0] + r[2])) + 3 * GAP : x0, oy = rs.length ? Math.min(...rs.map(r => r[1])) : y0;
  for (const n of ns) d.members[n.id] = [n.x - x0 + ox, n.y - y0 + oy, n.w, n.h];
  if (d.slot === DESK.cur) for (const n of ns) DESK.mem.add(n.id);
  return ns.length;
}
// off the shown desk; the Board keeps them. An item shown with its folder goes with the folder only.
function deskDrop(ns: BoardNode[]): number {
  const d = deskAt(DESK.cur); if (!d) return 0;
  const own = ns.filter(n => DESK.mem.has(n.id));
  for (const n of own) { delete d.members[n.id]; DESK.mem.delete(n.id); PICKED.delete(n.id); live[n.id]?.el!.classList.remove('picked'); }
  if (own.length < ns.length) toast('An item inside a folder on this desk goes with that folder: take the folder off, or drag the item out of it.');
  pickChip(); return own.length;
}
function deskSend(slot: number, { follow = false, keep = false, items = null }: { follow?: boolean; keep?: boolean; items?: BoardNode[] | null } = {}): string {   // returns what it said (the agent tools read it)
  const say = (m: string) => (toast(m), m);
  if (FOCUS.cur) focusHide();
  if (!(Number.isInteger(slot) && slot >= 0 && slot <= 9)) return say('A desk is a digit: 1-8, or 0 for the Board.');
  if ((DESK.cur === 9 || deskAt(DESK.cur)?.query) && !keep && slot) keep = true;   // the attention desk and a query desk are queries: sending from them copies
  const ns = items || deskTargets(); if (!ns.length) return say('Pick a card or folder first (click it, or Shift-click several).');
  if (slot === 9) return say('Desk 9 is the attention desk: it holds the cards that need a look, and nothing can be sent there.');
  if (slot === DESK.cur && slot) return say('Already on this desk.');
  if (deskAt(slot)?.query) return say(QUERY_NO);
  if (slot === 0) {   // every item is on the Board: sending there takes it off this desk
    if (deskAt(DESK.cur)?.query) return say(QUERY_NO);
    if (!DESK.cur || keep) return say('Every item is on the Board already; this takes items off another desk.');
    const name = deskName(deskAt(DESK.cur)), k = deskDrop(ns); deskRefresh(); if (follow) deskGo(0, true);
    return say(k ? `${k} item(s) off desk ${name}. They stay on the Board.` : `Nothing was taken off desk ${name}.`);
  }
  let d = deskAt(slot); if (!d) { d = { slot, name: String(slot), members: {} }; DESK.scratch.push(d); }
  const away = WIN.who(slot);
  if (away && !follow) {   // the desk is shown in another window: that window takes them in
    const t = { slot, members: { ...d.members } }, k = deskAdd(t, ns), sent = Object.fromEntries(Object.entries(t.members).filter(([id]) => !(id in d.members)));
    WIN.post({ t: 'send', to: away, slot, items: sent });
    if (DESK.cur && !keep) deskDrop(ns);
    deskRefresh(); return say(k ? `${k} item(s) sent to desk ${deskName(d)}, in another window.` : `Already on desk ${deskName(d)}.`);
  }
  const k = deskAdd(d, ns), moved = !!DESK.cur && !keep;
  if (moved) deskDrop(ns);   // i3: a card sent on from a desk leaves it
  deskRefresh();
  if (follow) deskGo(slot, true);
  return say(k ? `${k} item(s) ${moved ? 'moved to' : 'now also on'} desk ${deskName(d)}.` : `Already on desk ${deskName(d)}.`);
}
// A new item joins the desk it is made on, and a spawned card joins every desk its parent is on, beside the parent.
function deskJoin(n: BoardNode) {
  if (n.kind === 'ghost' || PERSP.building) return;
  const cur = deskAt(DESK.cur);
  if (cur && !(n.in && S.nodes[n.in] && deskShown(S.nodes[n.in]))) { if (n.in) delete n.in; cur.members[n.id] = null; DESK.mem.add(n.id); if (cur.layout) setTimeout(() => { if (deskAt(DESK.cur) === cur && deskSig() !== DESK.tiled) { deskArrange(); renderLinks(); } }, 0); }
  const p = n.spawnFrom && S.nodes[n.spawnFrom]; if (!p) return;
  for (const d of deskList()) if (d !== cur && p.id in d.members && !(n.id in d.members)) { const r = d.members[p.id]; d.members[n.id] = r ? [r[0] + n.x - p.x, r[1] + n.y - p.y, n.w, n.h] : null; }
}
function deskNew() {
  const ns = deskTargets(), slot = deskFree(); if (!slot) return toast(`All ${DESK_MAX} desks are in use. ${LEADERS[leaderName()].label} d k deletes the shown one.`);
  askName(`Name desk ${slot}${ns.length ? ` (with ${ns.length} item(s))` : ''}`, '', v => {
    const d = { slot, name: clean(v || '').replace(/^node$/, '') || String(slot), members: {} }; DESK.scratch.push(d); deskAdd(d, ns); deskGo(slot);
  });
}
const SMART_NO = 'The attention desk is built from what needs a look: it has no name, pin or record of its own.';
function deskRename() { const d = deskAt(DESK.cur); if (!d) return toast('The Board keeps its name.'); if (d.smart) return toast(SMART_NO); askName(`Name desk ${d.slot}`, d.name === String(d.slot) ? '' : d.name, v => { d.name = clean(v || '').replace(/^node$/, '') || String(d.slot); deskRefresh(); }); }
function deskPin() {
  const d = deskAt(DESK.cur); if (!d) return toast('The Board is always in the board file.'); if (d.smart) return toast(SMART_NO);
  if (deskPinned(d)) { S.desks = S.desks!.filter(x => x !== d); delete d.saved; DESK.scratch.push(d); toast(`Desk ${deskName(d)} unpinned: on this device only, and gone when left empty.`); }
  else { DESK.scratch = DESK.scratch.filter(x => x !== d); (S.desks ||= []).push(d); deskKeep(d); toast(`Desk ${deskName(d)} pinned: it is saved in the board, and every device has it. ${LEADERS[leaderName()].label} d u reverts it to this state.`); }
  deskRefresh();
}
// D3: a pinned desk keeps a saved state (members, their places, the layout), as an activity in activities.el does. The
// desk changes as it is used; revert returns to that state, and leader d w makes the desk as it is now the saved state.
function deskKeep(d: Desk) { if (d.slot === DESK.cur) deskRecord(); d.saved = { members: JSON.parse(JSON.stringify(d.members)), ...(d.layout ? { layout: d.layout } : {}) }; }
function deskSaveState() {
  const d = deskAt(DESK.cur); if (!d) return toast('The Board has no saved state: it is what the board file holds.'); if (d.smart) return toast(SMART_NO);
  if (!deskPinned(d)) return toast(`Desk ${deskName(d)} is on this device only: pin it (${LEADERS[leaderName()].label} d p) to keep a state it can revert to.`);
  deskKeep(d); deskRefresh(); toast(`Desk ${deskName(d)}: this is now the state ${LEADERS[leaderName()].label} d u reverts to.`);
}
function deskRevert() {
  const d = deskAt(DESK.cur); if (!d) return toast('The Board has no saved state: Undo layout change (Ctrl-Z) steps back on it.'); if (d.smart) return toast(SMART_NO);
  if (!deskPinned(d) || !d.saved) return toast(`Desk ${deskName(d)} has no saved state: pin it (${LEADERS[leaderName()].label} d p), and the pin is the state it reverts to.`);
  const prev = DESK.prev, cams = DESK.cams[d.slot];
  deskGo(0, true);   // stand the desk down, put the saved state in, and stand it up again
  d.members = Object.fromEntries(Object.entries(d.saved.members).filter(([id]) => S.nodes[id]).map(([id, r]): [string, BoardRect | null] => [id, r && [...r]]));
  if (d.saved.layout) d.layout = d.saved.layout; else delete d.layout;
  if (cams) DESK.cams[d.slot] = cams;
  deskGo(d.slot, true); DESK.prev = prev; viewSave();
  toast(`Desk ${deskName(d)} reverted to its saved state: ${Object.keys(d.members).length} item(s).`);
}
function deskDelete() {
  const d = deskAt(DESK.cur); if (!d) return toast('The Board cannot be deleted.'); if (d.smart) return toast(SMART_NO);
  deskGo(0, true);
  S.desks = (S.desks || []).filter(x => x !== d); DESK.scratch = DESK.scratch.filter(x => x !== d); delete DESK.cams[d.slot];
  deskRefresh(); toast(`Desk ${deskName(d)} deleted. Its cards are still on the Board.`);
}
function deskAlso() {   // which desks hold the active item
  const n = activeId && S.nodes[activeId]; if (!n) return toast('Pick a card or folder first.');
  const on = deskList().filter(d => n.id in d.members || ancestors(n).some(a => a.id in d.members));
  toast(`${pathOf(n.id)}: on the Board${on.map(d => ', desk ' + deskName(d)).join('')}.`);
}
// the pager: one button per desk in the mode line, as a desktop pager has. A badge counts the cards on that desk that need
// a look; desk 9, the attention desk, is there while anything does.
// Another desk's membership follows the Board's folders: the shown desk may stand a card loose out of its hidden folder.
function boardAncestors(n: BoardNode): BoardNode[] {
  const up = (id: string) => DESK.snap && id in DESK.snap.in ? DESK.snap.in[id] : S.nodes[id]?.in, out: BoardNode[] = [];
  for (let c = up(n.id), g = 0; c && S.nodes[c] && g++ < 32; c = up(c)) out.push(S.nodes[c]);
  return out;
}
function deskHolds(d: Desk | null, n: BoardNode): boolean { return !d || n.id in d.members || isSticky(n) || (d.slot === DESK.cur ? ancestors(n) : boardAncestors(n)).some(a => a.id in d.members); }
// cards that need a look; a card kept in the hidden scratch overlay waits there until the overlay is shown
export function attnBad(): Set<string> { const out = new Set<string>(); try { for (const it of attnItems()) if (it.attn === 'bad' && it.n && S.nodes[it.n.id] && it.n.kind !== 'frame' && !ovlOff(S.nodes[it.n.id])) out.add(it.n.id); } catch {} return out; }
export function deskPager() {
  const st = $('#st-desk'); if (!st) return;
  st.replaceChildren(); const ds = deskList(), bad = attnBad(), here = deskPlace();
  const pv = typeof here === 'string' ? here : typeof DESK.prev === 'string' && placeOk(DESK.prev) ? DESK.prev : null;   // the perspective shown, or the one left last
  if (!ds.length && !DESK.cur && !bad.size && !pv) return;
  for (const d of [null, ...(pv ? ['persp' as const] : []), ...ds, ...(bad.size || DESK.cur === 9 ? [deskAt(9) || { slot: 9, name: '!', smart: 'attn', members: {} } satisfies Desk] : [])]) {
    if (d === 'persp') {
      const b = el('button', 'dk persp' + (pv === here ? ' on' : ''), 'v ' + pv!.slice(6));
      b.title = `Perspective ${PERSP_NAMES[pv!.slice(6) as PerspName]}: a place beside the Board, which it leaves as you made it`; b.dataset.slot = pv!; b.onclick = () => perspSet(pv!.slice(6) as PerspName, true); st.append(b); continue;
    }
    const slot = d ? d.slot : 0, away = WIN.others(slot), b = el('button', 'dk' + (slot === here ? ' on' : '') + (d && !d.smart && !deskPinned(d) ? ' scratch' : '') + (d?.smart ? ' attn' : '') + (away ? ' away' : ''), d?.smart ? '9 !' : d ? deskName(d) : '0');
    const k = slot === 9 ? bad.size : [...bad].filter(id => deskHolds(d, S.nodes[id])).length;
    if (k) b.dataset.bad = k as any;   // any: the DOM keeps the count as its string
    b.title = (d?.smart ? `Desk 9: the attention desk, ${bad.size} card(s) that need a look, tiled` : d ? `Desk ${deskName(d)}: ${Object.keys(d.members).length} item(s)${deskPinned(d) ? ', pinned in the board' : ', this device only'}${d.layout ? ', ' + d.layout : ''}` : 'Desk 0: the Board') + (k && slot !== 9 ? `; ${k} need a look` : '') + (away ? '; shown in another window (going there swaps)' : '');
    b.dataset.slot = slot as any; b.onclick = () => deskGo(slot); st.append(b);   // any: the DOM keeps the slot as its string
  }
}
// boot: the desk this device was on, its scratch desks and cameras
export function deskRestore(view: Partial<BoardViewState> | null | undefined) {
  const w = winLoad(); if (w) view = { ...view, desk: w.desk, prevDesk: w.prevDesk };   // this window's desk, over the device's
  DESK.scratch = Array.isArray(view?.scratch) ? view.scratch.filter(d => d && d.slot >= 1 && d.slot <= DESK_MAX && d.members && typeof d.members === 'object') : [];
  DESK.cams = view?.deskCams && typeof view.deskCams === 'object' ? view.deskCams : {};
  if (!Array.isArray(S.desks)) delete S.desks;   // a board without desks keeps no desks key
  if (!Array.isArray(S.sticky)) delete S.sticky; else S.sticky = S.sticky.filter(id => S.nodes[id]);
  deskSlotsFix();
  DESK.prev = typeof view?.prevDesk === 'string' && PERSP_NAMES[view.prevDesk.slice(6) as PerspName] && view.prevDesk.startsWith('persp:') ? view.prevDesk : +view?.prevDesk! || 0;
  RING.list = Array.isArray(view?.ring) ? view.ring.filter(k => typeof k === 'string').slice(0, RING_MAX) : [];
  OVL.ids = Array.isArray(view?.overlay) ? view.overlay.filter(id => S.nodes[id] && S.nodes[id].kind !== 'frame') : [];
  const d = perspCur() === 'manual' && deskAt(+view?.desk! || 0); if (d) deskApply(d);
  deskRefresh(true);
}
// boot: join the other windows of this host, and give way if one of them already shows this window's desk
export function winInit() {
  if (typeof BroadcastChannel !== 'function') return;
  try { WIN.ch = new BroadcastChannel('wb-desks-' + (INFO?.host || location.host)); } catch { return; }
  WIN.ch.onmessage = e => { try { winHear(e.data || {}); } catch (err) { console.warn('desk window message', err); } };
  addEventListener('pagehide', () => WIN.post({ t: 'bye' }));
  WIN.told = String(DESK.cur); WIN.toldScratch = JSON.stringify(DESK.scratch);
  WIN.post({ t: 'hello', desk: DESK.cur });
}
function winHear(m: DeskWinMsg) {
  if (!m.win || m.win === WIN.id || !S || !BOOTED) return;
  if (m.t === 'bye') { WIN.seen.delete(m.win); return deskPager(); }
  if (m.t === 'hello' || m.t === 'here' || m.t === 'desk') {
    WIN.seen.set(m.win, { desk: +m.desk! || 0, since: +m.since || 0 });
    if (m.t === 'hello') WIN.post({ t: 'here', desk: DESK.cur });
    const later = WIN.since > m.since || (WIN.since === m.since && WIN.id > m.win);
    if (m.desk && m.desk === DESK.cur && later && !WIN.swapping) { const k = m.desk; WIN.swapping = true; try { deskGo(0, true); } finally { WIN.swapping = false; } toast(`Desk ${k} is shown in another window: this one shows the Board.`); }
    return deskPager();
  }
  if (m.t === 'swap' && m.to === WIN.id && DESK.cur === +m.from!) {   // another window took this desk: this one takes the desk it left
    const k = DESK.cur;
    WIN.seen.set(m.win, { desk: k, since: +m.since || 0 });   // the requester now shows this desk, not the one it offers
    const t = +m.desk! >= 0 && +m.desk! <= 9 && !WIN.who(+m.desk!) && (+m.desk! === 0 || deskAt(+m.desk!) || +m.desk! === 9) ? +m.desk! : 0;
    WIN.swapping = true; try { if (t) deskGo(t, true); else deskGo(0, true); } finally { WIN.swapping = false; }
    return toast(`Desk ${k} went to the other window; this one shows ${t ? 'desk ' + deskName(deskAt(t)) : 'the Board'}.`);
  }
  if (m.t === 'scratch' && Array.isArray(m.list)) {   // the other window changed the scratch desks: take its list, keeping the desk shown here
    const mine = deskAt(DESK.cur), keep = mine && !mine.smart && !deskPinned(mine) ? mine : null;
    DESK.scratch = [...m.list.filter(d => d && d.slot >= 1 && d.slot <= DESK_MAX && d.members && d.slot !== keep?.slot && !deskPinned(deskAt(d.slot))), ...(keep ? [keep] : [])];
    deskSlotsFix(); WIN.toldScratch = JSON.stringify(DESK.scratch); return deskPager();
  }
  if (m.t === 'send' && m.to === WIN.id && DESK.cur === +m.slot && m.items) {   // a send from another window to the desk shown here
    const d = deskAt(DESK.cur); if (!d) return;
    let k = 0;
    for (const [id, r] of Object.entries(m.items)) {
      const n = S.nodes[id]; if (!n || id in d.members) continue;
      d.members[id] = r; DESK.mem.add(id); k++;
      if (n.in && S.nodes[n.in] && !deskShown(S.nodes[n.in])) delete n.in;
      if (r) { if (n.kind === 'frame') { moveTree(n, r[0] - n.x, r[1] - n.y); n.w = r[2]; n.h = r[3]; } else [n.x, n.y, n.w, n.h] = r; }
      for (const x of [n, ...(n.kind === 'frame' ? descendants(n.id) : [])]) placeAny(x);
    }
    if (k) { deskRefresh(); toast(`${k} item(s) came to desk ${deskName(d)} from another window.`); }
  }
}

// ---- desks D2 (DESIGN §10.8): the tile layout, the attention desk, promote, sticky cards, a folder as a desk, the key
// that steps through what needs a look, the recent-places ring, the scratch overlay and the overview.
// The tile layout: the desk's top-level items fill the screen at zoom 1 in rows of near-equal cells, in reading order, the
// last row stretched to the full width (i3's default split, without nesting). It retiles when the members change.
const deskSig = () => [...DESK.mem].sort().join();
const deskTops = () => [...DESK.mem].map(id => S.nodes[id]).filter(n => n && !ancestors(n).some(a => DESK.mem.has(a.id)));
function tileRects(k: number, W: number, H: number, x0: number, y0: number): BoardRect[] {
  let cols = 1, best = Infinity;   // the column count whose cells come nearest 3:2
  for (let c = 1; c <= k; c++) { const e = Math.abs(Math.log((W / c) / (H / Math.ceil(k / c)) / 1.5)); if (e < best - 1e-9) { best = e; cols = c; } }
  const rows = Math.ceil(k / cols);
  W = Math.max(W, cols * 320 + (cols - 1) * GAP); H = Math.max(H, rows * 200 + (rows - 1) * GAP);
  const out: BoardRect[] = [], ch = (H - (rows - 1) * GAP) / rows;
  for (let r = 0, i = 0; r < rows; r++) {
    const n = Math.min(cols, k - i), cw = (W - (n - 1) * GAP) / n;
    for (let c = 0; c < n; c++, i++) out.push([Math.round(x0 + c * (cw + GAP)), Math.round(y0 + r * (ch + GAP)), Math.round(cw), Math.round(ch)]);
  }
  return out;
}
function deskTile(quiet?: boolean) {
  const d = deskAt(DESK.cur); if (!d) return;
  const ns = deskTops().sort((a, b) => (a.y - (a.kind === 'frame' ? LABEL_H : 0)) - (b.y - (b.kind === 'frame' ? LABEL_H : 0)) || a.x - b.x);
  DESK.tiled = deskSig(); if (!ns.length) return;
  const focused = !ADOPTING && FOCUS.cur && S.nodes[FOCUS.cur];   // boardAdopt handles its own focus geometry
  if (focused) Object.assign(focused, FOCUS.rect);
  const a = camArea(), x0 = Math.min(...ns.map(n => n.x)), y0 = Math.min(...ns.map(n => n.y - (n.kind === 'frame' ? LABEL_H : 0)));
  tileRects(ns.length, Math.round(a.vw * 0.88), Math.round(a.vh * 0.86), x0, y0).forEach(([x, y, w, h], i) => deskPut(ns[i], x, y, w, h));
  if (focused) focusRememberRect(focused);
  deskRecord();
  if (!quiet) { renderLinks(); fitAll(false); dirty(); viewSave(); }
  if (focused) focusGeometry(focused);
}
function deskLayout() {
  const d = deskAt(DESK.cur); if (!d) return toast('The Board has no layout of its own: its folders have modes (leader t tiles one).');
  if (d.smart) return toast('The attention desk is always tiled.');
  const L = LEADERS[leaderName()].label;
  if (d.layout === 'columns') { delete d.layout; toast(`Desk ${deskName(d)}: free. The cards stay where the columns put them; drag them anywhere.`); }
  else if (d.layout === 'tile') { d.layout = 'columns'; deskColumns(); toast(`Desk ${deskName(d)}: columns, side by side at full height and reading size, as niri lays windows. Selecting a card scrolls to it; dragging one reorders; ${L} d t frees the desk.`); }
  else { d.layout = 'tile'; deskTile(); toast(`Desk ${deskName(d)}: tiled. Its items fill the screen and retile as they come and go; ${L} d t makes columns of them.`); }
  deskRefresh();
}
// one top-level item into a cell of a desk layout: a folder carries what it holds and lays it out again inside
function deskPut(n: BoardNode, x: number, y: number, w: number, h: number) {
  if (n.kind === 'frame') { moveTree(n, x - n.x, y + LABEL_H - n.y); n.w = w; n.h = h - LABEL_H; relayoutInner(n); for (const k of [n, ...descendants(n.id)]) placeAny(k); }
  else { n.x = x; n.y = y; n.w = w; n.h = h; placeAny(n); }
}
function deskArrange(quiet?: boolean) { const l = deskAt(DESK.cur)?.layout; if (l === 'tile') deskTile(quiet); else if (l === 'columns') deskColumns(quiet); }
// The columns layout (D3), after niri: the desk's top-level items stand side by side in one row, left to right as they
// stood, each at the full height of the view at zoom 1 and its own width (a third of the view up to all of it). The row
// runs past the screen; the camera scrolls along it to the selected column. A width drag or a drag to another place
// lays the row out again.
const deskTop = (n: BoardNode) => n.y - (n.kind === 'frame' ? LABEL_H : 0);
function deskColumns(quiet?: boolean) {
  const d = deskAt(DESK.cur); if (!d) return;
  const ns = deskTops().sort((a, b) => a.x - b.x || deskTop(a) - deskTop(b));
  DESK.tiled = deskSig(); if (!ns.length) return;
  const a = camArea(), H = Math.max(200, Math.round(a.vh * 0.86)), W = Math.max(320, Math.round(a.vw * 0.88));
  let x = Math.min(...ns.map(n => n.x)); const y = Math.min(...ns.map(deskTop));
  for (const n of ns) { const w = clamp(Math.round(n.w), Math.min(W, Math.max(320, Math.round(W / 3))), W); deskPut(n, x, y, w, H); x += w + GAP; }
  deskRecord();
  if (!quiet) { renderLinks(); columnsShow(deskColumnOf(n0()) || ns[0]); dirty(); viewSave(); }
}
// the column that holds n on a columns desk (n itself, or the member folder it is in)
function deskColumnOf(n: BoardNode | null | undefined): BoardNode | null { if (!n || deskAt(DESK.cur)?.layout !== 'columns') return null; const tops = new Set(deskTops()); return tops.has(n) ? n : ancestors(n).find(a => tops.has(a)) || null; }
// Scrolls along the row at zoom 1 just far enough to show column n whole (centred when it is wider than the view); at
// entry a saved camera keeps its place along the row.
function columnsShow(n: BoardNode | null | undefined, saved?: Cam | null, animate = true) {
  if (!n) return;
  const a = camArea(), c = cam(), H = Math.round(a.vh * 0.86);
  const t = { z: 1, x: saved && Math.abs(saved.z - 1) < 1e-6 ? saved.x : c.x, y: deskTop(n) - a.top - Math.max(0, (a.vh - H) / 2) };
  const left = t.x + a.left, right = left + a.vw, pad = 24;
  if (n.w + 2 * pad > a.vw) t.x = n.x + n.w / 2 - a.left - a.vw / 2;
  else if (n.x - pad < left) t.x = n.x - pad - a.left;
  else if (n.x + n.w + pad > right) t.x = n.x + n.w + pad - a.left - a.vw;
  if (Math.abs(t.x - c.x) < 1 && Math.abs(t.y - c.y) < 1 && c.z === 1) return;
  if (animate) animateTo(t); else { Object.assign(c, t); applyCam(); }
}
// after a card is dragged or resized on a columns desk: the row closes up in its new order, and the camera follows it
export function deskColumnsAfter(n: BoardNode) { const col = deskColumnOf(n); if (!col) return; deskColumns(true); renderLinks(); columnsShow(col); dirty(); }
window.addEventListener('resize', () => { clearTimeout(DESK.resizeT); DESK.resizeT = setTimeout(() => { if (S && deskAt(DESK.cur)?.layout) deskArrange(); }, 250); });
// Desk 9, the attention desk: the cards that need a look (Attention's bad items), tiled. It is built each time it is
// entered and lives in no record; a card that stops needing a look stays until the desk is left.
function deskAttention(): Desk | null {
  const ids = [...attnBad()]; if (!ids.length) return null;
  return { slot: 9, name: 'attention', smart: 'attn', layout: 'tile', members: Object.fromEntries(ids.map(id => [id, null])) };
}
export function deskAttnTick() {   // new cards that need a look join the attention desk while it is shown
  const d = DESK.cur === 9 && DESK.smart; if (!d) return;
  const add = [...attnBad()].filter(id => !(id in d.members)).map(id => S.nodes[id]); if (!add.length) return;
  for (const n of add) { d.members[n.id] = null; DESK.mem.add(n.id); if (n.in && !deskShown(S.nodes[n.in])) delete n.in; }
  deskTile(); deskRefresh(true);
}
// Query desks (§10.8): a desk 1-8 whose members are the cards a query matches. The query is words, all of which must
// match; a leading - negates a word, and commas give alternatives inside one (kind:term,acp). tag:T kind:K host:H
// board:/PATH state:S name:TEXT, or a bare word for name:. Like desk 9 the members are found again each time the desk
// is entered, cards that start to match join it while it is shown, and a card that stops matching stays until the desk
// is left. It reads the board only; brain tasks are shown in the Tasks view.
const QKIND: Record<string, string[]> = { page: ['buffer'], note: ['buffer'], buffer: ['buffer'], shell: ['term'], terminal: ['term'], term: ['term'], agent: ['acp'], acp: ['acp'], folder: ['frame'], frame: ['frame'], ref: ['ref'], artifact: ['artifact'], web: ['web'], sketch: ['sketch'], image: ['image'] };
const QFIELDS = ['tag', 'kind', 'host', 'board', 'state', 'name'];
function deskQueryParse(q: string): { neg: boolean; field: string; vals: string[] }[] | string {
  const out: { neg: boolean; field: string; vals: string[] }[] = [];
  for (let w of String(q || '').trim().split(/\s+/).filter(Boolean)) {
    const neg = w.startsWith('-') && w.length > 1; if (neg) w = w.slice(1);
    const m = /^([a-z]+):(.*)$/i.exec(w), field = m && QFIELDS.includes(m[1].toLowerCase()) ? m[1].toLowerCase() : 'name';
    const vals = (m && QFIELDS.includes(m[1].toLowerCase()) ? m[2] : w).toLowerCase().split(',').filter(Boolean);
    if (!vals.length) return `"${w}" has nothing after the colon.`;
    if (field === 'kind') { const bad = vals.find(v => !QKIND[v]); if (bad) return `kind:${bad} is not a kind: ${Object.keys(QKIND).join(', ')}.`; }
    out.push({ neg, field, vals });
  }
  return out.length ? out : 'A query needs at least one word, e.g. kind:agent host:ex44 or tag:review.';
}
const qHost = (n: BoardNode): string => (hostOf(n)?.name || (n.hostUrl ? hostByUrl(n.hostUrl)?.name || n.hostUrl : 'local')).toLowerCase();
function deskQueryHit(n: BoardNode, field: string, v: string, bad: Set<string>): boolean {
  switch (field) {
    case 'tag': return tagsOf(n).includes(v.replace(/^#/, ''));
    case 'kind': return QKIND[v].includes(n.kind);
    case 'host': { const h = v.replace(/^@/, ''); return qHost(n) === h; }
    case 'board': { const a = addrOf(n).toLowerCase(), p = (v.startsWith('board:') ? v : 'board:' + (v.startsWith('/') ? v : '/' + v)).replace(/\/+$/, ''); return a === p || a.startsWith(p + '/'); }
    case 'state': return v === 'bad' || v === 'attention' ? bad.has(n.id) : (SESS[n.id]?.state || '') === v || (v === 'alive' && !!SESS[n.id]?.alive);
    default: return n.name.toLowerCase().includes(v);
  }
}
// the matching cards and folders; an item inside a matching folder goes with the folder
function deskQuery(q: string): string[] {
  const terms = deskQueryParse(q); if (typeof terms === 'string') return [];
  const bad = terms.some(t => t.field === 'state') ? attnBad() : new Set<string>();
  const board = DESK.snap ? deskBoardOf(S.nodes) : S.nodes;   // folders as the Board has them, not as the shown desk stands them
  const hit = Object.values(S.nodes).filter(n => n.kind !== 'ghost' && !(n.kind === 'frame' && n.derived) && !ovlOff(n) && !isSticky(n)
    && terms.every(t => t.vals.some(v => deskQueryHit(n, t.field, v, bad)) !== t.neg));
  const ids = new Set(hit.map(n => n.id)), up = (n: BoardNode) => { const out: string[] = []; for (let c = board[n.id]?.in, g = 0; c && g++ < 32; c = board[c]?.in) out.push(c); return out; };
  return hit.filter(n => !up(n).some(id => ids.has(id))).map(n => n.id);
}
// members become the matches; a card that matched before keeps the place it had on the desk
function deskQueryFill(d: Desk) {
  if (!d.query) return;
  const ids = deskQuery(d.query);
  d.members = Object.fromEntries(ids.map(id => [id, d.members[id] || null]));
}
export function deskQueryTick() {   // new matches join the shown query desk
  const d = deskAt(DESK.cur); if (!d?.query) return;
  const add = deskQuery(d.query).filter(id => !(id in d.members) && !deskShown(S.nodes[id])).map(id => S.nodes[id]); if (!add.length) return;
  for (const n of add) { d.members[n.id] = null; DESK.mem.add(n.id); if (n.in && !deskShown(S.nodes[n.in])) delete n.in; placeAny(n); }
  deskArrange(true); deskRefresh(true);
}
const QUERY_NO = 'A query desk holds what its query matches: change the query (leader d q) to change what is on it.';
function deskQueryAsk() {
  const d = deskAt(DESK.cur);
  if (d?.smart) return toast(SMART_NO);
  const slot = d ? d.slot : deskFree(); if (!slot) return toast(`All ${DESK_MAX} desks are in use. ${LEADERS[leaderName()].label} d k deletes the shown one.`);
  const edit = !!d && (!!d.query || !Object.keys(d.members).length);
  askName(edit ? `Query for desk ${deskName(d)} (e.g. kind:agent host:ex44, tag:review -state:done; empty: a plain desk again)` : `Query for a new desk ${slot} (e.g. kind:agent host:ex44, tag:review -state:done)`, d?.query || '', v => deskQuerySet(edit ? slot : deskFree(), String(v || '').trim()));
}
function deskQuerySet(slot: number, q: string): string {   // returns what it said (the agent tool reads it)
  const say = (m: string) => (toast(m), m);
  if (!(slot >= 1 && slot <= DESK_MAX)) return say(`A query desk is one of desks 1-${DESK_MAX}.`);
  let d = deskAt(slot);
  if (!q) { if (d?.query) { delete d.query; deskRefresh(); return say(`Desk ${deskName(d)} is a plain desk again: it keeps the ${Object.keys(d.members).length} item(s) it has.`); } return say('No query: nothing changed.'); }
  const err = deskQueryParse(q); if (typeof err === 'string') return say(err);
  if (d && !d.query && Object.keys(d.members).length) return say(`Desk ${deskName(d)} holds cards put there by hand. A query desk is made on a free number (leader d q on the Board).`);
  const fresh = !d;
  if (!d) { d = { slot, name: q.slice(0, 40), members: {}, layout: 'tile' }; DESK.scratch.push(d); }
  else if (d.name === String(d.slot) || d.name === (d.query || '').slice(0, 40)) d.name = q.slice(0, 40);
  d.query = q;
  if (DESK.cur === slot) deskGo(0, true);   // stand it down and up again, so the members are found afresh
  deskGo(slot, true);
  const k = Object.keys(d.members).length;
  return say(`Desk ${deskName(d)}${fresh ? ' (new, this device)' : ''}: ${k} item(s) match ${q}.${k ? '' : ' Cards that start to match join it while it is shown.'}`);
}
// F-A15 across desks (leader !): the next card that needs a look, after the active one, in Attention's order. A card that
// is not on the shown desk is shown on the first desk that holds it, else on the Board. Non-card items stay in the
// Attention list: stepping must not open or adopt anything.
export function attnNext(only?: (n: BoardNode) => boolean) {
  const items = attnItems().filter(it => it.attn === 'bad' && it.n && S.nodes[it.n.id] && it.n.kind !== 'frame' && !ovlOff(S.nodes[it.n.id]) && (!only || only(S.nodes[it.n.id])));
  if (!items.length) return toast(attnCount() ? 'No card needs a look; the Attention list (palette: Attention) has the rest.' : 'Nothing needs a look.');
  const i = items.findIndex(it => it.n!.id === (FOCUS.cur || activeId)), it = items[(i + 1) % items.length], n = S.nodes[it.n!.id];
  if (MODE.v === 'phone') { focusOpen(n); return toast(`${it.name} (${items.indexOf(it) + 1} of ${items.length})`); }   // F-A13
  if (VIEW !== 'canvas') setView('canvas');
  if (deskOff(n)) { const d = deskList().find(d => deskHolds(d, n)); deskGo(d ? d.slot : 0, true); }
  jumpNode(n); toast(`${it.name} (${items.indexOf(it) + 1} of ${items.length})` + (DESK.cur ? ' · desk ' + deskName(deskAt(DESK.cur)) : ''));
}
// Promote: the Board takes the place the selection has on this desk, with what a folder holds as it stands here. The
// item leaves its Board folder unless that folder is on this desk; leaving the desk settles the Board around it.
function deskPromote() {
  const d = deskAt(DESK.cur); if (!d) return toast('On the Board every card is already at its Board place.');
  const ns = deskTargets().filter(n => !stashed(n)); if (!ns.length) return toast('Pick a card or folder on this desk first.');
  const snap = DESK.snap!;
  for (const n of ns) {
    const was = snap.in[n.id]; if (was && was !== (n.in || null)) DESK.relay.add(was);
    snap.in[n.id] = n.in || null;
    for (const m of [n, ...(n.kind === 'frame' ? descendants(n.id) : [])]) { snap.pos[m.id] = [m.x, m.y, m.w, m.h]; if ('order' in m) snap.order[m.id] = m.order!; else delete snap.order[m.id]; }
    if (n.in) DESK.relay.add(n.in);
    DESK.promoted.add(n.id);
  }
  dirty(); toast(`${ns.length} item(s): the Board now has them where they stand on desk ${deskName(d)}.`);
}
// Sticky (cards only): on every desk at its Board place. Moving it on any desk moves it on the Board.
function deskSticky() {
  const ns = deskTargets().filter(n => n.kind !== 'frame'); if (!ns.length) return toast('Pick a card first (a folder cannot be sticky; put its cards on the desks).');
  const on = !ns.every(isSticky), here = deskAt(DESK.cur);
  for (const n of ns) {
    if (on) {
      S.sticky = [...new Set([...(S.sticky || []), n.id])];
      for (const d of deskList()) delete d.members[n.id];
      DESK.mem.delete(n.id);
      if (DESK.snap) { DESK.snap.pos[n.id] = [n.x, n.y, n.w, n.h]; if (n.in) DESK.snap.in[n.id] = n.in; }   // where it stands here is its Board place
    } else {
      S.sticky = S.sticky!.filter(id => id !== n.id); if (!S.sticky.length) delete S.sticky;
      if (DESK.snap) { DESK.snap.pos[n.id] = [n.x, n.y, n.w, n.h]; if (here) { here.members[n.id] = [n.x, n.y, n.w, n.h]; DESK.mem.add(n.id); } }   // it stays on this desk
    }
  }
  deskRefresh();
  toast(on ? `${ns.length} card(s) sticky: on every desk at the Board's place.` : `${ns.length} card(s) no longer sticky${here && !here.smart ? ': they stay on this desk and on the Board' : ''}.`);
}
// A folder as a desk (decision 1): a desk that holds just the folder, made the first time and reused after.
function deskOpenFolder() {
  const f = activeFolderOf(); if (!f) return toast('Pick a folder or something inside one.');
  const has = deskList().find(d => { const ids = Object.keys(d.members); return ids.length === 1 && ids[0] === f.id; });
  if (has) return deskGo(has.slot);
  const slot = deskFree(); if (!slot) return toast(`All ${DESK_MAX} desks are in use. ${LEADERS[leaderName()].label} d k deletes the shown one.`);
  const d: Desk = { slot, name: clean(f.name || '').replace(/^node$/, '') || String(slot), members: {} }; DESK.scratch.push(d);
  if (DESK.cur) { const r: BoardRect = [f.x, f.y, f.w, f.h]; d.members[f.id] = r; } else deskAdd(d, [f]);
  deskGo(slot);
}

// ---- the recent-places ring (leader w): desks, focus tabs and views, most recent first, as Alt-Tab is. w (or Tab, ↓)
// steps on, W (Shift-Tab, ↑) back, Enter or Space goes, a digit goes to that entry, Esc stays.
const RING_MAX = 12;
const placeNow = (): PlaceKey => VIEW !== 'canvas' ? 'view:' + VIEW : FOCUS.cur ? 'tab:' + FOCUS.cur : typeof deskPlace() === 'string' ? deskPlace() as string : 'desk:' + DESK.cur;
function placeOk(k: PlaceKey): boolean {
  const [t, v] = [k.slice(0, k.indexOf(':')), k.slice(k.indexOf(':') + 1)];
  return t === 'view' ? VIEWS.includes(v as ViewName) : t === 'tab' ? !!S.nodes[v] && FOCUS.tabs.includes(v) : t === 'persp' ? !!PERSP_NAMES[v as PerspName] && v !== 'manual' : t === 'desk' ? v === '0' || (+v === 9 ? attnBad().size > 0 : !!deskAt(+v)) : false;
}
function placeLabel(k: PlaceKey): string {
  const v = k.slice(k.indexOf(':') + 1);
  if (k.startsWith('view:')) return 'view · ' + (VIEW_NAMES[v as ViewName] || v);
  if (k.startsWith('tab:')) { const n = S.nodes[v]; return 'tab · ' + (KIND_GLYPH[n?.kind as NodeKind] || '') + ' ' + (n?.name || v); }
  if (k.startsWith('persp:')) return 'perspective · ' + v;
  return 'desk · ' + (+v === 9 ? '9 attention' : deskName(deskAt(+v)));
}
export function ringRecord(): boolean {
  const k = placeNow(); if (RING.list[0] === k) return false;
  RING.list = [k, ...RING.list.filter(x => x !== k)].slice(0, RING_MAX); return true;
}
function ringNote() { if (S && BOOTED && !ADOPTING && ringRecord()) viewSave(); }
function ringGo(k: PlaceKey) {
  const v = k.slice(k.indexOf(':') + 1);
  if (k.startsWith('view:')) return setView(v as ViewName);
  if (k.startsWith('tab:')) return focusShow(v);
  if (VIEW !== 'canvas') setView('canvas');
  if (FOCUS.cur) focusHide();
  if (k.startsWith('persp:')) { if (perspCur() !== v) perspSet(v as PerspName, true); }
  else if (+v !== DESK.cur || perspCur() !== 'manual') deskGo(+v, true);
  ringNote();
}
function ringOpen() {
  ringNote(); RING.list = RING.list.filter(placeOk);
  if (RING.list.length < 2) return toast('No other place yet: go to a desk, a focus tab or a view first, and leader w comes back here.');
  RING.on = true; RING.sel = 1; ringRender();
}
function ringRender() {
  let box = $('#ring') as HTMLElement | null; if (!RING.on) { box?.remove(); return; }
  if (!box) { box = el('div'); box.id = 'ring'; document.body.append(box); }
  box.replaceChildren(...RING.list.map((k, i) => { const b = el('div', 'rg-item' + (i === RING.sel ? ' sel' : '') + (i === 0 ? ' now' : '')); const n = el('b'); n.textContent = i ? String(i) : '·'; b.append(n, placeLabel(k)); b.onclick = () => { RING.sel = i; ringDone(true); }; return b; }));
}
function ringStep(d: number) { RING.sel = (RING.sel + d + RING.list.length) % RING.list.length; ringRender(); }
function ringDone(go: boolean) { const k = RING.list[RING.sel]; RING.on = false; ringRender(); if (go && k && RING.sel) ringGo(k); }

// ---- the scratch overlay (leader x), as i3's scratchpad: cards kept off every desk and the Board, shown together over
// whatever is on screen, at reading size, and hidden again. Leader m x puts the selected cards in it (again: takes them
// out). The cards keep their places: showing lays them out over the screen, hiding puts them back.
function ovlShow() {
  OVL.ids = OVL.ids.filter(id => S.nodes[id]);
  if (!OVL.ids.length) return toast(`The scratch overlay is empty. ${LEADERS[leaderName()].label} m x sends the selected card there.`);
  if (VIEW !== 'canvas') setView('canvas');
  if (FOCUS.cur) focusHide();
  const c = cam(), a = camArea();
  if (c.z < 0.75) { const cx = c.x + (a.left + a.vw / 2) / c.z, cy = c.y + (a.top + a.vh / 2) / c.z; Object.assign(c, { z: 1, x: cx - (a.left + a.vw / 2), y: cy - (a.top + a.vh / 2) }); applyCam(); }   // reading size
  const ns = OVL.ids.map(id => S.nodes[id]);
  const rs = tileRects(ns.length, a.vw * 0.72 / c.z, a.vh * 0.72 / c.z, c.x + (a.left + a.vw * 0.14) / c.z, c.y + (a.top + a.vh * 0.14) / c.z);
  ns.forEach((n, i) => {
    OVL.saved[n.id] = { x: n.x, y: n.y, w: n.w, h: n.h, in: n.in || null };
    delete n.in; [n.x, n.y, n.w, n.h] = rs[i]; placeAny(n);
    const L = live[n.id]; if (L) { L.el!.classList.add('ovl'); if (L.el!.parentNode === nodesEl) L.el!.style.zIndex = nextZ() as unknown as string; }
  });
  OVL.on = true; document.body.classList.add('ovl-on');
  restack(); renderLinks(); activate(ns[0].id);
}
function ovlPut(id: string) {   // one card back to the place it had before the overlay was shown
  const n = S.nodes[id], s = OVL.saved[id]; delete OVL.saved[id]; live[id]?.el!.classList.remove('ovl');
  if (!n || !s) return;
  Object.assign(n, { x: s.x, y: s.y, w: s.w, h: s.h }); if (s.in && S.nodes[s.in]) n.in = s.in; else delete n.in; placeAny(n);
}
export function ovlHide() {
  if (!OVL.on) return;
  for (const id of Object.keys(OVL.saved)) ovlPut(id);
  OVL.on = false; OVL.saved = {}; document.body.classList.remove('ovl-on');
  restack(); renderLinks();
}
function ovlToggle() { OVL.on ? ovlHide() : ovlShow(); }
function ovlSend() {
  const ns = deskTargets().filter(n => n.kind !== 'frame'); if (!ns.length) return toast('Pick a card first (a folder does not go in the scratch overlay).');
  const out = ns.every(ovlHas);
  if (out) for (const n of ns) { if (OVL.on) ovlPut(n.id); OVL.ids = OVL.ids.filter(id => id !== n.id); }
  else { ovlHide(); for (const n of ns) if (!ovlHas(n)) OVL.ids.push(n.id); pickClear(); }
  if (!OVL.ids.length && OVL.on) { OVL.on = false; document.body.classList.remove('ovl-on'); }
  restack(); renderLinks(); viewSave();
  toast(out ? `${ns.length} card(s) out of the scratch overlay, back where they were.` : `${ns.length} card(s) in the scratch overlay (this device). ${LEADERS[leaderName()].label} x shows and hides it over any desk.`);
}
// What a save writes for the overlay's cards while it is shown: the places they had before.
function ovlNodes(nodes: Record<string, BoardNode>): Record<string, BoardNode> {
  if (!OVL.on) return nodes;
  const out = { ...nodes };
  for (const [id, s] of Object.entries(OVL.saved)) { const n = out[id]; if (!n) continue; const c: BoardNode = { ...n, x: s.x, y: s.y, w: s.w, h: s.h }; if (s.in && out[s.in]) c.in = s.in; else delete c.in; out[id] = c; }
  return out;
}

// ---- the overview (leader g): every desk as a far-zoom drawing (folders as frames, cards as named boxes), the Board first
// and the attention desk last. Arrows move between desks, letters search card names across all of them, Backspace takes
// a letter back, a digit goes to that desk, Enter goes to the selected desk (with a search, to its first match), Esc stays.
/* A card or folder as a desk's overview drawing places it. */
interface DeskItemBox { n: BoardNode; x: number; y: number; w: number; h: number }
const OVW: { on: boolean; sel: number; q: string; slots: number[] } = { on: false, sel: 0, q: '', slots: [] };
function deskItems(slot: number): DeskItemBox[] {
  const board = (n: BoardNode) => { const p = DESK.snap?.pos[n.id]; return p ? { x: p[0], y: p[1], w: p[2], h: p[3] } : { x: n.x, y: n.y, w: n.w, h: n.h }; };
  const all = Object.values(S.nodes).filter(n => n.kind !== 'ghost' && !ovlHas(n));   // the overlay's cards are on no desk
  if (slot === DESK.cur) return all.filter(n => !stashed(n)).map(n => ({ n, x: n.x, y: n.y, w: n.w, h: n.h }));
  if (slot === 0) return all.map(n => ({ n, ...board(n) }));
  let d = slot === 9 ? deskAttention() : deskAt(slot); if (!d) return [];
  if (d.query) { const was = d.members; d = { ...d, members: Object.fromEntries(deskQuery(d.query).map(id => [id, was[id] || null])) }; }   // what entering it would show
  const out: DeskItemBox[] = [], seen = new Set<string>(), ids = Object.keys(d.members).map(id => S.nodes[id]).filter(Boolean).sort((a, b) => depthOf(a) - depthOf(b));
  const vr = slot === 9 ? tileRects(ids.length, 1600, 900, 0, 0) : null;
  ids.forEach((m, i) => {
    const b = board(m), r = vr ? { x: vr[i][0], y: vr[i][1], w: vr[i][2], h: vr[i][3] } : d.members[m.id] ? { x: d.members[m.id]![0], y: d.members[m.id]![1], w: d.members[m.id]![2], h: d.members[m.id]![3] } : b;
    if (!seen.has(m.id)) { out.push({ n: m, ...r }); seen.add(m.id); }
    if (m.kind === 'frame' && !vr) for (const k of descendants(m.id)) if (!seen.has(k.id) && !(k.id in d.members)) { const q = board(k); out.push({ n: k, x: q.x + r.x - b.x, y: q.y + r.y - b.y, w: q.w, h: q.h }); seen.add(k.id); }
  });
  for (const id of S.sticky || []) { const n = S.nodes[id]; if (n && !seen.has(id)) out.push({ n, ...board(n) }); }
  return out;
}
function ovwOpen() {
  if (VIEW !== 'canvas') setView('canvas');
  OVW.slots = [0, ...deskList().map(d => d.slot), ...(attnBad().size ? [9] : [])];
  OVW.on = true; OVW.q = ''; OVW.sel = Math.max(0, OVW.slots.indexOf(DESK.cur)); ovwRender();
}
function ovwClose() { OVW.on = false; $('#overview')?.remove(); }
const ovwMatch = (n: BoardNode) => !!OVW.q && (n.name || '').toLowerCase().includes(OVW.q);
function ovwRender() {
  let box = $('#overview') as HTMLElement | null; if (!box) { box = el('div'); box.id = 'overview'; document.body.append(box); }
  const head = el('div', 'ov-head'); head.textContent = OVW.q ? 'Search: ' + OVW.q : 'Desks: arrows move · letters search · a digit goes there · Enter goes · Esc stays';
  const grid = el('div', 'ov-grid'), PW = 240, PH = 140, bad = attnBad();
  OVW.slots.forEach((slot, i) => {
    const items = deskItems(slot), hits = items.filter(it => ovwMatch(it.n)).length;
    const p = el('div', 'ov-desk' + (i === OVW.sel ? ' sel' : '') + (slot === DESK.cur ? ' cur' : '') + (OVW.q && !hits ? ' miss' : '')); p.dataset.slot = slot as unknown as string;
    const t = el('div', 'ov-title'); const nc = items.filter(it => it.n.kind !== 'frame').length; t.textContent = (slot === 9 ? '9 attention' : deskName(deskAt(slot))) + ' · ' + nc + ' card' + (nc === 1 ? '' : 's') + (OVW.q ? ' · ' + hits + ' match' + (hits === 1 ? '' : 'es') : '');
    const map = el('div', 'ov-map');
    if (items.length) {
      const top = (it: DeskItemBox) => it.y - (it.n.kind === 'frame' ? LABEL_H : 0);
      const x0 = Math.min(...items.map(it => it.x)), y0 = Math.min(...items.map(top)), x1 = Math.max(...items.map(it => it.x + it.w)), y1 = Math.max(...items.map(it => it.y + it.h));
      const k = Math.min(PW / Math.max(1, x1 - x0), PH / Math.max(1, y1 - y0));
      for (const it of items.sort((a, b) => ((b.n.kind === 'frame') as unknown as number) - ((a.n.kind === 'frame') as unknown as number) || depthOf(a.n) - depthOf(b.n))) {
        const b = el('div', 'ov-box' + (it.n.kind === 'frame' ? ' f' : '') + (ovwMatch(it.n) ? ' hit' : '') + (bad.has(it.n.id) ? ' bad' : '') + (isSticky(it.n) ? ' sticky' : ''));
        Object.assign(b.style, { left: Math.round((it.x - x0) * k) + 'px', top: Math.round((top(it) - y0) * k) + 'px', width: Math.max(3, Math.round(it.w * k)) + 'px', height: Math.max(3, Math.round((it.y + it.h - top(it)) * k)) + 'px' });
        if (it.w * k > 40 && it.h * k > 12) b.textContent = it.n.name || ''; b.title = it.n.name || ''; map.append(b);
      }
    }
    p.append(t, map); p.onclick = () => { OVW.sel = i; ovwGo(); }; grid.append(p);
  });
  box.replaceChildren(head, grid);
}
function ovwMove(dx: number, dy: number) {
  const ps = $$('#overview .ov-desk'); if (!ps.length) return;
  const cols = Math.max(1, ps.filter(p => p.offsetTop === ps[0].offsetTop).length);
  OVW.sel = clamp(OVW.sel + dx + dy * cols, 0, ps.length - 1); ovwRender();
}
function ovwType(ch: string) {
  OVW.q += ch.toLowerCase();
  const has = (i: number) => deskItems(OVW.slots[i]).some(it => ovwMatch(it.n));
  if (!has(OVW.sel)) { const j = OVW.slots.findIndex((_, i) => has(i)); if (j >= 0) OVW.sel = j; }
  ovwRender();
}
function ovwGo(slot?: number) {
  if (slot === undefined) slot = OVW.slots[OVW.sel];
  const hit = OVW.q && deskItems(slot).map(it => it.n).find(n => n.kind !== 'frame' && ovwMatch(n)) || null;
  ovwClose();
  if (slot === 9 && !attnBad().size) return toast('Nothing needs a look.');
  if (slot !== DESK.cur) deskGo(slot, !!hit);
  if (hit && S.nodes[hit.id]) jumpNode(S.nodes[hit.id]);
}

cmd('Desk: overview of every desk', () => ovwOpen(), '@overview');
cmd('Desk: recent places (desks, focus tabs, views)', () => ringOpen(), '@ring');
cmd('Desk: the attention desk (cards that need a look)', () => deskGo(9), '@desk.9');
cmd('Attention: next item that needs a look (across desks)', () => attnNext(), '@attn.next');
cmd('Desk: promote the selection to the Board (its place on this desk)', () => deskPromote(), '@desk.promote', () => !!DESK.cur);
cmd('Desk: sticky (the selected cards on every desk) on or off', () => deskSticky(), '@desk.sticky');
cmd('Desk: layout: free, tile, columns (cycles)', () => deskLayout(), '@desk.layout', () => !!DESK.cur);
cmd('Desk: open the active folder as a desk', () => deskOpenFolder(), '@desk.open');
cmd('Scratch overlay: show or hide', () => ovlToggle(), '@overlay');
cmd('Scratch overlay: put the selected cards in (again: take them out)', () => ovlSend(), '@overlay.send');
cmd('Desk: go to…', () => askName('Desk number: 0 Board' + deskList().map(d => '  ·  ' + deskName(d)).join(''), '', v => deskGo(+String(v).trim())));
cmd('Desk: previous', () => KC['desk.prev'](), '@desk.prev');
cmd('Desk: send the selection to…', () => askName('Send to desk number (0 takes it off this desk)', '', v => deskSend(+String(v).trim())));
cmd('Desk: new desk with the selection', () => deskNew(), '@desk.new');
cmd('Desk: query desk: new, or change the shown one\'s query', () => deskQueryAsk(), '@desk.query');
cmd('Desk: rename this desk', () => deskRename(), '@desk.rename', () => !!DESK.cur);
cmd('Desk: pin or unpin this desk', () => deskPin(), '@desk.pin', () => !!DESK.cur);
cmd('Desk: take the selection off this desk', () => deskSend(0), '@desk.off', () => !!DESK.cur);
cmd('Desk: which desks hold the active item', () => deskAlso(), '@desk.which');
cmd('Desk: delete this desk', () => deskDelete(), '@desk.delete', () => !!DESK.cur);
cmd('Desk: revert to its saved state (pinned desks)', () => deskRevert(), '@desk.revert', () => !!DESK.cur);
cmd('Desk: make this its saved state (pinned desks)', () => deskSaveState(), '@desk.keep', () => !!DESK.cur);
// D3: desks for agents and for `wb desk` (which runs these over web.sock in the tab used last)
const deskItemName = (n: BoardNode) => n.kind === 'frame' ? fullPath(n) + '/' : pathOf(n.id);
function deskDescribe(): string {
  const here = deskPlace(), bad = attnBad(), out: string[] = [];
  const line = (d: Desk | null, slot: number) => {
    const ids = d ? Object.keys(d.members).filter(id => S.nodes[id]) : [];
    const what = !d ? `0 Board: every card at its place` : d.smart ? `9 attention: ${ids.length} card(s) that need a look, tiled` : `${deskName(d)}: ${ids.length} item(s)${d.query ? ` matching the query ${d.query}` : ''}, ${deskPinned(d) ? 'pinned in the board' + (d.saved ? ', with a saved state' : '') : 'this device only'}, ${d.layout || 'free'}`;
    const k = slot === 9 ? 0 : [...bad].filter(id => deskHolds(d, S.nodes[id])).length;
    const marks = [slot === here ? 'shown' : '', WIN.others(slot) ? 'shown in another window' : '', k ? k + ' need a look' : ''].filter(Boolean);
    out.push(what + (marks.length ? ` [${marks.join('; ')}]` : ''));
    for (const id of ids) out.push('  ' + deskItemName(S.nodes[id]));
  };
  line(null, 0);
  for (const d of deskList()) line(d, d.slot);
  if (bad.size) line(DESK.cur === 9 ? deskAt(9) : deskAttention(), 9);
  if (typeof here === 'string') out.push(`perspective ${here.slice(6)}: shown (the Board is kept as made)`);
  if (S.sticky?.length) out.push('sticky on every desk: ' + S.sticky.filter(id => S.nodes[id]).map(id => deskItemName(S.nodes[id])).join(', '));
  return out.join('\n');
}
const deskArg = (v: unknown): number => { const k = typeof v === 'number' ? v : /^\s*\d\s*$/.test(String(v ?? '')) ? +(v as string) : NaN; if (!(Number.isInteger(k) && k >= 0 && k <= 9)) throw new Error('desk must be a digit 0-9 (0 is the Board, 9 the attention desk)'); return k; };
AGENT_TOOLS.push(
  { name: 'list_desks', description: 'List the desks (§10.8): 0 the Board, 1-8 named arrangements of some cards, 9 the cards that need a look. Each line gives the desk, its item count, pinned or this device only, its layout (free, tile, columns), and whether it is shown; the item paths follow, indented.', inputSchema: { type: 'object', properties: {} },
    run: () => deskDescribe() },
  { name: 'go_to_desk', description: 'Show a desk in the user\'s view: 0 the Board, 1-8 a desk (an unused number makes an empty one on this device), 9 the cards that need a look.', inputSchema: { type: 'object', properties: { desk: { type: 'integer', minimum: 0, maximum: 9 } }, required: ['desk'] },
    run: ({ desk }: { desk?: unknown }) => { const k = deskArg(desk); if (k === 9 && !attnBad().size) throw new Error('nothing needs a look: desk 9 is empty'); if (k !== deskPlace()) deskGo(k, true); return 'showing desk ' + (k === 9 ? '9 attention' : deskName(deskAt(k))); } },
  { name: 'query_desk', description: 'Make a query desk, or change one\'s query: its cards are the ones the query matches, found again each time it is shown. Words must all match; -word negates; commas give alternatives: tag:T kind:K (page, shell, agent, folder, artifact, web, sketch, image, ref) host:H (local is the serving daemon) board:/PATH state:S (bad: needs a look; or a session state such as running, waiting_permission, done) name:TEXT, a bare word is name:. desk: 1-8 (default: the shown query desk, else a free number). An empty query makes it a plain desk. The desk is then shown.', inputSchema: { type: 'object', properties: { query: { type: 'string' }, desk: { type: 'integer', minimum: 1, maximum: 8 } }, required: ['query'] },
    run: ({ query, desk }: { query?: unknown; desk?: unknown }) => {
      const k = desk === undefined || desk === null ? (deskAt(DESK.cur)?.query ? DESK.cur : deskFree()) : deskArg(desk);
      if (!k) throw new Error('every desk 1-8 is in use');
      if (k === 9) throw new Error('desk 9 is the attention desk: its query is fixed');
      const err = String(query ?? '').trim() && deskQueryParse(String(query)); if (typeof err === 'string') throw new Error(err);
      return deskQuerySet(k, String(query ?? '').trim());
    } },
  { name: 'send_to_desk', description: 'Put cards or folders on desk 1-8 at the places they have now; desk 0 takes them off the shown desk. items are node or folder paths (default: the user\'s selection). From a desk they move, unless keep; follow then shows that desk.', inputSchema: { type: 'object', properties: { desk: { type: 'integer', minimum: 0, maximum: 9 }, items: { type: 'array', items: { type: 'string' } }, keep: { type: 'boolean' }, follow: { type: 'boolean' } }, required: ['desk'] },
    run: ({ desk, items, keep, follow }: { desk?: unknown; items?: unknown; keep?: unknown; follow?: unknown }) => {
      const k = deskArg(desk), ns = Array.isArray(items) && items.length ? items.map(p => { const n = findNode(p) || findFolder(p); if (!n) throw new Error('nothing at ' + p); return n; }) : deskTargets();
      if (k === 9) throw new Error('desk 9 holds the cards that need a look: nothing can be sent there');
      if (!ns.length) throw new Error('no items given and nothing selected');
      if (k && k === DESK.cur) throw new Error('desk ' + k + ' is the one shown: the items are on it');
      if (!k && (!DESK.cur || keep)) throw new Error('every item is on the Board already: desk 0 takes items off the shown desk');
      return deskSend(k, { items: ns, keep: !!keep, follow: !!follow });
    } },
);

// ---- i3-style neighbours: focus moves to the nearest sibling in a direction; swapping exchanges places or order
/* A direction as the vi keys name it: h left, j down, k up, l right. */
type CardNavDir = 'h' | 'j' | 'k' | 'l';
function siblingsOf(n: BoardNode): BoardNode[] { return Object.values(S.nodes).filter(m => m !== n && (m.in || null) === (n.in || null) && !stashed(m)); }
function neighbour(n: BoardNode | null | undefined, dir: CardNavDir): BoardNode | null {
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
function focusMove(dir: CardNavDir) {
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
function swapWith(dir: CardNavDir) {
  const n = activeId && S.nodes[activeId]; if (!n) return; const m = neighbour(n, dir); if (!m) return;
  layoutSnap('swap'); settle();
  const f = n.in && S.nodes[n.in] as FrameNode;
  if (f && ['pack', 'tile'].includes(f.mode)) { renumber(f); [n.order, m.order] = [m.order, n.order]; relayout(f); }
  else { const a = { x: n.x, y: n.y }, b = { x: m.x, y: m.y }; moveTree(n, b.x - n.x, b.y - n.y); moveTree(m, a.x - m.x, a.y - m.y); if (f) relayout(f); }
  renderLinks(); renderTree(); dirty();
}

// ---- the optimiser: group by links, spawns, pipes, arrows and shared tags; lay each group out in flow order; pack the groups
const SNAP = 24;
/* optimise with its recursion depth (undefined before the first run; SEP reads it). */
type OptimiseFn = typeof optimise & { depth: number };
function optimise(f: FrameNode | null) {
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

// ---- leader key (Ctrl-Space) with a which-key popup. Its keymap is MAPS.leader in web/keys.ts (DESIGN §6.4).
const LEADER: { on: boolean; pass: boolean; target: HTMLElement | null; prefix: string | null } = { on: false, pass: false, target: null, prefix: null };
const LEADERS: Record<LeaderName, { label: string; key: string }> = { 'C-SPC': { label: 'Ctrl-Space', key: 'C-SPC' }, 'C-M-SPC': { label: 'Ctrl-Alt-Space', key: 'C-M-SPC' }, 'F1': { label: 'F1', key: '<f1>' } };
function leaderName(): LeaderName { return S?.leader && LEADERS[S.leader] ? S.leader : 'C-SPC'; }
export const leaderKeyName = () => LEADERS[leaderName()].key;
function isLeader(e: KeyboardEvent): boolean { return WBKeys.keyName(e) === leaderKeyName(); }
function setLeader(k: LeaderName) { if (!LEADERS[k]) return; S.leader = k; dirty(); keysToFrames(); if (FR.Ed) { FR.Ed.setLeaderKey(leaderKeyName()); frLeaderBind(); } toast('Leader key: ' + LEADERS[k].label + ' (press it twice to send it to the terminal or editor).'); }
// Open artifacts watch for the leader themselves (bridge.js); tell them when it changes.
function keysToFrames() { for (const L of Object.values(live)) if (L?.port) try { L.port.postMessage({ t: 'keys', keys: { leader: leaderKeyName() } }); } catch {} }
function folderMode(m: FrameMode, cascade?: boolean) { const n = activeId && S.nodes[activeId]; const f = n && (n.kind === 'frame' ? n : n.in && S.nodes[n.in] as FrameNode); if (f) cascade ? setModeCascade(f, m) : setMode(f, m); else toast('Pick a folder or something inside one.'); }
function toggleFullscreen() { const no = () => toast('Fullscreen is not available here.'); try { (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen())?.catch(no); } catch { no(); } }   // it rejects without a user gesture, or in a frame that does not allow it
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
function leaderKey(k: string, e: KeyboardEvent) {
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
const activeFolderOf = (): FrameNode | null => { const n = activeNode(); return n && (n.kind === 'frame' ? n : n.in && S.nodes[n.in] as FrameNode) || null; };
function panBy(fx: number, fy: number) { const c = cam(); animateTo({ z: c.z, x: c.x + fx * VW() / 3 / c.z, y: c.y + fy * VH() / 3 / c.z }); }

// ---- hints (f on the board, leader ; from anywhere): a label on every card on screen and on the selected card's
// buttons; typing a label picks it, as Vimium and avy do. Mode pipe picks the target of a new pipe instead.
/* A hint label on a card or a button (label and el are set once every spot is found). */
interface HintItem { x: number; y: number; node?: BoardNode; button?: HTMLButtonElement; label: string; el: HTMLElement }
const HINTS: { on: boolean; typed: string; items: HintItem[]; mode: 'pick' | 'pipe'; from: string | null } = { on: false, typed: '', items: [], mode: 'pick', from: null };
const HINT_KEYS = 'fjdkslaghrueiwoqptyzxcvbnm';
function hintLabels(n: number): string[] { const A = [...HINT_KEYS]; if (n <= A.length) return A.slice(0, n); const out: string[] = []; for (const a of A) for (const b of A) { if (out.length === n) return out; out.push(a + b); } return out; }
function hintsOpen(mode: 'pick' | 'pipe' = 'pick', from: string | null = null) {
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
function hintsClose() { HINTS.on = false; HINTS.items = []; $('#hints')?.remove(); }
function hintsType(k: string) {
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
    palSel = Math.max(0, palItems.findIndex(x => x.l === del.l)); $$('#pal-list .pi').forEach((x, j) => x.classList.toggle('sel', j === palSel));
  } };
  items.push(del);
  return items;
}
function cardActions() {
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
window.addEventListener('keydown', e => { if (!e.defaultPrevented && (e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey))) MENUKEY.t = e.timeStamp; });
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
    pointers.clear(); pinch = null; viewport.classList.remove('panning'); GLIDE.ok = false;
  }
  if (n) activate(n.id);
  if (tg?.shape) { selShape = tg.shape.id; renderShapes(); }
  openPicker(title, items, at);
}, true);
// ---- arrange (m on the board): h j k l move the selected card by a grid step (in a pack or tile folder, by one place),
// H J K L resize it; Enter keeps it, Esc puts it back. One undo step.
const ARR: { on: boolean; id: string | null } = { on: false, id: null };
function arrangeOpen() {
  const n = activeNode(); if (!n) return toast('Select a card first: h j k l, or f for hints.');
  layoutSnap('arrange ' + n.name); ARR.on = true; ARR.id = n.id; live[n.id]?.el!.classList.add('arranging');
  toast('Arrange ' + n.name + ': h j k l move · H J K L resize · Enter keeps it · Esc puts it back', 5000);
}
function arrangeMove(dx: number, dy: number) {
  const n = S.nodes[ARR.id!]; if (!n) return arrangeDone(true);
  const f = n.in && S.nodes[n.in] as FrameNode;
  if (f && ['pack', 'tile', 'stack'].includes(f.mode)) { renumber(f); n.order! += (dx || dy) * 1.5; renumber(f); relayout(f); }
  else moveTree(n, dx * SNAP, dy * SNAP);
  renderLinks();
}
function arrangeSize(dw: number, dh: number) {
  const n = S.nodes[ARR.id!]; if (!n) return arrangeDone(true);
  if (n.kind === 'frame') return toast('Folders take their size from their cards and their mode; drag the corner, or ⊞ for a tiled folder.');
  n.w = Math.max(200, n.w + dw * SNAP); n.h = Math.max(110, n.h + dh * SNAP); nodeResized(n); renderLinks();
}
function arrangeDone(cancel: boolean) {
  const n = S.nodes[ARR.id!]; ARR.on = false; ARR.id = null; if (!n) return;
  live[n.id]?.el!.classList.remove('arranging');
  if (cancel) { layoutUndo(); return; }
  const f = n.in && S.nodes[n.in] as FrameNode || null;
  if (!f || (f.mode || 'free') === 'free') adopt(n, f, { x: n.x + n.w / 2, y: n.y + 8 }, true); else { restack(); renderLinks(); dirty(); }
}
// ---- graph keys: h j k l move the selection to the nearest node that way, Enter takes the card's first action
function graphMove(dir: CardNavDir) {
  if (!G.N.size) return;
  const cur = G.sel && G.pos.get(G.sel);
  const from = cur || { x: G.cam.x, y: G.cam.y };
  let best: string | null = null, bd = Infinity;
  for (const [id, p] of G.pos) {
    if (id === G.sel) continue;
    const dx = p.x - from.x, dy = p.y - from.y;
    const ok = !cur || (dir === 'l' ? dx > 0 && Math.abs(dy) <= Math.abs(dx) * 1.2 : dir === 'h' ? dx < 0 && Math.abs(dy) <= Math.abs(dx) * 1.2 : dir === 'j' ? dy > 0 && Math.abs(dx) <= Math.abs(dy) * 1.2 : dy < 0 && Math.abs(dx) <= Math.abs(dy) * 1.2);
    if (!ok) continue;
    const d = Math.hypot(dx, dy); if (d < bd) { bd = d; best = id; }
  }
  if (best) { graphSelect(best); graphCenter(best); }
}
function graphOpen() { const b = G.sel && $('#g-card .ex-btns button') as HTMLButtonElement | null; if (b) b.click(); }

// The commands the keymaps of web/keys.ts name. A command returns false when it did nothing, so the browser keeps the key.
/* A command: the key event, the key's name, and 'leader' when the leader ran it. */
export type KeyCmdFn = (e?: KeyboardEvent, k?: string, via?: string) => unknown;
const KC: Record<string, KeyCmdFn> = {
  ...PDF_KC,
  'palette.open': () => { PICK = null; openPalette(''); },
  'palette.commands': () => { PICK = null; openPalette('>'); },
  'dock.toggle': () => toggleDockTerm(),
  'pane.wider': () => { toggleSide(true); setPaneW((S.paneW || PANE_W) + 80, true); },
  'pane.narrower': () => { toggleSide(true); setPaneW((S.paneW || PANE_W) - 80, true); },
  'tree.toggle': () => toggleTree(),
  ...Object.fromEntries(VIEWS.map(v => ['view.' + v, () => setView(v)])),
  'agents.next': () => meshMove(1), 'agents.prev': () => meshMove(-1), 'agents.enter': () => meshEnter(), 'agents.back': () => meshBack(),
  'agents.source': () => $('#mesh-detail .mesh-switch')?.click(),
  'agents.group': () => meshByTask.click(),
  ...Object.fromEntries([0, 1, 2, 3, 4, 5, 6, 7, 8, 9].flatMap(i => [['desk.' + i, () => deskGo(i)], ['desk.send.' + i, () => deskSend(i)],
    ['desk.follow.' + i, () => deskSend(i, { follow: true })], ['desk.also.' + i, () => deskSend(i, { keep: true })]])),
  'desk.prev': () => deskBack(), 'desk.new': () => deskNew(), 'desk.query': () => deskQueryAsk(), 'desk.rename': () => deskRename(), 'desk.pin': () => deskPin(),
  'desk.off': () => deskSend(0), 'desk.which': () => deskAlso(), 'desk.delete': () => deskDelete(),
  'desk.promote': () => deskPromote(), 'desk.sticky': () => deskSticky(), 'desk.layout': () => deskLayout(), 'desk.open': () => deskOpenFolder(), 'desk.revert': () => deskRevert(), 'desk.keep': () => deskSaveState(),
  'attn.next': () => attnNext(), overlay: () => ovlToggle(), 'overlay.send': () => ovlSend(),
  overview: (e, k, via) => { if (via === 'leader') leaveCard(LEADER.target); ovwOpen(); }, 'overview.close': () => ovwClose(), 'overview.go': () => ovwGo(),
  'overview.left': () => ovwMove(-1, 0), 'overview.right': () => ovwMove(1, 0), 'overview.up': () => ovwMove(0, -1), 'overview.down': () => ovwMove(0, 1),
  'overview.letter': (e, k) => ovwType(k!), 'overview.back': () => { OVW.q = OVW.q.slice(0, -1); ovwRender(); },
  ...Object.fromEntries([0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map(i => ['overview.' + i, () => ovwGo(i)])),
  ring: (e, k, via) => { if (via === 'leader') leaveCard(LEADER.target); ringOpen(); }, 'ring.next': () => ringStep(1), 'ring.prev': () => ringStep(-1),
  'ring.go': () => ringDone(true), 'ring.close': () => ringDone(false), ...Object.fromEntries([1, 2, 3, 4, 5, 6, 7, 8, 9].map(i => ['ring.' + i, () => { if (i < RING.list.length) { RING.sel = i; ringDone(true); } }])),
  'ws.last': () => wsToggleLast(),
  esc: () => { if (VIEW === 'graph' && G.sel) graphSelect(null); else if (tool !== 'select') setTool('select'); else if (PICKED.size) pickClear(); else if (OVL.on) ovlHide(); else if (FOCUS.cur) focusHide(); else if (WS.cur) wsLeave(); else if (TAG_FILTER) tagFilter(''); else return false; },
  help: () => { $('#help')!.hidden = false; },
  'overlay.close': () => closeOverlays(),
  // canvas
  ...Object.fromEntries(([['left', 'h'], ['down', 'j'], ['up', 'k'], ['right', 'l']] as [string, CardNavDir][]).flatMap(([d, k]) => [['card.' + d, () => focusMove(k)], ['card.swap' + d[0].toUpperCase() + d.slice(1), () => swapWith(k)],
    ['graph.' + d, () => graphMove(k)], ['arrange.' + d, () => arrangeMove(({ h: -1, l: 1 } as Partial<Record<CardNavDir, number>>)[k] || 0, ({ k: -1, j: 1 } as Partial<Record<CardNavDir, number>>)[k] || 0)]])),
  'arrange.narrower': () => arrangeSize(-1, 0), 'arrange.wider': () => arrangeSize(1, 0), 'arrange.shorter': () => arrangeSize(0, -1), 'arrange.taller': () => arrangeSize(0, 1),
  'arrange.done': () => arrangeDone(false), 'arrange.cancel': () => arrangeDone(true), arrange: () => arrangeOpen(),
  hints: (e, k, via) => { if (via === 'leader') leaveCard(LEADER.target); hintsOpen('pick'); },
  'hints.letter': (e, k) => hintsType(k!), 'hints.back': () => { HINTS.typed = HINTS.typed.slice(0, -1); for (const it of HINTS.items) it.el.hidden = !it.label.startsWith(HINTS.typed); }, 'hints.cancel': () => hintsClose(),
  // the browser keeps these keys: its copy, cut and paste events reach the board's handlers (F-A32)
  'clip.copy': () => false, 'clip.cut': () => false, 'clip.paste': () => false,
  'card.actions': () => cardActions(), 'graph.actions': () => cardActions(), 'graph.open': () => graphOpen(),
  'card.enter': () => { const n = activeNode(); if (!n) return false; n.kind === 'frame' ? wsEnter(n) : typeInto(n); },
  'card.tab': () => { const n = activeNode(); if (!n) return false; focusOpen(n); },
  'fold.toggle': (e, k, via) => { if (FOCUS.cur && via !== 'leader') return false; foldToggle(); },
  'fold.cycle': (e, k, via) => { if (FOCUS.cur && via !== 'leader') return false; foldCycle(); },
  'pan.left': () => panBy(-1, 0), 'pan.right': () => panBy(1, 0), 'pan.up': () => panBy(0, -1), 'pan.down': () => panBy(0, 1),
  'zoom.in': () => zoomAt(VW() / 2, VH() / 2, 1.25), 'zoom.out': () => zoomAt(VW() / 2, VH() / 2, 0.8),
  'zoom.card': () => { const n = activeNode(); if (!n) return toast('Select a card first: h j k l, or f for hints.'); jumpNode(n, 1); },
  fit: () => fitAll(),
  'camera.back': () => cameraHistory(camBack, camFwd),
  'camera.forward': () => cameraHistory(camFwd, camBack),
  compact: () => compact(PICKED.size ? 'selection' : 'all'),
  'optimise.board': () => optimise(null),
  'optimise.folder': () => { const f = activeFolderOf(); f ? optimise(f) : toast('Pick a folder or something inside one.'); },
  tag: () => tagPrompt(activeNode()),
  'selection.remove': () => { if (PICKED.size || SEL.strokes.size || SEL.shapes.size) removeSelection(); else if (selShape) removeShape(selShape); else return false; },
  'undo.layout': () => { if (!(LAYOUT_UNDO || REMOVE_UNDO)) return false; LAYOUT_UNDO ? layoutUndo() : removeUndo(); },
  'pan.hold': () => { space = true; return false; },
  ...Object.fromEntries(['select', 'rect', 'diamond', 'ellipse', 'arrow', 'area', 'pen', 'text', 'erase'].map(t => ['tool.' + t, () => setTool(t)])),
  // leader
  up: () => FOCUS.cur ? focusHide() : wsLeave(),
  'tab.close': () => FOCUS.cur && focusClose(FOCUS.cur), 'tab.next': () => focusCycle(1), 'tab.prev': () => focusCycle(-1),
  ...Object.fromEntries((['free', 'pack', 'tile', 'stack'] as FrameMode[]).flatMap(m => [['folder.' + m, () => folderMode(m)], ['folder.' + m + '*', () => folderMode(m, true)]])),
  address: () => askName('Address (board:/path · fs:@host/dir · note:Title#Heading · tag:x · journal:2026/10/10 · link:Page)', currentAddr(), v => goAddr(v)),
  fullscreen: () => toggleFullscreen(),
  leave: () => leaveCard(LEADER.target),
  cancel: () => {},
  ...Object.fromEntries((['manual', 'process', 'fs', 'tag', 'journal', 'link'] as PerspName[]).map(p => ['persp.' + p, () => perspSet(p)])),
};
{ const missing = [...WBKeys.commands()].filter(c => !KC[c]); if (missing.length) console.error('keys: bound but not defined: ' + missing.join(', ')); }

// ---- K4 (§10.9): the board's keymaps are Edwin keymaps. When the frame runtime boots (Ed.hooks.beforeUserInit, so before
// the user's init.scm), every keymap of web/keys.ts becomes an Edwin keymap named wb-NAME-map (wb-canvas-map, wb-global-map,
// wb-leader-map, wb-leader-d-map …) and every board command a Scheme command wb-COMMAND (wb-hints, wb-desk-3, wb-card-left
// …) that runs it; the leader is a prefix key of global-map bound to wb-leader-map, so describe-key, where-is and
// describe-bindings know the board's keys from inside a page. The rows stay the board's data: a define-key on one of these
// keymaps (in ~/.config/edwin/init.scm, or evaluated in a page later) changes the board's binding, its which-key and the
// palette's labels at once. A binding to a wb- keymap is a prefix (under the leader only, as the board walks keys); one to
// any other Scheme command runs that command in the frame runtime. The checker runs over the result and says what breaks.
// Without the frame runtime (no edwind) the rows are the keys, as before.
class WbKeyStore extends Map<string, unknown> {
  owner = '';
  set(k: string, v: unknown) { super.set(k, v); if (this.owner) kmChanged(this.owner); return this; }
  delete(k: string) { const r = super.delete(k); if (this.owner) kmChanged(this.owner); return r; }
  clear() { super.clear(); if (this.owner) kmChanged(this.owner); }
}
const KM4 = { obj: new Map<string, EdwinKeymap>(), name: new Map<EdwinKeymap, string>(), cmdOf: new Map<unknown, string>(), sym: new Map<string, string>(),
  ext: new Map<string, unknown>(), dirty: new Set<string>(), t: 0, leader: '', leaderWas: undefined as unknown, made: 0 };
const kmEdName = (map: string) => 'wb-' + map + '-map', kmCmdName = (cmd: string) => 'wb-' + cmd.replace(/\./g, '-');
export function frKeymaps() {
  const Ed = FR.Ed!, L = FR.L!, rowOf = new Map<string, WBKeyRow>();
  for (const rows of Object.values(WBKeys.MAPS)) for (const r of rows) if (!rowOf.has(r[1])) rowOf.set(r[1], r);
  for (const c of [...new Set([...Object.keys(KC), ...WBKeys.commands()])].sort()) {
    const what = rowOf.get(c)?.[2] || c;
    const fn = L.CMD(kmCmdName(c), '', '', what[0].toUpperCase() + what.slice(1) + ` (the board's ${c}).`, () => { kmRun(c); return false; });
    KM4.cmdOf.set(fn, c); KM4.sym.set(kmCmdName(c), c);
  }
  for (const name of Object.keys(WBKeys.MAPS)) kmMake(name);
  for (const [name, km] of KM4.obj) for (const r of WBKeys.MAPS[name]) km.map.set(r[0], r[1][0] === '>' ? KM4.obj.get(r[1].slice(1)) : L.intern(kmCmdName(r[1])));
  for (const km of KM4.obj.values()) (km.map as WbKeyStore).owner = KM4.name.get(km)!;
  frLeaderBind();
  L.call('provide', [L.intern('wb-keys')]);   // (when (featurep 'wb-keys) (define-key wb-canvas-map "g" 'wb-hints)): init.scm runs in edwind and Edwin on the desktop too
}
function kmMake(name: string): EdwinKeymap {
  const km = new FR.Ed!.Keymap(kmEdName(name)); km.map = new WbKeyStore();
  KM4.obj.set(name, km); KM4.name.set(km, name); FR.L!.set(kmEdName(name), km); return km;
}
// The leader of the board is a prefix in Edwin's global map; picking another leader moves it there and gives the old key back.
function frLeaderBind() {
  const L = FR.L, lm = KM4.obj.get('leader'); if (!L || !lm) return;
  const g = L.get('global-map') as EdwinKeymap | undefined; if (!g?.map) return;
  if (KM4.leader) { if (KM4.leaderWas === undefined) g.map.delete(KM4.leader); else g.map.set(KM4.leader, KM4.leaderWas); }
  KM4.leader = leaderKeyName(); KM4.leaderWas = g.map.get(KM4.leader); g.map.set(KM4.leader, lm);
}
// A board command run from Edwin (M-x wb-hints, or a key a user bound to it): as the leader runs it, from the card that has the keys.
function kmRun(c: string) {
  setTimeout(() => {
    if (c.startsWith('edwin:')) return kmRunEdwin(c);
    if (c[0] === '>') return leaderOpen(c.slice(1));
    LEADER.target = document.activeElement as HTMLElement | null; KC[c]?.(undefined, undefined, 'leader');
  });
}
function kmRunEdwin(c: string) {
  const Ed = FR.Ed, L = FR.L, def = KM4.ext.get(c); if (!Ed || !L) return;
  try { if (L.Sym && def instanceof L.Sym) Ed.feedKey('<cmd:' + def.name + '>'); else L.call('call-interactively', [def]); }
  catch (e) { toast('Edwin: ' + (e?.message || e)); }
}
function kmChanged(name: string) { KM4.dirty.add(name); if (!KM4.t) KM4.t = setTimeout(kmFlush) as unknown as number; }
// What a binding in an Edwin keymap is on the board: a board command, a prefix ('>' and the keymap), or 'edwin:NAME'.
function kmCmd(def: unknown, from: string): string | null {
  const Ed = FR.Ed!, L = FR.L!;
  if (def instanceof Ed.Keymap) {
    if (KM4.name.has(def)) return '>' + KM4.name.get(def);
    if (!from.startsWith('leader')) return null;   // the board walks a sequence of keys only after the leader
    const name = 'leader-edwin-' + (++KM4.made), store = new WbKeyStore();   // a prefix define-key made under the leader ("y a")
    for (const [k, v] of def.map) store.set(k, v);
    def.map = store; KM4.obj.set(name, def); KM4.name.set(def, name); WBKeys.MAPS[name] = []; KM4.dirty.add(name); store.owner = name;
    return '>' + name;
  }
  if (def instanceof L.Sym) {
    if (KM4.sym.has(def.name)) return KM4.sym.get(def.name)!;
    let v: unknown; try { v = L.get(def.name); } catch {}
    if (v instanceof Ed.Keymap) return kmCmd(v, from);
    KM4.ext.set('edwin:' + def.name, def); return 'edwin:' + def.name;
  }
  if (KM4.cmdOf.has(def)) return KM4.cmdOf.get(def)!;
  if (def === undefined || def === null || def === false) return null;
  let nm = ''; try { nm = L.cmdName(def); } catch {}
  const key = 'edwin:' + (nm && !/[\s#<]/.test(nm) ? nm : 'lambda-' + (KM4.ext.size + 1));
  KM4.ext.set(key, def); return key;
}
function kmFlush() {
  KM4.t = 0; if (!FR.Ed) return;
  const label = new Map<string, WBKeyRow>(); for (const rows of Object.values(WBKeys.MAPS)) for (const r of rows) if (!label.has(r[1])) label.set(r[1], r);
  for (const name of [...KM4.dirty]) {
    KM4.dirty.delete(name);
    const km = KM4.obj.get(name); if (!km) continue;
    const was = new Map(WBKeys.MAPS[name].map(r => [r[0], r])), rows: WBKeyRow[] = [];
    for (const [key, def] of km.map) {
      const cmd = kmCmd(def, name); if (!cmd) { FR.Ed.message(`${kmEdName(name)}: ${key} is not a board command or a wb- keymap; the board ignores it`); continue; }
      const old = was.get(key), like = label.get(cmd);
      rows.push(old && old[1] === cmd ? old : [key, cmd, like ? like[2] : cmd[0] === '>' ? 'prefix' : 'Edwin: ' + cmd.slice(6)]);
    }
    WBKeys.MAPS[name] = rows;
  }
  for (const [c, def] of KM4.ext) if (!KC[c]) KC[c] = () => kmRun(c);
  WBKeys.reindex();
  const r = WBKeys.check({ commands: new Set(Object.keys(KC)) });
  if (r.errors.length) { console.warn('keys after define-key:', r.errors); FR.Ed.message(`Board keys: ${r.errors[0]}${r.errors.length > 1 ? ` (and ${r.errors.length - 1} more; see the console)` : ''}`); }
  if (LEADER.on) leaderOpen(LEADER.prefix || undefined);
}
cmd('Workspace: enter the active folder', () => { const n = (activeId && S.nodes[activeId]) as BoardNode | null; if (n?.kind === 'frame') wsEnter(n); else toast('Pick a folder first.'); }, '@card.enter');
cmd('Workspace: step out', () => wsLeave(), '@esc', () => !!WS.cur);
cmd('Workspace: switch…', () => { const list = wsTop(); askName('Workspace number: ' + list.map((f, i) => (i + 1) + ' ' + f.name).join('  ·  '), '', v => wsGo(+String(v).trim())); });
cmd('Workspace: last', () => wsToggleLast(), '@ws.last');
cmd('Focus: open the active node as a tab', () => { const n = activeId && S.nodes[activeId]; if (n) focusOpen(n); else toast('Pick a node first.'); }, '@card.tab');
cmd('Type into the active node', () => { const n = activeId && S.nodes[activeId]; if (n && n.kind !== 'frame') typeInto(n); else toast('Pick a node first.'); }, '@card.enter');
cmd('Focus: back to the canvas', () => focusHide(), '@esc', () => !!FOCUS.cur);
cmd('Focus: close this tab', () => focusClose(FOCUS.cur), '@tab.close', () => !!FOCUS.cur);
cmd('Focus: next tab', () => focusCycle(1), '@tab.next', () => FOCUS.tabs.length > 1);
cmd('Layout: optimise the board', onCanvas(() => optimise(null)), '@optimise.board');
cmd('Folder: next tile aspect ratio (⊞ again on a tiled folder)', onCanvas(() => { const n = activeId && S.nodes[activeId]; const f = n && (n.kind === 'frame' ? n : n.in && S.nodes[n.in] as FrameNode); f ? tileAspectCycle(f) : toast('Pick a folder or something inside one.'); }));
cmd('Layout: optimise the active folder', onCanvas(() => KC['optimise.folder']()), '@optimise.folder');
cmd('Fullscreen (browser)', () => toggleFullscreen(), '@fullscreen');
cmd('Leader key: which-key list', () => leaderOpen(), 'Ctrl-Space');
cmd('Hints: label the cards and buttons on screen, type one to pick it', () => KC.hints(), '@hints');
cmd('Card: actions of the selected card…', () => cardActions(), '@card.actions', () => !!activeNode());
cmd('Card: arrange it with the keys (move, resize)', onCanvas(() => arrangeOpen()), '@arrange', () => !!activeNode());
cmd('Zoom in', onCanvas(() => KC['zoom.in']()), '@zoom.in');
cmd('Zoom out', onCanvas(() => KC['zoom.out']()), '@zoom.out');
cmd('Zoom to the selected card', onCanvas(() => KC['zoom.card']()), '@zoom.card', () => !!activeNode());
for (const k of Object.keys(LEADERS) as LeaderName[]) cmd('Leader key: use ' + LEADERS[k].label, () => setLeader(k), '', () => leaderName() !== k);
// ---- packages: a folded folder is just its tab (user, 10:00). Tab folds and unfolds; Shift-Tab folds the siblings for focus, then unfolds all
const PKG = { w: 180, h: 10 };
function packFold(f: FrameNode | null | undefined, quiet = true) { if (!f || f.kind !== 'frame') return; if (f.mode !== 'stack') setMode(f, 'stack', true); f.packed = true; relayout(f); placeFrame(f); renderDeck(f); if (!quiet) toast(`${f.name} packaged. Tab opens it.`); }
function unfold(f: FrameNode | null | undefined) { if (!f || f.kind !== 'frame' || f.mode !== 'stack') return; setMode(f, f.prevMode && f.prevMode !== 'stack' ? f.prevMode : 'free', true); }
function foldTarget(): FrameNode | null { const n = activeId && S.nodes[activeId]; if (!n) return null; return n.kind === 'frame' ? n : (n.in && S.nodes[n.in] as FrameNode) || null; }
function foldToggle() {
  const f = foldTarget(); if (!f) { toast('Pick a folder, or something inside one, then Tab.'); return; }
  layoutSnap('fold ' + f.name);
  if (f.mode === 'stack') { unfold(f); activate(f.id); jumpNode(f, Math.max(cam().z, 0.5)); } else { packFold(f); activate(f.id); }
  restack(); renderTree(); renderLinks(); dirty();
}
function foldCycle() {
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
cmd('Fold: package the active folder / unfold it', onCanvas(() => foldToggle()), '@fold.toggle');
cmd('Layout: push apart everything that overlaps', onCanvas(() => { layoutSnap('push apart'); settle(); const n = separateAll(); restack(); renderLinks(); renderTree(); dirty(); toast(n ? 'Pushed overlapping items apart. Ctrl-Z undoes.' : 'Nothing overlaps.'); }));
cmd('Layout: keep a boundary between items (no overlap)', () => { S.noOverlap = S.noOverlap === false ? true : false; dirty(); toast(S.noOverlap === false ? 'Items may overlap again.' : 'Items keep a boundary: the others move aside on drop, resize, unfold and new items.'); if (S.noOverlap !== false) { SEP.keep = null; for (const f of frameList()) if (!f.in) relayout(f); separate(null, null); restack(); renderLinks(); dirty(); } }, '', null);
cmd('Fold: package the other folders on this level (focus) / unfold all', onCanvas(() => foldCycle()), '@fold.cycle');

// ------------------------------------------------------------------ hosts, perspectives, cascading folder modes
// ---- hosts: a folder may carry a host {name, url, token}. Everything inside it that needs a process (shell, file
// listing) runs on that host's daemon; folders without a host use the daemon that served the page. One page, one board,
// several daemons. Sampling always goes through the serving daemon (one API key, in its environment).
let HOSTLIST: Host[] = [];           // known hosts; empty since wb-web serves no /api/hosts (multi-host is a non-goal)
export const HOSTCONN: Record<string, HostConn & { rpc?: Rpc }> = {};         // url -> { rpc, down, since }
const hostKey = (h: Host | null | undefined): string => h ? h.url : '';
function hostRes(h: Partial<Host> | null | undefined): Host | null {        // a folder's host record resolved against hosts.json (the file wins on name; a typed URL stands alone)
  if (!h) return null;
  const known = HOSTLIST.find(x => x.name === h.name) || HOSTLIST.find(x => h.url && x.url === h.url);
  if (known) return known;
  if (!h.url) return null;
  return { name: h.name || h.url.replace(/^https?:\/\//, '').split(/[/:]/)[0], url: h.url.replace(/\/$/, ''), token: h.token || '' };
}
export function hostOf(n: BoardNode | null | undefined): Host | null { for (let cur: BoardNode | '' | null | undefined = n, g = 0; cur && g++ < 40; cur = cur.in && S.nodes[cur.in]) if (cur.kind === 'frame' && cur.host) return hostRes(cur.host); return null; }
export function hostByUrl(url: string): Host | null { return hostRes(HOSTLIST.find(h => h.url === url) || frameList().map(f => f.host).find(h => h && h.url === url) || { url }); }
export function hostByName(name: string): Host | null { const h = HOSTLIST.find(h => h.name === name) || frameList().map(f => f.host).find(h => h && h.name === name); return h ? hostRes(h) : null; }
export function allHosts(): Host[] { const m = new Map<string, Host>(); for (const h of HOSTLIST) m.set(h.url, h); for (const f of frameList()) { const h = f.host && hostRes(f.host); if (h && !m.has(h.url)) m.set(h.url, h); } return [...m.values()]; }
export function hFetch(h: Host | null | undefined, path: string, opts: RequestInit = {}): Promise<Response> {
  if (h) return fetch(h.url + path, { ...opts, headers: { 'X-Token': h.token || '', ...(opts.headers || {}) } });
  return fetch(path, opts).catch(e => { netKick(); throw e; });   // same-origin cookies authenticate; a throw feeds the connection state
}
export function hWs(h: Host | null | undefined, path: string): string { return h ? h.url.replace(/^http/, 'ws') + path + '?token=' + encodeURIComponent(h.token || '') : `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}${path}`; }
export function rpcFor(h: Host | null | undefined) { if (!h) return RPC; const c = HOSTCONN[h.url] || (HOSTCONN[h.url] = {}); return c.rpc || (c.rpc = new Rpc(h)); }
function fsSplit(raw: string): { h: Host | null; p: string } { const m = String(raw).match(/^@([^:]+):([\s\S]*)$/); return m ? { h: hostByName(m[1]), p: m[2] || '~' } : { h: null, p: raw }; }
function hostFrames(url: string): FrameNode[] { return frameList().filter(f => f.host && hostRes(f.host)?.url === url); }
export function hostDown(h: Host): void { const c = HOSTCONN[h.url] || (HOSTCONN[h.url] = {}); if (!c.down) { c.down = true; c.since = Date.now(); for (const f of hostFrames(h.url)) placeFrame(f); } }
export function hostUp(h: Host): void { const c = HOSTCONN[h.url] || (HOSTCONN[h.url] = {}); if (c.down) { c.down = false; for (const f of hostFrames(h.url)) placeFrame(f); toast('@' + h.name + ' is reachable again.'); } }
// reconnect policy (the user's default): automatic, with backoff, for shells inside the open workspace; elsewhere a shell parks
// until ↻ on the folder tab, the palette, or entering that workspace
export function hostAuto(n: BoardNode): boolean { const f = WS.cur && S.nodes[WS.cur]; return !!f && (n.id === f.id || ancestors(n).some(a => a.id === f.id)); }
export function hostRetry(url: string, loud?: boolean): number {
  let k = 0;
  for (const n of nodeList()) { const b = live[n.id]?.backend; if (b?.reconnect && n.hostUrl === url && b.parked) { b.reconnect(); k++; } }
  const c = HOSTCONN[url]; if (c?.rpc && c.rpc.ws.readyState > 1) { c.rpc.tries = 0; c.rpc.connect(); }
  if (loud) toast(k ? `Reconnecting ${k} shell(s)…` : 'No parked shell on that host.');
  return k;
}
export function cwdMoved(n: TermNode): void { PERSP.onCwd?.(n); }

// ---- cascading folder modes (user, 11:26): Shift-click a mode button, leader E B T R S, or the palette
function setModeCascade(f: BoardNode | null | undefined, m: FrameMode, quiet?: boolean): void {
  if (!f || f.kind !== 'frame' || !FICON[m]) return;
  const fs = [f, ...descendants(f.id).filter((d): d is FrameNode => d.kind === 'frame')].sort((a, b) => depthOf(b) - depthOf(a));   // deepest first, so each parent lays out settled children
  layoutSnap('cascade ' + m);
  for (const k of fs) if ((k.mode || 'free') !== m || m === 'free') setMode(k, m, true);
  restack(); renderTree(); renderLinks(); dirty();
  if (!quiet) toast(`${f.name} and ${fs.length - 1} nested folder(s): ${m}. Ctrl-Z undoes.`);
}
for (const [m, key] of [['free', 'E'], ['pack', 'B'], ['tile', 'T'], ['stack', 'S']] as [FrameMode, string][]) cmd(`Folder: ${m}, cascading to the nested folders`, () => folderMode(m, true), '@folder.' + m + '*');
AGENT_TOOLS.push({ name: 'folder_mode', description: 'Set a folder\'s mode: free, pack, tile or stack. cascade applies it to the nested folders too. tile on a tiled folder steps to the next aspect ratio (screen, 16:9, 3:2, 4:3, 1:1, 3:4, 9:16).', inputSchema: { type: 'object', properties: { path: { type: 'string' }, mode: { type: 'string' }, cascade: { type: 'boolean' } }, required: ['path', 'mode'] },
  run: ({ path, mode, cascade }: { path: string; mode: FrameMode; cascade?: boolean }) => { const f = findFolder(path); if (!f) throw new Error('no folder at ' + path); if (!FICON[mode]) throw new Error('mode must be free, pack, tile or stack'); cascade ? setModeCascade(f, mode, true) : setMode(f, mode, true); return `${fullPath(f)}: ${mode}${cascade ? ' (cascaded)' : ''}`; } });

// ---- perspectives (user, 09:36): a folder is a view of one relation. The manual relation is the stored one; another
// perspective derives folders from a different relation and shows them with the same layout engine. While a derived
// perspective is shown, the manual relation and every position are kept in S.manual and restored exactly on return.
/* The perspectives' state: whether one is being built, the fs hook on a cd, its edges, the link root and pending loads. */
interface PerspState { building: boolean; onCwd: ((n: TermNode) => void) | null; fsReady: boolean; edges: Edge[]; linkRoot?: string; linkWait?: string }
const PERSP: PerspState = { building: false, onCwd: null, fsReady: true, edges: [] };
export const PERSP_NAMES: Record<string, string | undefined> & Record<PerspName, string> = { manual: 'manual: folders as you made them', process: 'process: a shell and what it spawned', fs: 'filesystem: directories on each host', tag: 'tags: one folder per tag, copies under the others', journal: 'journal: year › month › day over the dated pages and journal files', link: 'links: pages under the page that links to them (from one root)' };
export const perspCur = (): PerspName => S.persp || 'manual';
function perspSnapshot(): void {
  const snap: Required<PerspSnapshot> = { in: {}, pos: {}, order: {}, frames: {} };   // order: a derived folder renumbers what it takes in
  for (const n of Object.values(S.nodes)) { snap.in[n.id] = n.in || null; snap.pos[n.id] = [n.x, n.y, n.w, n.h]; if ('order' in n) snap.order[n.id] = n.order!; }
  for (const f of frameList()) snap.frames[f.id] = f;
  S.manual = snap;
}
// The board as the manual perspective holds it, built without touching the page: the stashed folders, each node's
// manual folder and rectangle, no derived folders or ghosts. A node made inside a derived folder goes home as in perspClear.
export function manualNodesOf(nodes: Record<string, BoardNode>, snap: PerspSnapshot): Record<string, BoardNode> {
  const out: Record<string, BoardNode> = {};
  for (const [id, f] of Object.entries(snap.frames || {})) out[id] = f;
  for (const n of Object.values(nodes)) {
    if (n.kind === 'ghost' || (n.kind === 'frame' && n.derived) || out[n.id]) continue;
    const c = { ...n };
    if (snap.in && n.id in snap.in) { const p = snap.in[n.id]; if (p && (out[p] || (nodes[p] && !(nodes[p] as FrameNode).derived))) c.in = p; else delete c.in; [c.x, c.y, c.w, c.h] = snap.pos[n.id]; if (snap.order) { if (n.id in snap.order) c.order = snap.order[n.id]; else delete c.order; } }
    else if (c.in && !out[c.in]) {
      const hf = c.hostUrl && Object.values(out).find(f => f.kind === 'frame' && !f.derived && f.host && hostRes(f.host)?.url === c.hostUrl);
      if (hf) { c.in = hf.id; c.x = hf.x + PAD; c.y = hf.y + PAD + LABEL_H; } else delete c.in;
    }
    out[n.id] = c;
  }
  return out;
}
// What a save writes as nodes: a card shown in a focus tab keeps its place on the canvas, and a desk's or a perspective's
// layout gives way to the Board's.
export function manualNodes() {
  let nodes = ovlNodes(S.nodes); const f = FOCUS.cur && FOCUS.rect && nodes[FOCUS.cur];
  if (f) nodes = { ...nodes, [f.id]: { ...f, ...FOCUS.rect } };
  if (DESK.snap) return deskBoardOf(nodes);
  return perspCur() !== 'manual' && S.manual ? manualNodesOf(nodes, S.manual) : nodes;
}
export function perspClear(): void {
  const snap = S.manual; if (!snap) return;
  for (const f of frameList()) if (f.derived) { const L = live[f.id]; if (L) { L.el!.remove(); delete live[f.id]; } delete S.nodes[f.id]; }
  for (const n of nodeList()) if (n.kind === 'ghost') { const L = live[n.id]; if (L) { L.el!.remove(); delete live[n.id]; } delete S.nodes[n.id]; }
  PERSP.edges = [];
  for (const [id, f] of Object.entries(snap.frames!)) if (!S.nodes[id]) { S.nodes[id] = f; mount(f); }
  const landed = new Set<FrameNode>();
  for (const n of Object.values(S.nodes)) {
    if (n.id in snap.in) { const p = snap.in[n.id]; if (p && S.nodes[p]) n.in = p; else delete n.in; const [x, y, w, h] = snap.pos[n.id]; Object.assign(n, { x, y, w, h }); if (snap.order) { if (n.id in snap.order) n.order = snap.order[n.id]; else delete n.order; } }
    else if (n.in && !S.nodes[n.in]) { const hf = n.hostUrl && hostFrames(n.hostUrl).find(f => !f.derived); if (hf) { n.in = hf.id; n.x = hf.x + PAD; n.y = hf.y + PAD + LABEL_H; landed.add(hf); } else delete n.in; }   // made inside a derived folder (an adopted tmux session): home is its host folder
    live[n.id]?.el!.classList.remove('persp-dim');
  }
  delete S.manual;
  for (const n of Object.values(S.nodes)) placeAny(n);
  for (const hf of landed) relayout(hf, true);
}
export function perspBuild(p: PerspName): void {
  perspSnapshot(); PERSP.building = true;
  for (const f of frameList()) { const L = live[f.id]; if (L) { L.el!.remove(); delete live[f.id]; } delete S.nodes[f.id]; }
  for (const n of Object.values(S.nodes)) delete n.in;
  const related = new Set<string>();
  if (p === 'process') {
    const spawner = (n: BoardNode) => { const e = S.edges.find(e => e.to === n.id && e.type === 'spawn' && S.nodes[e.from]); return e ? S.nodes[e.from] : null; };
    const spawned = (n: BoardNode) => S.edges.filter(e => e.from === n.id && e.type === 'spawn' && S.nodes[e.to]).map(e => S.nodes[e.to]);
    const build = (n: BoardNode): FrameNode => {
      const f = addNode({ kind: 'frame', name: n.name, mode: 'pack', shape: 'folder', owner: n.id, derived: 'process', in: null, x: n.x - PAD, y: n.y - PAD - LABEL_H, w: Math.max(n.w + 2 * PAD, 520), h: n.h + 2 * PAD + LABEL_H }) as FrameNode;
      related.add(n.id); adopt(n, f, null, true);
      for (const c of spawned(n)) { related.add(c.id); if (spawned(c).length) adopt(build(c), f, null, true); else adopt(c, f, null, true); }
      return f;
    };
    for (const n of nodeList()) if (spawned(n).length && !spawner(n)) build(n);
  }
  if (p === 'tag') {
    const frameFor: Record<string, FrameNode> = {};
    const tagFrame = (t: string, near: BoardNode): FrameNode => {
      if (frameFor[t]) return frameFor[t];
      const up = t.includes('/') ? t.slice(0, t.lastIndexOf('/')) : null, parent = up ? tagFrame(up, near) : null;
      const f = addNode({ kind: 'frame', name: '#' + t, mode: 'pack', shape: 'folder', derived: 'tag', tag: t, in: null, x: near.x - PAD, y: near.y - PAD - LABEL_H, w: 520, h: 300 }) as FrameNode;
      frameFor[t] = f; if (parent) adopt(f, parent, null, true); return f;
    };
    for (const n of nodeList()) {
      const tags = tagsOf(n).filter(t => t !== 'aggregator'); if (!tags.length) continue;
      related.add(n.id); adopt(n, tagFrame(tags[0], n), null, true);
      for (const t of tags.slice(1)) { const g = { id: uid('n'), kind: 'ghost', ghost: true, alias: n.id, name: n.name, in: tagFrame(t, n).id, order: 1e9, x: n.x, y: n.y, w: 220, h: 54 } satisfies GhostNode; S.nodes[g.id] = g; mount(g); renumber(S.nodes[g.in] as FrameNode); relayout(S.nodes[g.in]); }
    }
  }
  if (p === 'journal') journalPerspBuild(related);
  if (p === 'link') linkPerspBuild(related);
  if (p === 'fs') {
    const idents = nodeList().map(n => [n, fsIdent(n)] as const).filter(([, i]) => i && i.dir) as [BoardNode, FsIdent][];
    const byHost: Record<string, [BoardNode, FsIdent][]> = {}; for (const [n, i] of idents) (byHost[i.host] ||= []).push([n, i]);
    for (const [host, list] of Object.entries(byHost)) {
      const first = list[0][0];
      fsFrameFor(host, fsCommonDir(list.map(([, i]) => i.dir)), { x: first.x - PAD, y: first.y - PAD - LABEL_H });
      for (const [n, i] of list) { related.add(n.id); adopt(n, fsFrameFor(host, i.dir, n), null, true); }
    }
  }
  PERSP.building = false;
  for (const n of nodeList()) live[n.id]?.el!.classList.toggle('persp-dim', !related.has(n.id));
  separateAll();
}
export function perspSet(p: PerspName, quiet?: boolean): void {
  if (!PERSP_NAMES[p]) return;
  if (p === 'fs' && !PERSP.fsReady) { toast('The filesystem perspective comes in the next version.'); return; }
  if (p === 'link' && !PERSP.linkRoot) { const n = n0(); const e = n && n.kind === 'buffer' ? n.name : (linkEntities().map(e => [e, linkTargets(e).length] as const).sort((a, b) => b[1] - a[1])[0] || [])[0]?.title; if (!e) { toast('No page links to another yet.'); return; } PERSP.linkRoot = e; }
  const cur = perspCur(); if (cur === p) { if (!quiet) toast('Already in the ' + p + ' perspective.'); return; }
  const from = deskPlace();
  if (BOOTED) DESK.cams[from] = { ...cam() };
  if (DESK.cur && p !== 'manual') deskGo(0, true);   // a perspective is a place beside the Board: a desk is left first
  perspSwitch(p);
  if (BOOTED) {   // D3: the place left is the one leader ` returns to; each perspective keeps its own camera, as a desk does
    DESK.prev = from;
    const c = DESK.cams[deskPlace()]; if (c) { Object.assign(cam(), c); applyCam(); }
    deskPager(); ringNote(); viewSave();
  }
  if (!quiet) toast('Perspective ' + PERSP_NAMES[p] + (p === 'manual' ? '' : '. Dimmed items have no place in this relation; ' + LEADERS[leaderName()].label + ' 0 goes back to the Board.') + (p === 'fs' ? ' ☰ on a directory lists it.' : '') + (p === 'link' ? ' Root: ' + PERSP.linkRoot + ' (palette: Perspective: links from…).' : ''));
}
// Builds perspective p over the Board as it stands (or takes the Board back for manual). It rewrites the page's folders
// only while that place is shown: perspClear puts every item back exactly, and a save writes the Board (manualNodes).
function perspSwitch(p: PerspName): void {
  const cur = perspCur(); if (cur === p) return;
  if (FOCUS.cur) focusHide();
  if (WS.cur) { WS.cur = null; WS.last = null; wsApply(false); }
  ovlHide();
  LAYOUT_UNDO = null;
  if (cur !== 'manual') perspClear();
  if (p !== 'manual') perspBuild(p);
  S.persp = p; viewSave(); perspChip(); restack(); renderTree(); renderLinks(); updateAllTitles(); if (VIEW === 'ranger') renderRanger(); dirty();
}
function perspRebuild() { const p = perspCur(); if (p === 'manual') return toast('The manual perspective is the stored one; nothing to rebuild.'); perspClear(); perspBuild(p); restack(); renderTree(); renderLinks(); dirty(); toast('Rebuilt the ' + p + ' perspective.'); }
export function perspChip() {
  let chip = $('#persp-chip'); const p = perspCur();
  if (p === 'manual') { chip?.remove(); return; }
  if (!chip) { chip = el('div'); chip.id = 'persp-chip'; document.body.append(chip); }
  chip.replaceChildren('perspective: ' + p); const x = el('button', 'mini', '✕'); x.title = 'Back to the manual perspective (folders as you made them)'; x.onclick = () => perspSet('manual'); chip.append(x);
}
cmd('Perspective: manual (folders as you made them)', () => perspSet('manual'), 'Ctrl-Space v m', () => perspCur() !== 'manual');
cmd('Perspective: process (a shell and what it spawned)', () => perspSet('process'), 'Ctrl-Space v p', () => perspCur() !== 'process');
cmd('Perspective: filesystem (directories on each host)', () => perspSet('fs'), 'Ctrl-Space v f', () => perspCur() !== 'fs');
cmd('Perspective: tags (one folder per tag, copies under the others)', () => perspSet('tag'), 'Ctrl-Space v t', () => perspCur() !== 'tag');
cmd('Perspective: journal (year › month › day)', () => perspSet('journal'), 'Ctrl-Space v j', () => perspCur() !== 'journal');
cmd('Perspective: links from a page (the MOC view)…', () => askName('Root page or note', PERSP.linkRoot || (n0()?.kind === 'buffer' ? n0()!.name : ''), v => linkPerspFrom(v.trim())), 'Ctrl-Space v l');
cmd('Journal: today', () => journalOpen(TODAY), '', () => true);
cmd('Journal: next day (]d in the navigator)', () => journalStep(1), '', () => true);
cmd('Journal: previous day ([d in the navigator)', () => journalStep(-1), '', () => true);
cmd('Perspective: rebuild the derived folders', () => perspRebuild(), '', () => perspCur() !== 'manual');
cmd('Filesystem: list the active directory as ghost entries', () => { const f = foldTarget(); if (f?.derived === 'fs') fsExpand(f); else toast('Pick a directory folder in the filesystem perspective (Ctrl-Space v f).'); }, '', () => perspCur() === 'fs');
AGENT_TOOLS.push({ name: 'set_perspective', description: 'Switch the board perspective: manual (stored folders), process (spawn tree), fs (directories on each host), tag (one folder per tag), journal, link.', inputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
  run: ({ name }: { name: PerspName }) => { if (!PERSP_NAMES[name]) throw new Error('perspective must be manual, process, fs, tag, journal or link'); perspSet(name, true); return 'perspective: ' + perspCur(); } });

// ---- filesystem perspective (user, 09:36): the host's directory tree is one more relation, tagged as its own edge kind.
// A directory is a derived folder (`derived: 'fs'`, `fsHost`, `fsPath`); a node sits in the directory it lives in: a shell in
// its cwd (it moves when the daemon reports a cd), a file artifact beside its file. Nothing lists a whole
// host: ☰ on a directory lists it once, as ghost cards; a ghost becomes real when opened. Symlinks: a ghost under its own
// directory with a dashed `symlink` edge to the target when that target is on the board. Dropping into a directory: a shell
// cd's there; a file is moved on the host (mv) after a confirm.
const fsDirname = (p: string): string => { const i = p.lastIndexOf('/'); return i > 0 ? p.slice(0, i) : i === 0 ? '/' : ''; };
export const fsBase = (p: string): string => p.replace(/\/$/, '').split('/').pop() || p;
function fsNorm(p: string, base?: string): string {
  if (!p) return p;
  if (!p.startsWith('/') && !p.startsWith('~')) p = (base || '/') + '/' + p;
  const out = []; for (const seg of p.split('/')) { if (!seg || seg === '.') continue; if (seg === '..') out.pop(); else out.push(seg); }
  return p.startsWith('~') ? out.join('/') : '/' + out.join('/');
}
function fsHome(host: string): string | null { const h = host ? HOSTCONN[host]?.home : RG.home; return h || null; }
function fsTilde(p: string, host: string): string { const h = fsHome(host); return h && p.startsWith('~') ? h + p.slice(1) : p; }
function fsCommonDir(dirs: string[]): string { const segs = dirs.map(d => d.split('/')); const out = []; for (let i = 0; ; i++) { const s = segs[0][i]; if (s === undefined || segs.some(x => x[i] !== s)) break; out.push(s); } return out.join('/') || (dirs[0]?.startsWith('/') ? '/' : dirs[0] || '/'); }
function fsHostKey(n: BoardNode): string { const h = n.hostUrl ? hostByUrl(n.hostUrl) : hostOf(n); return h ? h.url : ''; }
/* Where a node sits in a host's file tree: its host url ('' for this one), its directory and its file. */
interface FsIdent { host: string; dir: string; path?: string }
function fsIdent(n: BoardNode): FsIdent | null {
  if (n.kind === 'frame') return n.derived === 'fs' ? { host: n.fsHost || '', dir: n.fsPath! } : null;
  if (n.kind === 'ghost') return n.path ? { host: n.host || '', dir: fsDirname(n.path), path: n.path } : null;
  if (n.kind === 'term') {
    const host = fsHostKey(n), d = n.cwdLive || n.cwd;
    if (!d) return null; return { host, dir: fsTilde(fsNorm(d), host) };
  }
  if (n.kind === 'artifact' && n.file) { const f = fsTilde(fsNorm(n.file, '~'), ''); return { host: '', dir: fsDirname(f), path: f }; }
  if (n.kind === 'pdf' && n.path) { const f = fsTilde(fsNorm(n.path, '~'), ''); return { host: '', dir: fsDirname(f), path: f }; }
  // A frames-mode page is its file on this host: buf is an id of edwind's (R6.1), notesDir-relative, ~/… or absolute.
  if (n.kind === 'buffer' && FR.on && n.buf && !n.buf.startsWith('name:')) {
    const abs = /^[/~]/.test(n.buf); if (!abs && !INFO?.notes) return null;
    const f = fsTilde(abs ? n.buf : INFO!.notes!.replace(/\/$/, '') + '/' + n.buf, '');
    return { host: '', dir: fsDirname(f), path: f };
  }
  return null;
}
const fsFrame = (host: string, dir: string): FrameNode | undefined => frameList().find(f => f.derived === 'fs' && (f.fsHost || '') === host && f.fsPath === dir);
const fsAncestorFrame = (host: string, dir: string): boolean => frameList().some(f => f.derived === 'fs' && (f.fsHost || '') === host && (f.fsPath === dir || dir.startsWith(f.fsPath!.replace(/\/$/, '') + '/')));
function fsFrameFor(host: string, dir: string, near?: BoardPoint | null): FrameNode {
  let f = fsFrame(host, dir); if (f) return f;
  const up = fsDirname(dir), parent = up && up !== dir && fsAncestorFrame(host, up) ? fsFrameFor(host, up, near) : null;
  const hn = host ? hostByUrl(host) : null, was = PERSP.building; PERSP.building = true;
  f = addNode({ kind: 'frame', name: parent ? fsBase(dir) : dir + (hn ? ' @' + hn.name : ''), mode: 'pack', shape: 'folder', derived: 'fs', fsHost: host, fsPath: dir, in: null, ...(hn && !parent ? { host: { name: hn.name, url: hn.url } } : {}), x: near ? near.x - PAD : 0, y: near ? near.y - PAD - LABEL_H : 0, w: 520, h: 300 }) as FrameNode;
  if (parent) adopt(f, parent, null, true);
  PERSP.building = was; return f;
}
function mountGhost(n: GhostNode, L: LiveEntry): void {
  L.body!.classList.add('ghost-body');
  if (n.journalDay && !n.noteId) { L.body!.textContent = '▦ ' + n.name; L.body!.title = 'No entry for ' + n.journalDay + ' yet. Double-click or ↗ creates it.'; L.body!.ondblclick = ev => { ev.stopPropagation(); ghostOpen(n); }; return; }
  if (n.noteId && !n.alias) { L.body!.textContent = '¶ ' + n.name + (n.meta ? '  ' + n.meta : ''); L.body!.title = 'A note in the index, not on the board. Double-click or ↗ opens it' + (FR.on ? ' as a page.' : ' once edwind runs.'); L.body!.ondblclick = ev => { ev.stopPropagation(); ghostOpen(n); }; return; }
  if (n.linkTitle && !n.alias) { L.body!.textContent = '[[' + n.name + ']]  ' + (n.meta || 'no page yet'); L.body!.title = 'Linked, but no page or note has this title. Double-click or ↗ creates the page.'; L.body!.ondblclick = ev => { ev.stopPropagation(); ghostOpen(n); }; return; }
  if (n.alias) { const r = S.nodes[n.alias]; L.body!.textContent = '≡ ' + (r?.name || n.name) + '  (' + (n.meta || 'also here') + ')'; L.body!.title = 'A copy: the real node sits under its first tag. Double-click or ↗ jumps to it.'; L.body!.ondblclick = ev => { ev.stopPropagation(); ghostOpen(n); }; return; }
  L.body!.textContent = (n.hardlink ? '⧉ ' : n.mount ? '⛁ ' : n.dir ? '▸ ' : '· ') + n.name + (n.link ? '  →  ' + n.link : n.hardlink ? '  (also ' + ((S.nodes[n.hardlink] as GhostNode | undefined)?.path || 'elsewhere') + ')' : n.nlink! > 1 ? '  ×' + n.nlink : n.mount ? '  mount' : '');
  L.body!.title = n.path + (n.link ? ' → ' + n.link : n.hardlink ? ' is the same file as ' + ((S.nodes[n.hardlink] as GhostNode | undefined)?.path || '?') + ' (one inode, two names)' : n.nlink! > 1 ? ' has ' + n.nlink + ' names (hard links)' : n.mount ? ' is a mount point' : '') + '. Double-click or ↗ to open.';
  L.body!.ondblclick = ev => { ev.stopPropagation(); ghostOpen(n); };
}
function removeGhost(n: BoardNode): void { const L = live[n.id]; if (L) { L.el!.remove(); delete live[n.id]; } delete S.nodes[n.id]; PERSP.edges = PERSP.edges.filter(e => e.from !== n.id && e.to !== n.id); }
async function fsExpand(f: FrameNode | null | undefined): Promise<number> {
  if (!f || f.derived !== 'fs') { toast('Pick a directory folder in the filesystem perspective.'); return 0; }
  const host = f.fsHost || '', h = host ? hostByUrl(host) : null; let entries: (Pick<LsEntry, 'name' | 'dir'> & Partial<LsEntry>)[];
  try { const r = await hFetch(h, '/api/ls?path=' + encodeURIComponent(f.fsPath!)); const j = await r.json(); if (!r.ok) throw new Error(j.error || r.status); entries = j.entries; if (f.fsPath === '~' && j.path) { if (h) (HOSTCONN[host] ||= {}).home = j.path; else RG.home = RG.home || j.path; } } catch (e) { toast('Could not list ' + f.fsPath + (h ? ' on @' + h.name : '') + ': ' + (e.message || e)); return 0; }
  const have = new Set(kidsOf(f.id).map(k => k.kind === 'frame' ? k.fsPath : fsIdent(k)?.path).filter(Boolean));
  let k = 0, order = kidsOf(f.id).length;
  for (const e of entries.slice(0, 150)) {
    const path = f.fsPath!.replace(/\/$/, '') + '/' + e.name; if (have.has(path)) continue;
    const n: GhostNode = { id: uid('n'), kind: 'ghost', ghost: true, name: e.name, path, dir: !!e.dir, link: e.link, host, in: f.id, order: order++, x: f.x + PAD, y: f.y + PAD, w: 220, h: 54 };
    if (e.mount) n.mount = true;
    if (e.nlink! > 1) { n.nlink = e.nlink; n.ino = e.ino; n.dev = e.dev; const twin = nodeList().find(m => m.kind === 'ghost' && m !== n && (m.host || '') === host && m.ino === e.ino && m.dev === e.dev); if (twin) n.hardlink = twin.id; }
    S.nodes[n.id] = n; mount(n); k++;
  }
  f.fsListed = true;
  SEP.keep = f; relayout(f, true); SEP.keep = null; restack(); renderTree(); perspEdgesRebuild(); renderLinks(); dirty();
  toast(k ? `${f.fsPath}: ${k} entr${k === 1 ? 'y' : 'ies'} as ghost cards${entries.length > 150 ? ' (first 150)' : ''}. Open one to make it real.` : `${f.fsPath}: nothing new to list.`);
  return k;
}
function ghostOpen(n: BoardNode | null | undefined) {
  if (!n || n.kind !== 'ghost') return null;
  if (n.alias) { const r = S.nodes[n.alias]; if (r) jumpNode(r); return r || null; }
  if (n.journalDay && !n.noteId) { journalOpen(n.journalDay); return null; }
  if (n.noteId) { const r = noteById(n.noteId); if (r) return noteOpen(r); toast('That note is no longer in the index.'); return null; }
  if (n.linkTitle) { const f = n.in && S.nodes[n.in] as FrameNode; const p = addNode({ kind: 'buffer', name: n.linkTitle, text: '# ' + n.linkTitle + '\n\n- ', in: f ? f.id : undefined, x: n.x, y: n.y, w: 420, h: 300 }); removeGhost(n); if (f) { renumber(f); relayout(f, true); } restack(); renderTree(); dirty(); return p; }
  const f = n.in && S.nodes[n.in] as FrameNode, host = n.host || '', target = n.link ? fsNorm(n.link, fsDirname(n.path!)) : n.path!;
  if (n.dir) { const d = fsFrameFor(host, n.link ? target : n.path!, n); if (n.mount) { d.mount = true; placeFrame(d); } removeGhost(n); if (f) relayout(f, true); restack(); renderTree(); renderLinks(); dirty(); fsExpand(d); activate(d.id); return d; }
  const place = { in: f ? f.id : undefined, x: n.x, y: n.y };
  const done = (real: BoardNode | null | undefined) => { if (!real) return null; removeGhost(n); if (f) { renumber(f); relayout(f, true); } restack(); renderTree(); perspEdgesRebuild(); renderLinks(); dirty(); return real; };
  if (!host && /\.pdf$/i.test(target)) return done(addNode({ kind: 'pdf', name: uniqueName(n.name.replace(/\.pdf$/i, ''), 'pdf'), path: target, ...place, w: 520, h: 680 }));   // a PDF reads as a pdf card (F-A40)
  // A file on this host opens as a page when edwind edits it (frFileOpen); the /edit socket reaches this host's edwind only.
  if (!FR.on || host) { toast(host ? 'Files on another host do not open here.' : 'Files open as pages, which need edwind.'); return null; }
  return frFileOpen(target, { ...place, w: 460, h: 320 }, 0).then(done);
}
export function perspEdgesRebuild(): void {
  PERSP.edges = []; if (perspCur() !== 'fs') return;
  const byPath = new Map<string, BoardNode>();
  for (const n of Object.values(S.nodes)) { const p = n.kind === 'frame' ? (n.derived === 'fs' ? n.fsPath : null) : fsIdent(n)?.path, host = n.kind === 'frame' ? (n.fsHost || '') : (fsIdent(n)?.host || ''); if (p) byPath.set(host + '|' + p, n); }
  for (const n of Object.values(S.nodes)) if (n.kind === 'ghost' && n.link) { const t = byPath.get((n.host || '') + '|' + fsNorm(n.link, fsDirname(n.path!))); if (t && t !== n) PERSP.edges.push({ id: 'pe:' + n.id, from: n.id, to: t.id, type: 'symlink', persp: true }); }
  for (const n of Object.values(S.nodes)) if (n.kind === 'ghost' && n.hardlink && S.nodes[n.hardlink]) PERSP.edges.push({ id: 'pe:' + n.id, from: n.id, to: n.hardlink, type: 'hardlink', persp: true });
}
function fsDrop(n: BoardNode, t: FrameNode) {
  const host = t.fsHost || '', dst = t.fsPath!, hn = host ? hostByUrl(host) : null, where = dst + (hn ? ' @' + hn.name : ''), i = fsIdent(n);
  const settle = () => { PERSP.building = true; adopt(n, t, null, true); PERSP.building = false; perspEdgesRebuild(); renderLinks(); updateTitle(n); dirty(); };
  if (n.kind === 'frame') return toast('Directories are moved from a shell (mv); these folders mirror the host.');
  if (n.kind === 'term') {   // a shell lives in its cwd: dropping it into a directory is cd
    if ((i?.host || '') !== host) return toast('That directory is on another host; open a shell there instead.');
    const backend = live[n.id]?.backend; if (!backend) return toast('This shell is not running.');
    backend.input(` cd '${dst.replace(/'/g, "'\\''")}'\r`); toast(`${n.name}: cd ${dst}. It moves when the shell reports its new directory.`);
    return;
  }
  if (!i?.path) return toast(`${n.name} has no file on a host; only files and shells move between directories.`);
  if ((i.host || '') !== host) return toast('Moving a file to another host is not supported; copy it from a shell.');
  if (fsDirname(i.path) === dst) return;
  const newPath = dst.replace(/\/$/, '') + '/' + fsBase(i.path);
  ask(`Move ${i.path} into ${where}? Enter = yes, Esc = no`, 'yes', async v => {
    if (!/^y/i.test(v)) return;
    try { await fsMv(hn, i.path!, newPath); } catch (e) { toast('mv failed: ' + (e.message || e)); return; }
    if (n.kind === 'ghost') { n.path = newPath; const L = live[n.id]; if (L) mountGhost(n, L); } else if ((n as ArtifactNode).file) (n as ArtifactNode).file = newPath;
    settle();
    toast(`Moved to ${newPath}${hn ? ' on @' + hn.name : ''}.`);
  });
}
// POST /api/mv on host HN (null: this one). Through edwind the answer names the buffer ids of both ends: pages on the file,
// or on files under the directory, follow it (frMoved).
async function fsMv(hn: Host | null, src: string, dst: string) {
  const r = await hFetch(hn, '/api/mv', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ src, dst }) });
  const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(j.error || r.status);
  if (!hn && FR.on) frMoved(j.from, j.to, !!j.dir);
  return j;
}
PERSP.onCwd = n => {
  if (perspCur() !== 'fs') return;
  const i = fsIdent(n); if (!i) return;
  const cur = (n.in && S.nodes[n.in]) as FrameNode | null | undefined; if (cur?.derived === 'fs' && cur.fsPath === i.dir && (cur.fsHost || '') === i.host) return;
  const f = fsFrameFor(i.host, i.dir, n);
  PERSP.building = true; adopt(n, f, null, true); PERSP.building = false;
  live[n.id]?.el!.classList.remove('persp-dim'); restack(); renderTree(); renderLinks(); dirty();
};

// ------------------------------------------------------------------ the path grammar and one navigator over every relation
// Every node has an address `relation:path`: board:/Research/canvas · fs:@build1/srv (host omitted for the serving daemon) ·
// note:Title#Heading#^anchor · tag:grc/vocab · journal:2026/10/10 · link:Page. The navigator walks these relations
// with the same columns; the canvas shows the active perspective;
// the URL hash carries the current address so that every place is a link.
const ADDR_KINDS = ['board', 'fs', 'note', 'tag', 'journal', 'link', 'attn'];
/* What resolveAddr finds at an address: the navigator key with its node, entries and canonical address; or only an error. */
interface AddrResolution { error?: string; key: string; n: BoardNode | null; entries: RgEntry[]; addr: string }
function parseAddr(a: string | null | undefined): BoardAddr | null {
  const m = String(a || '').trim().match(/^([a-z]+):([\s\S]*)$/); if (!m || !ADDR_KINDS.includes(m[1])) return null;
  let rest = m[2], host = null;
  if (m[1] === 'fs') { const hm = rest.match(/^@([\w.-]+)(.*)$/); if (hm) { host = hm[1]; rest = hm[2]; } }
  return { kind: m[1], host, path: rest };
}
function fsAddr(hostUrl: string | undefined, path: string | undefined): string { const h = hostUrl ? hostByUrl(hostUrl) : null; return 'fs:' + (h ? '@' + h.name : '') + (path || '~'); }
export function addrOf(n: BoardNode | null | undefined): string {
  if (!n) return '';
  if (n.kind === 'frame' && n.derived === 'fs') return fsAddr(n.fsHost, n.fsPath);
  if (n.kind === 'frame' && n.derived === 'tag') return 'tag:' + n.tag;
  if (n.kind === 'ghost' && n.alias) return addrOf(S.nodes[n.alias]);
  if (n.kind === 'ghost') return fsAddr(n.host, n.path);
  if (n.kind === 'frame' && n.derived === 'process') return S.nodes[n.owner!] ? addrOf(S.nodes[n.owner!]) : 'board:/' + n.name;
  if (S.manual && perspCur() !== 'manual') {   // inside a derived perspective the board address is still the manual one
    const parts: string[] = []; let cur = S.manual.in[n.id], g = 0;
    while (cur && g++ < 40) { const f = S.manual.frames![cur] || S.nodes[cur]; if (!f) break; parts.unshift(f.name); cur = S.manual.in[cur]; }
    return 'board:/' + [...parts, n.name].join('/');
  }
  return 'board:/' + (n.kind === 'frame' ? fullPath(n) : (folderPath(n) ? folderPath(n) + '/' : '') + n.name);
}
// navigator keys <-> addresses. Keys: node id · 'root' · 'fs:[@host:]path' · 'tag:x' · 'note:<id>' · 'journal:Y/M/D' · 'link:Title'
function keyToAddr(key: string): string {
  if (key === 'root') return 'board:/';
  if (isFs(key)) { const { h, p } = fsSplit(key.slice(FS_PREFIX.length)); return 'fs:' + (h ? '@' + h.name : '') + p; }
  if (key.startsWith('note:')) { const r = noteById(key.slice(5)); return r ? 'note:' + noteAddrPath(r) : key; }
  if (/^(tag|journal|link|attn):/.test(key)) return key;
  return S.nodes[key] ? addrOf(S.nodes[key]) : key;
}
function addrToKey(addr: string): string | null {
  const a = parseAddr(addr); if (!a) return null;
  if (a.kind === 'board') { const p = a.path.replace(/^\/+|\/+$/g, ''); if (!p) return 'root'; const f = findFolder(p); if (f) return f.id; const n = boardAt(p); return n ? n.id : null; }
  if (a.kind === 'fs') { const h = a.host ? hostByName(a.host) : null; if (a.host && !h) return null; return FS_PREFIX + (h ? '@' + h.name + ':' : '') + (a.path || '~'); }
  if (a.kind === 'note') { if (!a.path) return 'note:'; const r = noteByAddrPath(a.path); return r ? 'note:' + r.id : null; }
  if (a.kind === 'journal') { let p = a.path.replace(/^\/+|\/+$/g, ''); if (p === 'today') p = TODAY.replace(/-/g, '/'); else if (/^\d{4}-\d{2}-\d{2}$/.test(p)) p = p.replace(/-/g, '/'); return 'journal:' + p; }
  if (a.kind === 'link') return 'link:' + a.path.replace(/^\/+|\/+$/g, '');
  if (a.kind === 'attn') return 'attn:' + a.path.replace(/^\/+|\/+$/g, '');
  return a.kind + ':' + a.path;
}
export function boardAt(p: string): BoardNode | null { const parts = p.split('/'), name = parts.pop()!.toLowerCase(), dir = parts.join('/').toLowerCase(); return nodeList().find(n => n.name.toLowerCase() === name && folderPath(n).toLowerCase() === dir) || nodeList().find(n => n.name.toLowerCase() === name) || null; }
function resolveAddr(addr: string): AddrResolution {
  const a = parseAddr(addr); if (!a) return { error: 'not an address: ' + addr + ' (relation:path; relations ' + ADDR_KINDS.join(', ') + ')' } as AddrResolution;
  const key = addrToKey(addr); if (key == null) return { error: 'nothing at ' + addr } as AddrResolution;
  const n = S.nodes[key] || null;
  return { key, n, entries: rgEntries(key), addr: keyToAddr(key) };
}
// The navigator reads files and headings from the notes index.
/* The heading tree of one notes file (noteTree): each row's parent id, each id's children, and the file's own row. */
interface NoteTreeIndex { parent: Record<string, string | null>; kids: Record<string, NoteRow[]>; file: NoteRow | undefined }
/* One link of the notes index (/api/links). */
interface NotesLink { src: string; srcFile: string; dst: string; dstFile: string | null; kind: string; path: string; line: number }
/* The notes index's link graph (/api/links): its links, its files by id, and backlink counts by file id. */
interface NotesLinkGraph { links: NotesLink[]; files: Record<string, { title: string }>; backlinks: Record<string, number> }
/* What a link points at: a board page, or a file of the notes index. */
type NavLinkEntity = { title: string; page: PageNode; note?: undefined } | { title: string; note: NoteRow; page?: undefined };
/* A line that links to a title (backlinksOfTitle). */
interface NavBacklink { title: string; page?: PageNode; note?: NoteRow | null; line: number; text: string }
/* A journal file of the notes index, with its date parts. */
interface NoteJournalRow { r: NoteRow; y: string; mo: string; d: string }
/* A day of the journal tree: a board page, an index file, or today with no entry yet. */
interface JournalDayEntry { day: string; page?: PageNode; note?: NoteRow; empty?: boolean }
const NOTES: { rows: NoteRow[]; at: number; byPath: Record<string, NoteRow[]>; tree?: Record<string, NoteTreeIndex> } = { rows: [], at: 0, byPath: {} };
let coldNotes: Promise<NoteRow[]> | null = null;
function notesReady(): Promise<NoteRow[]> { return coldNotes ??= notesLoad().finally(() => { coldNotes = null; }); }
export async function notesLoad(force?: boolean): Promise<NoteRow[]> {
  if (!force && Date.now() - NOTES.at < 30000) return NOTES.rows;
  try { const j = await (await hFetch(null, '/api/nodes?limit=20000')).json(); NOTES.rows = j.nodes || []; } catch { NOTES.rows = []; }
  NOTES.at = Date.now(); NOTES.byPath = {}; NOTES.tree = {}; for (const r of NOTES.rows) (NOTES.byPath[r.path] ||= []).push(r);
  linksLoad(force);
  if (VIEW === 'ranger') renderRanger();
  return NOTES.rows;
}
const noteFiles = () => NOTES.rows.filter(r => r.kind === 'file');
const noteById = (id: string): NoteRow | null => NOTES.rows.find(r => r.id === id) || null;
function noteAddrPath(r: NoteRow): string { const f = r.kind === 'file' ? r : (NOTES.byPath[r.path] || []).find(x => x.kind === 'file'); const t = (f || r).title.replace(/[#]/g, ''); if (r.kind === 'file') return t; const an = String(r.id).match(/#\^([\w-]+)$/); return t + '#' + r.title.replace(/[#]/g, '') + (an ? '#^' + an[1] : ''); }
function noteByAddrPath(p: string): NoteRow | null {
  const am = p.match(/^#?\^([\w-]+)$/); if (am) return NOTES.rows.find(x => String(x.id).endsWith('#^' + am[1])) || null;   // an anchor alone finds its block anywhere
  const segs = p.split('#'), title = segs[0], anchor = segs.length > 1 && /^\^/.test(segs[segs.length - 1]) ? segs.pop() : undefined, heading = segs.length > 1 ? segs[segs.length - 1] : undefined;
  const f = noteFiles().find(r => r.title.toLowerCase() === title.toLowerCase()) || noteFiles().find(r => r.path.replace(/\.(md|org)$/, '').toLowerCase() === title.toLowerCase());
  if (!f) return null; if (!heading) return f;
  const rows = NOTES.byPath[f.path] || [];
  if (anchor) { const an = anchor.replace(/^\^/, ''); const r = rows.find(x => String(x.id).endsWith('#^' + an)); if (r) return r; }
  return rows.find(x => x.kind !== 'file' && x.title.toLowerCase() === heading.toLowerCase()) || null;
}
const LINKS: { g: NotesLinkGraph | null; at: number; p: Promise<NotesLinkGraph | null> | null } = { g: null, at: 0, p: null };
// A 503 (edwind down or not configured) leaves no index graph; board pages still link among themselves.
export function linksLoad(force?: boolean): Promise<NotesLinkGraph | null> {
  if (LINKS.p) return LINKS.p;   // one fetch in flight: every caller awaits the same one
  if (!force && Date.now() - LINKS.at < 30000) return Promise.resolve(LINKS.g);
  return LINKS.p = (async () => { try { const r = await hFetch(null, '/api/links'), j = await r.json(); LINKS.g = r.ok && Array.isArray(j?.links) && j.files ? j : null; } catch { LINKS.g = null; } LINKS.at = Date.now(); LINKS.p = null; if (VIEW === 'ranger') renderRanger(); return LINKS.g; })();
}
const WIKI_RE = /\[\[([^\[\]\n]+)\]\]/g;
const linkTitle = (t: string) => t.replace(/^id:/, '').split('#')[0].trim();
// a "page-like" thing: a board page or an index file. Board pages win when a title is both.
export function linkEntity(title: string): NavLinkEntity | null { const p = findPage(title); if (p) return { title: p.name, page: p }; const r = noteFiles().find(f => f.title.toLowerCase() === String(title).toLowerCase() || f.path.replace(/\.(md|org)$/, '').toLowerCase() === String(title).toLowerCase()); return r ? { title: r.title, note: r } : null; }
function linkEntities(): NavLinkEntity[] { const out: NavLinkEntity[] = pages().map(p => ({ title: p.name, page: p })), seen = new Set(out.map(e => e.title.toLowerCase())); for (const r of noteFiles()) if (!seen.has(r.title.toLowerCase())) { out.push({ title: r.title, note: r }); seen.add(r.title.toLowerCase()); } return out; }
// titles an entity links to, with how many times (the pick rule for multi-parent nodes = the parent that links most)
export function linkTargets(e: NavLinkEntity): { title: string; n: number }[] {
  const c: Record<string, number> = {};
  if (e.page) for (const m of pageText(e.page).matchAll(WIKI_RE)) { const t = linkTitle(m[1]); if (t && t.toLowerCase() !== e.title.toLowerCase()) c[t] = (c[t] || 0) + 1; }
  else if (LINKS.g) for (const l of LINKS.g.links) if (l.srcFile === e.note.id) { const t = l.dstFile ? (LINKS.g.files[l.dstFile]?.title || linkTitle(l.dst)) : l.kind === 'title' || l.kind === 'file' ? linkTitle(l.dst) : null; if (t && l.dstFile !== e.note.id) c[t] = (c[t] || 0) + 1; }
  return Object.entries(c).sort((a, b) => b[1] - a[1]).map(([t, n]) => ({ title: t, n }));
}
function backlinkCount(x: string | PageNode | NoteRow): number {   // x: a board page, an index file row, or a title
  const title = typeof x === 'string' ? x : x.kind === 'buffer' ? (x as PageNode).name : (x as NoteRow).title, low = title.toLowerCase();
  let n = 0;
  for (const p of pages()) if (p.name.toLowerCase() !== low) for (const m of pageText(p).matchAll(WIKI_RE)) if (linkTitle(m[1]).toLowerCase() === low) n++;
  if (LINKS.g) { const f = Object.entries(LINKS.g.files).find(([, v]) => v.title.toLowerCase() === low); if (f) n += LINKS.g.backlinks[f[0]] || 0; }
  return n;
}
export function backlinksOfTitle(title: string): NavBacklink[] {
  const low = title.toLowerCase(), out: NavBacklink[] = [];
  for (const p of pages()) if (p.name.toLowerCase() !== low) { const lines = pageText(p).split('\n'); lines.forEach((ln, i) => { for (const m of ln.matchAll(WIKI_RE)) if (linkTitle(m[1]).toLowerCase() === low) out.push({ title: p.name, page: p, line: i + 1, text: ln.trim() }); }); }
  if (LINKS.g) { const f = Object.entries(LINKS.g.files).find(([, v]) => v.title.toLowerCase() === low); if (f) for (const l of LINKS.g.links) if (l.dstFile === f[0] && l.srcFile !== f[0]) { const row = noteById(l.src) || noteById(l.srcFile); out.push({ title: LINKS.g.files[l.srcFile]?.title || l.path, note: row, line: l.line, text: '[[' + l.dst + ']]' }); } }
  return out;
}
const JOURNAL_RE = /^(?:journal|daily|dailies)\/(\d{4})-(\d{2})-(\d{2})\.(?:md|org)$/;
const journalRows = (): NoteJournalRow[] => noteFiles().map(r => { const m = r.path.match(JOURNAL_RE) || r.title.match(/^(\d{4})-(\d{2})-(\d{2})$/); return m ? { r, y: m[1], mo: m[2], d: m[3] } : null; }).filter(Boolean) as NoteJournalRow[];
// the heading tree of a file. A heading's parent is the nearest heading above it with a smaller level; a list item hangs under
// the nearest heading above it; everything else hangs from the file. Computed once per index load, per file.
function noteTree(path: string): NoteTreeIndex {
  const t = (NOTES.tree ||= {}); if (t[path]) return t[path];
  const rows = (NOTES.byPath[path] || []).filter(x => x.kind !== 'file').slice().sort((a, b) => a.line - b.line), file = (NOTES.byPath[path] || []).find(x => x.kind === 'file');
  const parent: Record<string, string | null> = {}, kids: Record<string, NoteRow[]> = {}, stack: NoteRow[] = [];   // stack of open headings [row]
  for (const r of rows) {
    if (r.kind === 'heading') { while (stack.length && stack[stack.length - 1].level! >= (r.level || 1)) stack.pop(); parent[r.id] = stack.length ? stack[stack.length - 1].id : (file ? file.id : null); stack.push(r); }
    else parent[r.id] = stack.length ? stack[stack.length - 1].id : (file ? file.id : null);
    (kids[parent[r.id] as string] ||= []).push(r);
  }
  return t[path] = { parent, kids, file };
}
const noteKids = (r: NoteRow): NoteRow[] => (noteTree(r.path).kids[r.id] || []);
const noteParent = (r: NoteRow): NoteRow | null => { const p = noteTree(r.path).parent[r.id]; return p ? noteById(p) : null; };
function noteEntry(r: NoteRow): RgEntry { const kids = noteKids(r), bl = r.kind === 'file' ? backlinkCount(r) : 0; return { key: 'note:' + r.id, name: r.title, kind: r.kind === 'file' ? 'inote' : 'iblock', dir: kids.length > 0, note: r, meta: [r.kind === 'file' ? (kids.length ? String(kids.length) : '') : (r.kind === 'item' ? 'item' : 'h' + r.level), bl ? '← ' + bl : ''].filter(Boolean).join(' · ') }; }
function rgPerspRoots(): RgEntry[] {
  if (!NOTES.at) notesReady();
  const out: RgEntry[] = [{ key: 'tag:', name: '# tags', kind: 'persp', dir: true, meta: 'tag:' }, { key: 'note:', name: '¶ notes', kind: 'persp', dir: true, meta: 'note:' }, { key: 'journal:', name: '▦ journal', kind: 'persp', dir: true, meta: 'journal:' }, { key: 'link:', name: '⇄ links', kind: 'persp', dir: true, meta: 'link:' }];
  out.push({ key: 'attn:', name: '! attention', kind: 'persp', dir: true, meta: attnCount() ? String(attnCount()) : '' });
  return out;
}
function allTags(): string[] { const t = new Set<string>(); for (const n of nodeList()) for (const x of tagsOf(n)) if (x !== 'aggregator') t.add(x); for (const r of NOTES.rows) for (const x of r.tags || []) t.add(String(x).toLowerCase()); return [...t].sort(); }
function rgRelList(key: string): RgEntry[] {
  const [kind, rest] = [key.slice(0, key.indexOf(':')), key.slice(key.indexOf(':') + 1)];
  if (kind === 'attn') return attnList();
  if (kind === 'tag') {
    const tags = allTags(), pre = rest ? rest + '/' : '';
    const subs = [...new Set(tags.filter(t => t.startsWith(pre) && t !== rest).map(t => pre + t.slice(pre.length).split('/')[0]))];
    const out: RgEntry[] = subs.map(t => ({ key: 'tag:' + t, name: '#' + t.slice(pre.length), kind: 'itag', dir: true, meta: String(nodeList().filter(n => tagsOf(n).includes(t)).length + NOTES.rows.filter(r => (r.tags || []).map(x => String(x).toLowerCase()).includes(t)).length) }));
    if (rest) { for (const n of nodeList()) if (tagsOf(n).includes(rest)) out.push(rgEntryOf(n)); for (const r of NOTES.rows) if ((r.tags || []).map(x => String(x).toLowerCase()).includes(rest)) out.push(noteEntry(r)); }
    return out;
  }
  if (kind === 'note') { if (!rest) return noteFiles().sort((a, b) => a.path.localeCompare(b.path)).map(noteEntry); const r = noteById(rest); return r ? noteKids(r).map(noteEntry) : []; }
  if (kind === 'journal') {
    const rows = journalRows(), parts = rest.split('/').filter(Boolean);
    if (parts.length === 0) return [...new Set(rows.map(x => x.y))].sort().reverse().map(y => ({ key: 'journal:' + y, name: y, kind: 'ijournal', dir: true, meta: String(rows.filter(x => x.y === y).length) }));
    if (parts.length === 1) return [...new Set(rows.filter(x => x.y === parts[0]).map(x => x.mo))].sort().reverse().map(mo => ({ key: 'journal:' + parts[0] + '/' + mo, name: parts[0] + '-' + mo, kind: 'ijournal', dir: true, meta: String(rows.filter(x => x.y === parts[0] && x.mo === mo).length) }));
    if (parts.length === 2) return rows.filter(x => x.y === parts[0] && x.mo === parts[1]).sort((a, b) => b.d.localeCompare(a.d)).map(x => ({ ...noteEntry(x.r), key: 'journal:' + x.y + '/' + x.mo + '/' + x.d, name: x.y + '-' + x.mo + '-' + x.d + (x.r.title !== x.y + '-' + x.mo + '-' + x.d ? '  ' + x.r.title : '') }));
    const x = rows.find(x => x.y === parts[0] && x.mo === parts[1] && x.d === parts[2]); return x ? (NOTES.byPath[x.r.path] || []).filter(r => r.kind !== 'file').map(noteEntry) : [];
  }
  if (kind === 'link') {
    const entry = (e: NavLinkEntity, n?: number): RgEntry => { const out = linkTargets(e).length, bl = backlinkCount(e.title); return { key: 'link:' + e.title, name: e.title, kind: e.page ? 'buffer' : 'inote', dir: out > 0, n: e.page, note: e.note, link: e, meta: [n ? '×' + n : '', out ? '→ ' + out : '', bl ? '← ' + bl : ''].filter(Boolean).join(' ') }; };
    if (!rest) return linkEntities().map((e): [NavLinkEntity, number, number] => [e, linkTargets(e).length, backlinkCount(e.title)]).filter(([, o, i]) => o || i).sort((a, b) => (b[2] - a[2]) || (b[1] - a[1]) || a[0].title.localeCompare(b[0].title)).map(([e]) => entry(e));
    const e = linkEntity(rest); if (!e) return [];
    return linkTargets(e).map(({ title, n }) => { const q = linkEntity(title); return q ? entry(q, n > 1 ? n : 0) : { key: 'link:' + title, name: title, kind: 'ghost', dir: false, link: { title }, meta: 'no page yet', go: () => openPage(title) }; });
  }
  return [];
}
function rgRelParent(key: string): string {
  const [kind, rest] = [key.slice(0, key.indexOf(':')), key.slice(key.indexOf(':') + 1)];
  if (!rest) return 'root';
  if (kind === 'attn') return 'attn:';
  if (kind === 'tag') return rest.includes('/') ? 'tag:' + rest.slice(0, rest.lastIndexOf('/')) : 'tag:';
  if (kind === 'journal') { const parts = rest.split('/').filter(Boolean); parts.pop(); return 'journal:' + parts.join('/'); }
  if (kind === 'note') { const r = noteById(rest); const p = r && r.kind !== 'file' && noteParent(r); return p ? 'note:' + p.id : 'note:'; }
  return kind + ':';
}
// the journal as a tree (year > month > day) over journal/YYYY-MM-DD.md and board pages named by date
const journalDays = (): JournalDayEntry[] => { const days: Record<string, JournalDayEntry> = {}; for (const p of pages()) if (isJournal(p)) days[p.name] = { day: p.name, page: p }; for (const x of journalRows()) { const d = x.y + '-' + x.mo + '-' + x.d; if (!days[d]) days[d] = { day: d, note: x.r }; } return Object.values(days).sort((a, b) => a.day.localeCompare(b.day)); };
const journalKey = (day: string) => 'journal:' + day.replace(/-/g, '/');
function journalCurrentDay(): string {
  if (VIEW === 'ranger') { const m = String(RG.dir).match(/^journal:(\d{4})\/(\d{2})\/(\d{2})$/); if (m) return m[1] + '-' + m[2] + '-' + m[3]; const e = rgCur().e; const k = e && String(e.key).match(/^journal:(\d{4})\/(\d{2})\/(\d{2})$/); if (k) return k[1] + '-' + k[2] + '-' + k[3]; if (e?.note) { const r = journalRows().find(x => x.r === e.note); if (r) return r.y + '-' + r.mo + '-' + r.d; } if (e?.n && isJournal(e.n)) return e.n.name; }
  if (VIEW === 'editor' && ED.node && isJournal(ED.node)) return ED.node.name;
  const n = n0(); if (n && isJournal(n)) return n.name;
  return TODAY;
}
export async function journalOpen(day: string, quiet?: boolean) {
  if (day === 'today') day = TODAY;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) { toast('A day is YYYY-MM-DD.'); return null; }
  const p = findPage(day); if (p) { if (VIEW === 'ranger') rgGo(journalKey(day)); else edOpen(p); return p; }
  await notesLoad(); const x = journalRows().find(x => x.y + '-' + x.mo + '-' + x.d === day);
  if (x) { if (VIEW === 'ranger') rgGo(journalKey(day)); else noteOpen(x.r); return x.r; }
  try { const r = await hFetch(null, '/api/journal', { method: 'POST', body: JSON.stringify({ day }), headers: { 'Content-Type': 'application/json' } }); const j = await r.json(); if (!r.ok) throw new Error(j.error || r.status); await notesLoad(true); const y = journalRows().find(x => x.y + '-' + x.mo + '-' + x.d === day); if (!quiet) toast((j.created ? 'Created ' : 'Opened ') + j.path); if (VIEW === 'ranger') rgGo(journalKey(day)); else if (y) noteOpen(y.r); return y ? y.r : null; } catch (e) { toast('Journal: ' + e.message); return null; }
}
export function journalStep(delta: number) {
  const cur = journalCurrentDay(), days = journalDays().map(d => d.day);
  const next = delta > 0 ? days.find(d => d > cur) : days.slice().reverse().find(d => d < cur);
  if (!next) { if (delta > 0 && cur < TODAY) return journalOpen(TODAY); toast(delta > 0 ? 'No later journal entry (today is ' + TODAY + ').' : 'No earlier journal entry.'); return null; }
  return journalOpen(next, true);
}
function journalPerspBuild(related: Set<string>): void {
  const frames: Record<string, FrameNode> = {}, c = viewCenterWorld(); let gx = c.x - 600;
  const frameFor = (key: string, name: string, parent?: FrameNode) => { if (frames[key]) return frames[key]; const f = addNode({ kind: 'frame', name, mode: 'pack', shape: 'folder', derived: 'journal', journal: key, in: null, x: gx, y: c.y - 200, w: 560, h: 320 }); if (parent) adopt(f, parent, null, true); else gx += 620; return frames[key] = f; };
  const days = journalDays(); if (!days.some(d => d.day === TODAY)) days.push({ day: TODAY, empty: true });
  for (const d of days.sort((a, b) => a.day.localeCompare(b.day))) {
    const [y, mo] = d.day.split('-'), yf = frameFor(y, y), mf = frameFor(y + '-' + mo, y + '-' + mo, yf);
    if (d.page) { related.add(d.page.id); adopt(d.page, mf, null, true); continue; }
    const g: GhostNode = { id: uid('n'), kind: 'ghost', ghost: true, journalDay: d.day, noteId: d.note ? d.note.id : undefined, name: d.day + (d.empty ? '  (today, no entry yet)' : d.note && d.note.title !== d.day ? '  ' + d.note.title : ''), in: mf.id, order: 1e9, x: mf.x + PAD, y: mf.y + PAD, w: 300, h: 54 };
    S.nodes[g.id] = g; mount(g); renumber(mf); relayout(mf);
  }
}
// the link perspective, rooted at one page (the MOC view). A page sits under the parent that links to it most; other parents hold a copy.
function linkPerspBuild(related: Set<string>): void {
  const rootT = PERSP.linkRoot, root = rootT && linkEntity(rootT); if (!root) { PERSP.linkWait = 'no page named ' + rootT; return; }
  const best: Record<string, { parent: string; parentTitle: string; n: number; title: string }> = {}, order = [root.title.toLowerCase()], q = [root], seen = new Set(order), edges: [string, string, number][] = [];
  while (q.length) { const e = q.shift()!; for (const { title, n } of linkTargets(e)) { const low = title.toLowerCase(); if (low === root.title.toLowerCase()) continue; edges.push([e.title, title, n]); if (!best[low] || best[low].n < n) best[low] = { parent: e.title.toLowerCase(), parentTitle: e.title, n, title }; if (!seen.has(low)) { seen.add(low); order.push(low); const q2 = linkEntity(title); if (q2 && order.length < 200) q.push(q2); } } }
  const childrenOf = (low: string) => order.filter(x => best[x] && best[x].parent === low).sort((a, b) => best[b].n - best[a].n);
  const c = viewCenterWorld(), frames: Record<string, FrameNode> = {};
  const build = (e: NavLinkEntity, parentF: FrameNode | null, depth: number) => {
    const low = e.title.toLowerCase(), kids = childrenOf(low);
    const f = addNode({ kind: 'frame', name: '⇄ ' + e.title, mode: 'pack', shape: 'folder', derived: 'link', linkTitle: e.title, in: null, x: c.x - 300, y: c.y - 200, w: 600, h: 340 }); frames[low] = f; if (parentF) adopt(f, parentF, null, true);
    if (e.page) { related.add(e.page.id); adopt(e.page, f, null, true); } else ghostIn(f, { noteId: e.note.id, name: e.title, meta: '← ' + backlinkCount(e.title) });
    for (const low2 of kids) { const t = best[low2].title, q2 = linkEntity(t); if (q2 && childrenOf(low2).length && depth < 4) build(q2, f, depth + 1); else if (q2?.page) { related.add(q2.page.id); adopt(q2.page, f, null, true); } else if (q2) ghostIn(f, { noteId: q2.note.id, name: t, meta: '← ' + backlinkCount(t) }); else ghostIn(f, { linkTitle: t, name: t, meta: 'no page yet' }); }
    for (const [from, to, n] of edges) if (from.toLowerCase() === low && best[to.toLowerCase()]?.parent !== low) { const q2 = linkEntity(to); ghostIn(f, { alias: q2?.page?.id, noteId: q2?.note?.id, linkTitle: !q2 ? to : undefined, name: to, meta: (n > 1 ? '×' + n + ' ' : '') + (q2 ? 'also under ' + best[to.toLowerCase()].parentTitle : 'no page yet') }); }
    return f;
  };
  build(root, null, 0);
}
function ghostIn(f: FrameNode, props: Partial<GhostNode> & { name: string }): GhostNode { const g: GhostNode = { id: uid('n'), kind: 'ghost', ghost: true, in: f.id, order: 1e9, x: f.x + PAD, y: f.y + PAD, w: 300, h: 54, ...props }; S.nodes[g.id] = g; mount(g); renumber(f); relayout(f); return g; }
function linkPerspFrom(title: string): void { const e = title && linkEntity(title); if (!e) { toast('No page or note named ' + title); return; } PERSP.linkRoot = e.title; if (perspCur() === 'link') { perspClear(); perspBuild('link'); restack(); renderTree(); renderLinks(); dirty(); toast('Links from ' + e.title); } else perspSet('link'); }
function noteOpen(r: { path: string; line: number }) {
  if (!FR.on) { toast('Notes open as pages, which need edwind.'); return null; }
  const c = viewCenterWorld(); return frFileOpen(r.path, freeSpot(c.x - 210, c.y - 150, 420, 300), r.line > 1 ? r.line : 0);   // a page when edwind edits it
}
// go to an address: board nodes on the canvas, everything else in the navigator
function goAddr(addr: string, push = true): boolean {
  hashCancelRestore();
  const r = resolveAddr(addr); if (r.error) { toast(r.error); return false; }
  if (r.n && !isFs(r.key)) { r.n.kind === 'frame' ? (VIEW === 'ranger' ? rgGo(r.key) : jumpFolder(r.n)) : (VIEW === 'ranger' ? rgGo(rgParent(r.key) || 'root', r.key) : jumpNode(r.n)); }
  else if (r.key === 'root') {
    if (VIEW === 'ranger') rgGo('root');
    else {
      fitAll();
      const focused = document.activeElement;
      if (activeId && focused instanceof HTMLElement && live[activeId]?.el?.contains(focused)) focused.blur();
      deactivate();
      if (WS.cur) { WS.last = WS.cur; WS.cur = null; wsApply(); }
    }
  }
  else { if (VIEW !== 'ranger') setView('ranger'); const e = r.entries; if (!r.entries.length && !isFs(r.key) && !/^(tag|note|journal|link):$/.test(r.key)) { const par = rgParent(r.key); rgGo(par || 'root', r.key); } else rgGo(r.key); void e; }
  if (push) hashSync(r.addr, true);
  return true;
}
const HASH = { busy: false, last: '', pending: '' };
function hashCancelRestore(): void { if (!ADOPTING) HASH.pending = ''; }
export function hashRestore(kind: 'note' | 'board'): void {
  const addr = HASH.pending; if (!addr.startsWith(kind + ':')) return;
  HASH.pending = '';
  if (decodeURIComponent(location.hash.slice(1)) === addr && (kind !== 'board' || addrToKey(addr))) goAddr(addr, false);
}
function currentAddr(): string { if (VIEW === 'ranger') return keyToAddr(RG.dir); const n = activeId && S.nodes[activeId]; return n ? addrOf(n) : (WS.cur && S.nodes[WS.cur] ? addrOf(S.nodes[WS.cur]) : 'board:/'); }
function hashSync(addr?: string | null, push?: boolean): void {
  addr = addr || currentAddr(); if (!addr || addr === HASH.last) return;
  HASH.last = addr; HASH.busy = true;
  try { if (push) history.pushState(null, '', '#' + addr); else history.replaceState(null, '', '#' + addr); } catch {}
  setTimeout(() => { HASH.busy = false; }, 0);
}
export function hashInit(): void {
  const start = decodeURIComponent(location.hash.slice(1)), a = parseAddr(start);
  if (a?.kind === 'note' && a.path && !NOTES.at) {
    HASH.pending = start; notesReady().then(() => hashRestore('note'), hashCancelRestore);
  } else if (a && !goAddr(start, false) && a.kind === 'board') HASH.pending = start;
  if (HASH.pending) setTimeout(hashCancelRestore, 5000);   // only boot can arm a restore
  addEventListener('hashchange', e => { hashCancelRestore(); if (HASH.busy) return; const a = decodeURIComponent(new URL(e.newURL).hash.slice(1)); if (a && parseAddr(a) && a !== HASH.last) { HASH.last = a; goAddr(a, false); } });
  setInterval(() => { if (!HASH.pending && !HASH.busy && !document.hidden) hashSync(); }, 1500);
}
cmd('Go to address…', () => askName('Address (board:/path · fs:@host/dir · note:Title#Heading · tag:x · journal:2026/10/10 · link:Page)', currentAddr(), v => goAddr(v)), 'Ctrl-Space a · ga in the navigator');
cmd('Copy the address of the active node', () => { const n = activeId && S.nodes[activeId]; if (n) { copyText(addrOf(n)); toast(addrOf(n)); } else toast('Pick a node first.'); });
AGENT_TOOLS.push(
  { name: 'list_addr', description: 'List what an address holds: board:/folder, fs:@host/dir, note:Title (its headings), tag:x, journal:2026/10, link:Page, attn:. Returns one entry per line with its own address.', inputSchema: { type: 'object', properties: { addr: { type: 'string' } }, required: ['addr'] },
    run: async ({ addr }: { addr: string }) => { if (/^(note|tag|journal):/.test(addr)) await notesLoad(); const r = resolveAddr(addr); if (r.error) throw new Error(r.error); if (isFs(r.key)) { rgEntries(r.key); await new Promise(res => setTimeout(res, 700)); } const es = rgEntries(r.key); return es.map(e => `${keyToAddr(e.key)}${e.dir ? '/' : ''}${e.n ? ' · ' + (e.n.kind === 'frame' ? 'folder' : e.n.kind) : e.note ? ' · ' + e.note.kind : e.kind === 'file' ? ' · file' : ''}${e.meta ? ' · ' + e.meta : ''}`).join('\n') || '(empty)'; } },
  { name: 'open_addr', description: 'Go to an address: a board node is shown on the canvas, anything else opens in the navigator.', inputSchema: { type: 'object', properties: { addr: { type: 'string' } }, required: ['addr'] },
    run: async ({ addr }: { addr: string }) => { if (/^(note|tag|journal):/.test(addr)) await notesLoad(); const r = resolveAddr(addr); if (r.error) throw new Error(r.error); goAddr(addr); return 'at ' + r.addr; } },
  { name: 'node_addr', description: 'The address of a node (by board path), or of the active node when path is empty.', inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
    run: ({ path }: { path?: string } = {}) => { const n = path ? (findNode(path) || findFolder(path)) : activeId && S.nodes[activeId]; if (!n) throw new Error('no node at ' + (path || '(active)')); return addrOf(n); } },
  { name: 'cd_shell', description: 'Send cd to a shell so that it moves to a directory given as an fs: address (fs:/srv or fs:@host/srv). shell: the shell\'s board path; empty = the active shell.', inputSchema: { type: 'object', properties: { addr: { type: 'string' }, shell: { type: 'string' } }, required: ['addr'] },
    run: ({ addr, shell }: { addr: string; shell?: string }) => { const a = parseAddr(addr); if (!a || a.kind !== 'fs') throw new Error('addr must be fs:[@host]/dir'); const n = shell ? findNode(shell) : activeId && S.nodes[activeId]; if (!n || n.kind !== 'term') throw new Error('no shell at ' + (shell || '(active)')); const h = a.host ? hostByName(a.host) : null; if (a.host && !h) throw new Error('unknown host @' + a.host); if (hostKey(h) !== fsHostKey(n)) throw new Error('that directory is on another host than the shell'); const d = a.path || '~'; const b = live[n.id]?.backend; if (!b) throw new Error('shell not live'); b.input(` cd '${d.replace(/'/g, "'\\''")}'\r`); return `${pathOf(n.id)}: cd ${d}`; } },
);
// ---- dropping into a tag folder tags the node; dragging between tag folders retags it; out of a tag folder removes the tag
function tagDrop(n: BoardNode, t: FrameNode | null | undefined, from: FrameNode | null | undefined): void {
  const real = n.kind === 'ghost' && n.alias ? S.nodes[n.alias] : n; if (!real || real.kind === 'frame') { toast('Tag folders take nodes, not folders.'); return; }
  const add = t?.derived === 'tag' ? t.tag : null, rm = from?.derived === 'tag' ? from.tag : null;
  if (add && !t) return;
  if (rm) setTags(real, [rm], { remove: true });
  if (add) setTags(real, [add]);
  toast(`${real.name}: ${tagsOf(real).filter(x => x !== 'aggregator').map(x => '#' + x).join(' ') || 'no tags'}`);
  perspRebuild();
}
registerShellTools();
window.__canvas = { OBS, MESH, meshRows, meshFlat, meshOpen, s2w, clipRecall, pasteData, pasteItems, pasteText, imagesOnCanvas, copyItems, imgUrl, typeInto, cardInput, setTool, SEL, PICKED, pickInRect, pickClear, pickToggle, removeSelection, removeUndo, sketchFromSelection, renderInk, inkBox, addShape, applyCam, wsFill, ASPECTS, aspectSize, tileAspect, tileAspectCycle, screenAspect, camArea, fitChrome, fitChromeAll, zoomAt, WS, wsEnter, wsLeave, findNode, graphSelect, jumpFolder, RESIZING, nodeResized, frameResized, tileFolder, packFolder, PHI, findPage, openPage, LINKS, linksLoad, linkEntities, linkTargets, backlinkCount, backlinksOfTitle, noteTree, noteKids, journalDays, journalOpen, journalStep, journalCurrentDay, linkPerspFrom, attnItems, statusCounts, statusRender, shellRef, shellLogs, hostByName, termLines, rgParent, addrOf, parseAddr, keyToAddr, addrToKey, goAddr, resolveAddr, rgEntries, rgGo, rgPreview, RG, notesLoad, get NOTES() { return NOTES; }, hashSync, fsIdent, fsExpand, ghostOpen, fsFrameFor, fsDrop, perspEdgesRebuild, HOSTCONN, get HOSTLIST() { return HOSTLIST; }, hostOf, hostRes, hostRetry, rgFsList, fsSplit, PERSP, perspSet, perspCur, perspRebuild, setModeCascade, folderMode, fitAll, separateAll, separate, SEP, footprint, moveTree, placeAny, foldToggle, foldCycle, packFold, unfold, FOCUS, LEADER, setLeader, isLeader, wsGo, wsTop, focusOpen, focusClose, focusHide, optimise, neighbour, leaderOpen, leaderKey, renderTree, addNode, spawnChild, tagsOf, setTags, retag, tagFilter, get TAG_FILTER() { return TAG_FILTER; }, newWeb, newSketch, newArtifactFromFile, sketchClear, RV, renderReview, rvGrade, rvReveal, FSRS, newArtifact, artPublish, htmlBlocks, tearOutBlock, boardAdopt, HOSTS, get INFO() { return INFO; }, MODE, rgKey, renderRanger, fuzzy, CMDS, palSearch, setTheme, sideTab, toggleDockTerm, get S() { return S; }, live, setView, G, ED, adopt, setMode, containerAt, kidsOf, stashed, findFolder, AGENT_TOOLS, jumpNode, removeNode, SAVE, NET, SESS, BARS, WAKE, get BOARD_ETAG() { return BOARD_ETAG; }, get BOOTED() { return BOOTED; }, unsaved, pageText: pageTextById, pageState, pageAnchors, pagePoint, pageEdit, pageSetText, FR, frFocus, frSchedule, frUpdate, frAdopt, frWhenBuf, frOpenToday, frFileOpen, fsMv, noteOpen, dirty, boardChanged, changeCount, netKick, termTheme, pickShell, shellDefault, webUrlOk, AcpBackend, newAgentCard, lineDiff, elicitForm };  // for tests and debugging
Object.assign(window.__canvas, { reviveAll, agentsDetached, ATTN_SIG, attnFocus, attnSeen, MODE, artHead, artMount, dbLoad, keyContext, keyInterior, leaveCard, hintsOpen, hintsClose, HINTS, ARR, arrangeOpen, cardActions, KC, focusMove, graphMove });
Object.defineProperty(window.__canvas, 'activeId', { get: () => activeId });   // Object.assign would copy a getter's value once
Object.defineProperty(window.__canvas, 'spaceHeld', { get: () => space });
Object.assign(window.__canvas, { DESK, deskGo, deskSend, deskList, deskAt, deskPin, deskDelete, deskOff, deskPinned, serialize, activate, viewKey,
  OVL, RING, OVW, deskTile, deskPromote, deskSticky, deskLayout, deskOpenFolder, attnNext, attnBad, ovlToggle, ovlSend, ovwOpen, ringOpen, deskItems,
  deskPlace, deskBack, deskColumns, columnsShow, deskColumnOf, deskRevert, deskSaveState, deskDescribe, WIN, perspSwitch,
  deskQuery, deskQueryParse, deskQuerySet, deskQueryTick, MOTION, LOD, WHEEL, FLIP, TAP, FTOUCH, KM4, kmFlush, frKeymaps, settle });
Object.defineProperty(window.__canvas, 'lastLod', { get: () => lastLod });
Object.assign(window.__canvas, { pickChip, pdfFromPath, pdfsOnCanvas, pdfText, pdfSel, pdfQuote, pdfFind, pdfGo, pdfWhere, pdfPeek, peekGo, pdfUrl, jumpRef, selectionOf, pipeFrom, sketchSvg, sketchPng, sketchCopy, sketchInk, badgeOf });

boot();
