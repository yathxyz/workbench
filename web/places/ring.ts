import { ADOPTING, DESK, OVL, RING, viewSave } from '../board/persistence';
import { applyCam, cam, camArea } from '../canvas/camera';
import { activate } from '../canvas/cards';
import { renderLinks } from '../canvas/edges';
import { KIND_GLYPH, placeAny, restack } from '../canvas/layout';
import { pickClear } from '../canvas/selection';
import { $, el } from '../core/dom';
import { BOOTED, live, nextZ, nodesEl, S } from '../core/state';
import { attnBad, deskAt, deskGo, deskName, deskPlace, deskTargets, ovlHas, tileRects } from './desks';
import { FOCUS, focusHide, focusShow } from './focus';
import { PERSP_NAMES, perspCur, perspSet } from './perspectives';
import { leaderName, LEADERS } from '../shell/actions';
import { toast } from '../shell/chrome';
import { runCommand } from '../shell/view-commands';
import { viewById } from '../views/registry';
import { setView, VIEW } from '../views/switch';

// ---- the recent-places ring (leader w): desks, focus tabs and views, most recent first, as Alt-Tab is. w (or Tab, ↓)
// steps on, W (Shift-Tab, ↑) back, Enter or Space goes, a digit goes to that entry, Esc stays.
export const RING_MAX = 12;
const placeNow = (): PlaceKey => VIEW !== 'canvas' ? 'view:' + VIEW : FOCUS.cur ? 'tab:' + FOCUS.cur : typeof deskPlace() === 'string' ? deskPlace() as string : 'desk:' + DESK.cur;
export function placeOk(k: PlaceKey): boolean {
  const [t, v] = [k.slice(0, k.indexOf(':')), k.slice(k.indexOf(':') + 1)];
  return t === 'view' ? !!viewById(v) : t === 'tab' ? !!S.nodes[v] && FOCUS.tabs.includes(v) : t === 'persp' ? !!PERSP_NAMES[v as PerspName] && v !== 'manual' : t === 'desk' ? v === '0' || (+v === 9 ? attnBad().size > 0 : !!deskAt(+v)) : false;
}
function placeLabel(k: PlaceKey): string {
  const v = k.slice(k.indexOf(':') + 1);
  if (k.startsWith('view:')) return 'view · ' + (viewById(v)?.title || v);
  if (k.startsWith('tab:')) { const n = S.nodes[v]; return 'tab · ' + (KIND_GLYPH[n?.kind as NodeKind] || '') + ' ' + (n?.name || v); }
  if (k.startsWith('persp:')) return 'perspective · ' + v;
  return 'desk · ' + (+v === 9 ? '9 attention' : deskName(deskAt(+v)));
}
export function ringRecord(): boolean {
  const k = placeNow(); if (RING.list[0] === k) return false;
  RING.list = [k, ...RING.list.filter(x => x !== k)].slice(0, RING_MAX); return true;
}
export function ringNote() { if (S && BOOTED && !ADOPTING && ringRecord()) viewSave(); }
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
export function ringOpen() {
  ringNote(); RING.list = RING.list.filter(placeOk);
  if (RING.list.length < 2) return toast('No other place yet: go to a desk, a focus tab or a view first, and leader w comes back here.');
  RING.on = true; RING.sel = 1; ringRender();
}
function ringRender() {
  let box = $('#ring') as HTMLElement | null; if (!RING.on) { box?.remove(); return; }
  if (!box) { box = el('div'); box.id = 'ring'; document.body.append(box); }
  box.replaceChildren(...RING.list.map((k, i) => { const b = el('div', 'rg-item' + (i === RING.sel ? ' sel' : '') + (i === 0 ? ' now' : '')); const n = el('b'); n.textContent = i ? String(i) : '·'; b.append(n, placeLabel(k)); b.onclick = () => { RING.sel = i; runCommand('wb-ring-go'); }; return b; }));
}
export function ringStep(d: number) { RING.sel = (RING.sel + d + RING.list.length) % RING.list.length; ringRender(); }
export function ringDone(go: boolean) { const k = RING.list[RING.sel]; RING.on = false; ringRender(); if (go && k && RING.sel) ringGo(k); }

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
export function ovlToggle() { OVL.on ? ovlHide() : ovlShow(); }
export function ovlSend() {
  const ns = deskTargets().filter(n => n.kind !== 'frame'); if (!ns.length) return toast('Pick a card first (a folder does not go in the scratch overlay).');
  const out = ns.every(ovlHas);
  if (out) for (const n of ns) { if (OVL.on) ovlPut(n.id); OVL.ids = OVL.ids.filter(id => id !== n.id); }
  else { ovlHide(); for (const n of ns) if (!ovlHas(n)) OVL.ids.push(n.id); pickClear(); }
  if (!OVL.ids.length && OVL.on) { OVL.on = false; document.body.classList.remove('ovl-on'); }
  restack(); renderLinks(); viewSave();
  toast(out ? `${ns.length} card(s) out of the scratch overlay, back where they were.` : `${ns.length} card(s) in the scratch overlay (this device). ${LEADERS[leaderName()].label} x shows and hides it over any desk.`);
}
// What a save writes for the overlay's cards while it is shown: the places they had before.
export function ovlNodes(nodes: Record<string, BoardNode>): Record<string, BoardNode> {
  if (!OVL.on) return nodes;
  const out = { ...nodes };
  for (const [id, s] of Object.entries(OVL.saved)) { const n = out[id]; if (!n) continue; const c: BoardNode = { ...n, x: s.x, y: s.y, w: s.w, h: s.h }; if (s.in && out[s.in]) c.in = s.in; else delete c.in; out[id] = c; }
  return out;
}
