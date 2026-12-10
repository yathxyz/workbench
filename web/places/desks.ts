import { SESS } from '../board/connection';
import { ADOPTING, boardScope, DESK, dirty, dirtyCam, OVL, RING, viewSave, WIN, winLoad } from '../board/persistence';
import { attnCount, attnItems } from '../board/shell-tools';
import { n0 } from '../board/tools';
import { animateTo, applyCam, cam, camArea, camStop, fitAll } from '../canvas/camera';
import { renderTree, updateAllTitles } from '../canvas/cards';
import { renderLinks } from '../canvas/edges';
import { ancestors, depthOf, descendants, GAP, LABEL_H, moveTree, placeAny, relayout, relayoutInner, restack, SEP,
  separate, stashed } from '../canvas/layout';
import { jumpNode } from '../canvas/nodes';
import { ignoreRemoval, rememberRemoval } from '../canvas/removal';
import { clearLayoutUndo, pickChip, pickClear, PICKED } from '../canvas/selection';
import { tagsOf } from '../canvas/tags';
import { $, clamp, el } from '../core/dom';
import { activeId, BOOTED, clean, frameList, live, nodeList, pathOf, S } from '../core/state';
import { hostByUrl, hostOf } from './filesystem';
import { FOCUS, focusGeometry, focusHide, focusOpen, focusRememberRect } from './focus';
import { PERSP, PERSP_NAMES, perspCur, perspSet, perspSwitch } from './perspectives';
import { ovlHide, placeOk, RING_MAX, ringNote } from './ring';
import { WS, wsApply } from './workspace';
import { activeFolderOf, leaderName, LEADERS } from '../shell/actions';
import { MODE, toast } from '../shell/chrome';
import { askName } from '../shell/palette';
import { runCommand } from '../shell/view-commands';
import { addrOf, hashCancelRestore, renderRanger } from '../views/navigator';
import { setView, VIEW } from '../views/switch';

// ---- desks (DESIGN §10.8, D1): named arrangements of some cards, switched as i3 switches workspaces. Desk 0 is the Board,
// the only geometry in the board's nodes. On another desk its members stand at the desk's own rectangles (a folder brings
// what it holds) and every other item is hidden as a deck's cards are. The Board's geometry waits in DESK.snap, so a save
// writes the Board whichever desk is shown, and leaving the desk puts it back. Pinned desks are records in the board
// (S.desks); scratch desks are this device's until pinned, and go when they are left empty.
const DESK_MAX = 8;
const isDeskSlot = (slot: unknown): slot is number => typeof slot === 'number' && Number.isInteger(slot) && slot >= 1 && slot <= DESK_MAX;
// Keep the first valid desk for each slot, without copying an already valid list.
export function validDesks(desks: Desk[]): Desk[] {
  let slots = 0, kept: Desk[] | undefined;
  for (let i = 0; i < desks.length; i++) {
    const d = desks[i], bit = isDeskSlot(d?.slot) ? 1 << d.slot : 0;
    if (!bit || (slots & bit) || !d.members || typeof d.members !== 'object' || Array.isArray(d.members) || d.smart) {
      kept ??= desks.slice(0, i);
      continue;
    }
    slots |= bit;
    kept?.push(d);
  }
  return kept ?? desks;
}
export function deskList(): Desk[] { return [...(S.desks || []), ...DESK.scratch].sort((a, b) => a.slot - b.slot); }
export function deskAt(slot: number): Desk | null { return slot === 9 ? DESK.smart : isDeskSlot(slot) ? (S.desks || []).find(d => d.slot === slot) || DESK.scratch.find(d => d.slot === slot) || null : null; }
export const deskPinned = (d: Desk | null | undefined): boolean => !!d && (S.desks || []).includes(d);
export const deskName = (d: Desk | null | undefined): string => d ? d.slot + (d.name && d.name !== String(d.slot) ? ' ' + d.name : '') : '0 Board';
// The place the canvas shows: a desk's slot, or a perspective (D3: a perspective is a place of its own beside the Board,
// 'persp:NAME', which the previous-desk key, the ring and the pager go back to; the Board itself is always manual).
export const deskPlace = (): number | string => DESK.cur || (perspCur() !== 'manual' ? 'persp:' + perspCur() : 0);
export function deskBack() {
  const p = DESK.prev;
  if (typeof p === 'string' && p.startsWith('persp:')) return perspCur() === p.slice(6) ? deskGo(0) : perspSet(p.slice(6) as PerspName);
  if (typeof p === 'number') deskGo(p === deskPlace() ? 0 : p);
}
// A sticky card is on every desk at its Board place (D2); the scratch overlay's cards are on none until it is shown.
export const isSticky = (n: BoardNode): boolean => !!S.sticky?.includes(n.id);
export const ovlHas = (n: { id: string }): boolean => OVL.ids.includes(n.id), ovlOff = (n: BoardNode): boolean => !OVL.on && ovlHas(n);
function deskShown(n: BoardNode): boolean { const on = (m: BoardNode) => DESK.mem.has(m.id) || isSticky(m); return on(n) || (OVL.on && ovlHas(n)) || ancestors(n).some(on); }
export function deskOff(n: BoardNode): boolean { return !!DESK.cur && !deskShown(n); }
export function deskFree(): number { for (let s = 1; s <= DESK_MAX; s++) if (!deskAt(s)) return s; return 0; }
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
export function deskBoardOf(nodes: Record<string, BoardNode>): Record<string, BoardNode> {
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
export function deskShapeFrame(sh: Shape): BoardNode | null {
  if (sh.type === 'arrow') return null;
  if (sh.in) return S.nodes[sh.in] || null;
  if (DESK.shapeOld.has(sh.id)) return S.nodes[DESK.shapeIn.get(sh.id)!] || null;
  let best: BoardNode | null = null, bd = -1;
  for (const f of frameList()) if (!stashed(f) && shapeInside(sh, f)) { const d = depthOf(f); if (d > bd) { bd = d; best = f; } }
  return best;
}
export function deskShapeDelta(sh: Shape): [number, number] | null { const f = DESK.snap && deskShapeFrame(sh), p = f && DESK.snap!.pos[f.id]; return p && (p[0] !== f!.x || p[1] !== f!.y) ? [p[0] - f!.x, p[1] - f!.y] : null; }
// A shape absent during a desk switch missed deskUnapply/deskApply. Give it the same Board place and folder offset.
export function deskRestoreShape(sh: Shape, delta?: [number, number] | null, withFolder = true): void {
  if (DESK.snap) DESK.shapeOld.add(sh.id);
  if (sh.type === 'arrow') return;
  if (delta) { sh.x += delta[0]; sh.y += delta[1]; }
  const snap = DESK.snap; if (!snap) return;
  DESK.shapeIn.delete(sh.id);
  if (!withFolder) return;
  if (!sh.in) {
    let best: BoardNode | undefined, depth = -1;
    for (const id of DESK.mem) {
      const f = S.nodes[id], p = snap.pos[id]; if (f?.kind !== 'frame' || !p) continue;
      if (sh.x < p[0] || sh.y < p[1] - LABEL_H || sh.x + sh.w > p[0] + p[2] || sh.y + sh.h > p[1] + p[3]) continue;
      const d = boardAncestors(f).length; if (d >= depth) { best = f; depth = d; }
    }
    if (best) DESK.shapeIn.set(sh.id, best.id);
  }
  const offset = deskShapeDelta(sh);
  if (offset) { sh.x -= offset[0]; sh.y -= offset[1]; }
}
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

// Only an automatic prune after this capture can resurrect an emptied scratch desk.
const scratchPrunes = new WeakMap<Desk, Cam>();
export function captureScratchDeskRestore(d: Desk) {
  const slot = d.slot, before = scratchPrunes.get(d);
  const camera = slot === DESK.cur ? FOCUS.saved ?? { ...cam() } : DESK.cams[slot];
  return () => {
    const pruned = scratchPrunes.get(d);
    if (!pruned || pruned === before || d.slot !== slot || deskAt(slot)) return false;
    scratchPrunes.delete(d);
    DESK.scratch.push(d);
    DESK.cams[slot] ??= camera ?? pruned;
    return true;
  };
}

export function deskGo(slot: number, quiet?: boolean) {
  if (slot !== 0 && slot !== 9 && !isDeskSlot(slot)) return;
  if (slot === DESK.cur && perspCur() === 'manual') { if (!quiet) toast('Already on desk ' + deskName(deskAt(slot)) + '.'); return; }
  let d = slot === 9 ? deskAttention() : deskAt(slot), made = false;
  if (slot === 9 && !d) { toast('Nothing on the board needs a look: the attention desk is empty.'); return; }
  camStop(false); hashCancelRestore();
  if (VIEW !== 'canvas') setView('canvas');
  if (FOCUS.cur) focusHide();
  if (WS.cur) { WS.cur = null; WS.last = null; wsApply(false); }
  const from = DESK.cur, fromD = deskAt(from), fromPlace = deskPlace();
  const departureCam = DESK.cams[fromPlace] = { ...cam() };
  if (perspCur() !== 'manual') perspSwitch('manual');   // a perspective is left for the Board, which it never rewrote
  ovlHide();
  clearLayoutUndo(); pickClear();
  deskUnapply();
  if (fromD && !fromD.smart && !deskPinned(fromD) && !Object.keys(fromD.members).length) {
    // An empty scratch desk goes when left; a card removal can still hold its identity.
    scratchPrunes.set(fromD, departureCam);
    DESK.scratch = DESK.scratch.filter(x => x !== fromD);
    delete DESK.cams[from];
  }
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
export function deskReveal(n: BoardNode | null | undefined) { if (n && deskOff(n)) deskGo(0, true); }
export function deskTargets(): BoardNode[] { return (PICKED.size ? [...PICKED] : activeId ? [activeId] : []).map(id => S.nodes[id]).filter(Boolean); }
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
export function deskSend(slot: number, { follow = false, keep = false, items = null }: { follow?: boolean; keep?: boolean; items?: BoardNode[] | null } = {}): string {   // returns what it said (the agent tools read it)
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
export function deskJoin(n: BoardNode) {
  if (n.kind === 'ghost' || PERSP.building) return;
  const cur = deskAt(DESK.cur);
  if (cur && !(n.in && S.nodes[n.in] && deskShown(S.nodes[n.in]))) { if (n.in) delete n.in; cur.members[n.id] = null; DESK.mem.add(n.id); if (cur.layout) setTimeout(() => { if (deskAt(DESK.cur) === cur && deskSig() !== DESK.tiled) { deskArrange(); renderLinks(); } }, 0); }
  const p = n.spawnFrom && S.nodes[n.spawnFrom]; if (!p) return;
  for (const d of deskList()) if (d !== cur && p.id in d.members && !(n.id in d.members)) { const r = d.members[p.id]; d.members[n.id] = r ? [r[0] + n.x - p.x, r[1] + n.y - p.y, n.w, n.h] : null; }
}
export function deskNew() {
  const ns = deskTargets(), slot = deskFree(); if (!slot) return toast(`All ${DESK_MAX} desks are in use. ${LEADERS[leaderName()].label} d k deletes the shown one.`);
  askName(`Name desk ${slot}${ns.length ? ` (with ${ns.length} item(s))` : ''}`, '', v => {
    const d = { slot, name: clean(v || '').replace(/^node$/, '') || String(slot), members: {} }; DESK.scratch.push(d); deskAdd(d, ns); deskGo(slot);
  });
}
const SMART_NO = 'The attention desk is built from what needs a look: it has no name, pin or record of its own.';
export function deskRename() { const d = deskAt(DESK.cur); if (!d) return toast('The Board keeps its name.'); if (d.smart) return toast(SMART_NO); askName(`Name desk ${d.slot}`, d.name === String(d.slot) ? '' : d.name, v => { d.name = clean(v || '').replace(/^node$/, '') || String(d.slot); deskRefresh(); }); }
export function deskPin() {
  const d = deskAt(DESK.cur); if (!d) return toast('The Board is always in the board file.'); if (d.smart) return toast(SMART_NO);
  if (deskPinned(d)) { S.desks = S.desks!.filter(x => x !== d); delete d.saved; DESK.scratch.push(d); toast(`Desk ${deskName(d)} unpinned: on this device only, and gone when left empty.`); }
  else { DESK.scratch = DESK.scratch.filter(x => x !== d); (S.desks ||= []).push(d); deskKeep(d); toast(`Desk ${deskName(d)} pinned: it is saved in the board, and every device has it. ${LEADERS[leaderName()].label} d u reverts it to this state.`); }
  deskRefresh();
}
// D3: a pinned desk keeps a saved state (members, their places, the layout), as an activity in activities.el does. The
// desk changes as it is used; revert returns to that state, and leader d w makes the desk as it is now the saved state.
function deskKeep(d: Desk) { if (d.slot === DESK.cur) deskRecord(); d.saved = { members: JSON.parse(JSON.stringify(d.members)), ...(d.layout ? { layout: d.layout } : {}) }; }
export function deskSaveState() {
  const d = deskAt(DESK.cur); if (!d) return toast('The Board has no saved state: it is what the board file holds.'); if (d.smart) return toast(SMART_NO);
  if (!deskPinned(d)) return toast(`Desk ${deskName(d)} is on this device only: pin it (${LEADERS[leaderName()].label} d p) to keep a state it can revert to.`);
  deskKeep(d); deskRefresh(); toast(`Desk ${deskName(d)}: this is now the state ${LEADERS[leaderName()].label} d u reverts to.`);
}
export function deskRevert() {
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
export function deskDelete() {
  if (ignoreRemoval()) return;
  const d = deskAt(DESK.cur); if (!d) return toast('The Board cannot be deleted.'); if (d.smart) return toast(SMART_NO);
  const slot = d.slot, pinned = deskPinned(d), camera = { ...(FOCUS.saved || cam()) };
  deskGo(0, true);   // records the current rectangles before returning to the Board
  if (pinned) S.desks = S.desks!.filter(x => x !== d); else DESK.scratch = DESK.scratch.filter(x => x !== d);
  delete DESK.cams[slot];
  deskRefresh();
  rememberRemoval('desk ' + deskName(d), () => {
    const next = deskAt(slot) ? deskFree() : slot;
    if (!next) { toast('There is no free slot to restore this desk.'); return false; }
    d.slot = next;
    if (d.name === String(slot)) d.name = String(next);
    (pinned ? (S.desks ||= []) : DESK.scratch).push(d);
    DESK.cams[next] = camera;
    deskRefresh(true); viewSave();
  });
  toast(`Desk ${deskName(d)} removed. Its cards are still on the Board. Undo restores the desk.`);
}
export function deskAlso() {   // which desks hold the active item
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
export function deskHolds(d: Desk | null, n: BoardNode): boolean { return !d || n.id in d.members || isSticky(n) || (d.slot === DESK.cur ? ancestors(n) : boardAncestors(n)).some(a => a.id in d.members); }
// cards that need a look; a card kept in the hidden scratch overlay waits there until the overlay is shown
export function attnBad(): Set<string> { const out = new Set<string>(); try { for (const it of attnItems()) if (it.attn === 'bad' && it.n && S.nodes[it.n.id] && it.n.kind !== 'frame' && !ovlOff(S.nodes[it.n.id])) out.add(it.n.id); } catch {} return out; }
export function deskPager() {
  const st = $('#st-desk'); if (!st) return;
  st.replaceChildren(); const ds = deskList(), bad = attnBad(), here = deskPlace();
  const pv = typeof here === 'string' ? here : typeof DESK.prev === 'string' && placeOk(DESK.prev) ? DESK.prev : null;   // the perspective shown, or the one left last
  if (!ds.length && !DESK.cur && !bad.size && !pv) return;
  const attention = bad.size || DESK.cur === 9 ? deskAt(9) || { slot: 9, name: '!', smart: 'attn', members: {} } satisfies Desk : null;
  for (const d of [null, ...(pv ? ['persp' as const] : []), ...ds, ...(attention ? [attention] : [])]) {
    if (d === 'persp') {
      const b = el('button', 'dk persp' + (pv === here ? ' on' : ''), 'v ' + pv!.slice(6));
      const perspective = pv!.slice(6) as PerspName;
      b.title = `Perspective ${PERSP_NAMES[perspective]}: a place beside the Board, which it leaves as you made it`;
      b.dataset.slot = pv!; b.onclick = () => runCommand(`wb-persp-${perspective}`, 'quiet'); st.append(b); continue;
    }
    if (d && d !== attention && !isDeskSlot(d.slot)) continue;
    const slot = !d ? 0 : d === attention ? 9 : d.slot;
    const away = WIN.others(slot), b = el('button', 'dk' + (slot === here ? ' on' : '') + (d && !d.smart && !deskPinned(d) ? ' scratch' : '') + (d?.smart ? ' attn' : '') + (away ? ' away' : ''), d?.smart ? '9 !' : d ? deskName(d) : '0');
    const k = slot === 9 ? bad.size : [...bad].filter(id => deskHolds(d, S.nodes[id])).length;
    if (k) b.dataset.bad = k as any;   // any: the DOM keeps the count as its string
    b.title = (d?.smart ? `Desk 9: the attention desk, ${bad.size} card(s) that need a look, tiled` : d ? `Desk ${deskName(d)}: ${Object.keys(d.members).length} item(s)${deskPinned(d) ? ', pinned in the board' : ', this device only'}${d.layout ? ', ' + d.layout : ''}` : 'Desk 0: the Board') + (k && slot !== 9 ? `; ${k} need a look` : '') + (away ? '; shown in another window (going there swaps)' : '');
    const action = `wb-desk-${slot}`;   // exactly one of the registered numbered destinations
    b.dataset.slot = String(slot); b.onclick = () => runCommand(action); st.append(b);
  }
}
// boot: the desk this device was on, its scratch desks and cameras
export function deskRestore(view: Partial<BoardViewState> | null | undefined) {
  const w = winLoad(); if (w) view = { ...view, desk: w.desk, prevDesk: w.prevDesk };   // this window's desk, over the device's
  DESK.scratch = Array.isArray(view?.scratch) ? validDesks(view.scratch) : [];
  DESK.cams = view?.deskCams && typeof view.deskCams === 'object' ? view.deskCams : {};
  if (!Array.isArray(S.sticky)) delete S.sticky; else S.sticky = S.sticky.filter(id => S.nodes[id]);
  deskSlotsFix();
  DESK.prev = typeof view?.prevDesk === 'string' && PERSP_NAMES[view.prevDesk.slice(6) as PerspName] && view.prevDesk.startsWith('persp:') ? view.prevDesk : +view?.prevDesk! || 0;
  RING.list = Array.isArray(view?.ring) ? view.ring.filter(k => typeof k === 'string').slice(0, RING_MAX) : [];
  OVL.ids = Array.isArray(view?.overlay) ? view.overlay.filter(id => S.nodes[id] && S.nodes[id].kind !== 'frame') : [];
  const d = perspCur() === 'manual' && deskAt(+view?.desk! || 0); if (d) deskApply(d);
  deskRefresh(true);
}
// Join the other windows of this board, and yield a desk another window already shows.
export function winInit() {
  if (!boardScope || typeof BroadcastChannel !== 'function') return;
  try { WIN.ch = new BroadcastChannel('wb-desks-' + boardScope); } catch { return; }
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
    DESK.scratch = [...validDesks(m.list).filter(d => d.slot !== keep?.slot && !deskPinned(deskAt(d.slot))), ...(keep ? [keep] : [])];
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
export function tileRects(k: number, W: number, H: number, x0: number, y0: number): BoardRect[] {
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
export function deskTile(quiet?: boolean) {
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
export function deskLayout() {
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
export function deskColumns(quiet?: boolean) {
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
export function deskColumnOf(n: BoardNode | null | undefined): BoardNode | null { if (!n || deskAt(DESK.cur)?.layout !== 'columns') return null; const tops = new Set(deskTops()); return tops.has(n) ? n : ancestors(n).find(a => tops.has(a)) || null; }
// Scrolls along the row at zoom 1 just far enough to show column n whole (centred when it is wider than the view); at
// entry a saved camera keeps its place along the row.
export function columnsShow(n: BoardNode | null | undefined, saved?: Cam | null, animate = true) {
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
// Desk 9, the attention desk: the cards that need a look (Attention's bad items), tiled. It is built each time it is
// entered and lives in no record; a card that stops needing a look stays until the desk is left.
export function deskAttention(): Desk | null {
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
export function deskQueryParse(q: string): { neg: boolean; field: string; vals: string[] }[] | string {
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
export function deskQuery(q: string): string[] {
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
export function deskQueryAsk() {
  const d = deskAt(DESK.cur);
  if (d?.smart) return toast(SMART_NO);
  const slot = d ? d.slot : deskFree(); if (!slot) return toast(`All ${DESK_MAX} desks are in use. ${LEADERS[leaderName()].label} d k deletes the shown one.`);
  const edit = !!d && (!!d.query || !Object.keys(d.members).length);
  askName(edit ? `Query for desk ${deskName(d)} (e.g. kind:agent host:ex44, tag:review -state:done; empty: a plain desk again)` : `Query for a new desk ${slot} (e.g. kind:agent host:ex44, tag:review -state:done)`, d?.query || '', v => deskQuerySet(edit ? slot : deskFree(), String(v || '').trim()));
}
export function deskQuerySet(slot: number, q: string): string {   // returns what it said (the agent tool reads it)
  const say = (m: string) => (toast(m), m);
  if (!isDeskSlot(slot)) return say(`A query desk is one of desks 1-${DESK_MAX}.`);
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
export function deskPromote() {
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
export function deskSticky() {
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
export function deskOpenFolder() {
  const f = activeFolderOf(); if (!f) return toast('Pick a folder or something inside one.');
  const has = deskList().find(d => { const ids = Object.keys(d.members); return ids.length === 1 && ids[0] === f.id; });
  if (has) return deskGo(has.slot);
  const slot = deskFree(); if (!slot) return toast(`All ${DESK_MAX} desks are in use. ${LEADERS[leaderName()].label} d k deletes the shown one.`);
  const d: Desk = { slot, name: clean(f.name || '').replace(/^node$/, '') || String(slot), members: {} }; DESK.scratch.push(d);
  if (DESK.cur) { const r: BoardRect = [f.x, f.y, f.w, f.h]; d.members[f.id] = r; } else deskAdd(d, [f]);
  deskGo(slot);
}

export function registerDesks(): void {
  window.addEventListener('resize', () => { clearTimeout(DESK.resizeT); DESK.resizeT = setTimeout(() => { if (S && deskAt(DESK.cur)?.layout) deskArrange(); }, 250); });
}
