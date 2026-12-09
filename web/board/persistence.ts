import { authBar, backoff, bar, barClear, bootFetch, type BootFetched, NET, netKick, netSet } from './connection';
import { INFO } from './rpc';
import { cancelCardFlight, snapshotText } from '../canvas/camera';
import { badgeOf, mount, place, placeFrame, renderTree, updateAllTitles } from '../canvas/cards';
import { renderLinks } from '../canvas/edges';
import { renderInk } from '../canvas/ink';
import { depthOf, relayout, restack } from '../canvas/layout';
import { dbFlush, HOSTS, refreshBlockCards } from '../cards/artifact';
import { imgUrl } from '../cards/images';
import { pdfClose } from '../cards/pdf';
import { $, store } from '../core/dom';
import { BOARD_CAM, BOARD_ETAG, BOOTED, FR, frameList, live, nodeList, pathOf, S, setBoardEtag, setStoredCamera } from '../core/state';
import { frBufNow, frRebindPage, frRelease, frSnapRefresh, frUnmount } from '../pages/edwin';
import { scheduleCrossRefresh } from '../pages/links';
import { RO_FILE, roRender, roText } from '../pages/readonly';
import { pageTextFull } from '../pages/text-doc';
import { deskApply, deskAt, deskList, deskPinned, deskRecord, deskRefresh, deskShapeDelta, deskSlotsFix, deskUnapply } from '../places/desks';
import { FOCUS, focusClose, focusGeometry, focusRememberRect } from '../places/focus';
import { manualNodes, manualNodesOf, perspBuild, perspChip, perspClear, perspCur } from '../places/perspectives';
import { ovlHide, ringRecord } from '../places/ring';
import { WS, wsApply } from '../places/workspace';
import { toast } from '../shell/chrome';
import { ED, edSyncPage } from '../views/editor';
import { hashRestore, RG } from '../views/navigator';
import { syncArtifactViews } from '../views/switch';

// ------------------------------------------------------------------ persistence
export let saveT: number | null = null, camT: number | null = null;
export function clearSaveTimer(): void { saveT = null; }
export let ADOPTING = false;   // applying another tab's board: nothing in it is this tab's edit
export function dirty() { if (!S || ADOPTING) return; clearTimeout(saveT); saveT = setTimeout(() => { saveT = null; save(); }, 500); }
// Resolve once at boot, not during a reconnect to a potentially different server.
export let boardScope = '';
export function bindBoardScope(b: Board, etag: string | null) {
  // Two tabs migrating the same legacy revision agree without a migration PUT.
  // Each new seed gets its own identity, including a reset at the same path.
  b.boardId ||= etag && etag !== '"empty"' ? 'legacy:' + etag : crypto.getRandomValues(new Uint32Array(4)).join('-');
  boardScope = JSON.stringify([INFO!.board || INFO!.host, b.boardId]);
}
const camKey = () => 'wb-cam-' + boardScope;
export function camLoad(): Cam | null { try { const c = JSON.parse(store.get(camKey())!) as Cam; if ([c.x, c.y, c.z].every(Number.isFinite) && c.z > 0) return { x: c.x, y: c.y, z: c.z }; } catch {} return null; }
export function dirtyCam() { clearTimeout(camT); camT = setTimeout(() => store.set(camKey(), JSON.stringify(S.cam)), 400); }
// The view is per device too (F-A22): the entered workspace, the focus tabs and the
// perspective. The board keeps none of them, and inside a perspective it keeps the manual layout, so another device
// opens the board as it was made.
const VIEW_KEYS = ['view', 'ws', 'focusTabs', 'persp', 'manual', 'edPage'];
export const viewKey = () => 'wb-view-' + boardScope;
export function viewLoad(): Partial<BoardViewState> | null { try { const v: unknown = JSON.parse(store.get(viewKey())!); if (v && typeof v === 'object') return v as Partial<BoardViewState>; } catch {} return null; }
let viewSaveDeferred = false;
export function viewSave() {
  if (!S || !BOOTED) return;
  if (ADOPTING) { viewSaveDeferred = true; return; }
  store.set(viewKey(), JSON.stringify({ view: S.view, ws: S.ws || null, focusTabs: S.focusTabs || [], persp: perspCur(), desk: DESK.cur, prevDesk: DESK.prev, scratch: DESK.scratch, deskCams: DESK.cams, ring: RING.list, overlay: OVL.ids }));
  winSave();
}
// Desks (§10.8): the current desk, the one before it, the scratch desks and a camera per desk are this device's. snap is the
// Board's geometry while another desk is shown; mem is that desk's members. smart is the attention desk while it is shown;
// promoted and relay are what a promote changed on the Board, settled when the desk is left (D2).
export const DESK: { cur: number; prev: number | string; snap: PerspSnapshot | null; mem: Set<string>; scratch: Desk[]; cams: Record<string, Cam>; shapeIn: Map<string, string>; shapeOld: Set<string>; smart: Desk | null; tiled: string; promoted: Set<string>; relay: Set<string>; resizeT?: number } = { cur: 0, prev: 0 as number | string, snap: null as PerspSnapshot | null, mem: new Set<string>(), scratch: [] as Desk[], cams: {} as Record<string, Cam>, shapeIn: new Map<string, string>(), shapeOld: new Set<string>(), smart: null as Desk | null, tiled: '', promoted: new Set<string>(), relay: new Set<string>() };
// D3: one desk per window. A window keeps its own desk in sessionStorage, over the device's. The windows
// of this browser on one board tell each other which desk they show on a BroadcastChannel: going to a desk another window
// shows swaps the two (xmonad's greedyView), and when two windows come up on one desk the one opened later gives way. A
// send to a desk another window shows goes to that window, and the scratch desks follow the window that changed them.
// The Board (0) and the perspectives may be in any number of windows.
type DeskWinPost<M = DeskWinMsg> = M extends DeskWinMsg ? Omit<M, 'win' | 'since'> : never;
export const WIN = { id: Math.random().toString(36).slice(2, 10), since: Date.now(), ch: null as BroadcastChannel | null, seen: new Map<string, { desk: number; since: number }>(), told: '', toldScratch: '', swapping: false,
  others(slot: number): boolean { return !!this.who(slot); },
  who(slot: number): string | null { if (!slot) return null; for (const [id, w] of this.seen) if (w.desk === slot) return id; return null; },
  post(m: DeskWinPost): void { try { this.ch?.postMessage({ ...m, win: this.id, since: this.since }); } catch {} } };
const winKey = () => 'wb-desk-' + boardScope;
export function winLoad(): Partial<BoardWinState> | null { try { const v: unknown = JSON.parse(sessionStorage.getItem(winKey())!); if (v && typeof v === 'object') return v as Partial<BoardWinState>; } catch {} return null; }
function winSave() {
  try { sessionStorage.setItem(winKey(), JSON.stringify({ desk: DESK.cur, prevDesk: DESK.prev })); } catch {}
  const d = String(DESK.cur); if (d !== WIN.told) { WIN.told = d; WIN.post({ t: 'desk', desk: DESK.cur }); }
  const sc = JSON.stringify(DESK.scratch); if (sc !== WIN.toldScratch) { WIN.toldScratch = sc; WIN.post({ t: 'scratch', list: DESK.scratch }); }
}
// The recent-places ring (desks, focus tabs, views) and the scratch overlay's cards are this device's too (D2).
export const RING = { list: [] as PlaceKey[], on: false, sel: 1 };
export const OVL = { ids: [] as string[], on: false, saved: {} as Record<string, { x: number; y: number; w: number; h: number; in: string | null }> };
// A read-only page (no edwind: roMountPage) keeps its text and anchors on the node; each save refreshes the anchors'
// quotes, which relocate() reads when the board loads, and drops the unlabelled ones no ink or reference uses.
export function syncBuffers() {
  if (FR.on) return;
  for (const n of nodeList()) {
    if (n.kind !== 'buffer' || n.buf || !n.anchors?.length) continue;
    const doc = n.text || '';
    const used = new Set(S.strokes.filter(s => s.owner === n.id && s.aid).map(s => s.aid));
    for (const r of S.nodes ? Object.values(S.nodes) : []) if (r.kind === 'ref' && r.src?.node === n.id && r.src.aid) used.add(r.src.aid);
    n.anchors = n.anchors.filter(a => a.label || used.has(a.id)).map(a => ({
      id: a.id, label: a.label, pos: a.pos, quote: doc.slice(a.pos, a.pos + 24), prefix: doc.slice(Math.max(0, a.pos - 16), a.pos),
    }));
  }
}
export function serialize(): string {
  syncBuffers(); if (DESK.cur) deskRecord();
  const nodes = manualNodes(), shapes = DESK.snap ? S.shapes.map(sh => { const d = deskShapeDelta(sh); return d ? { ...sh, x: sh.x! + d[0], y: sh.y! + d[1] } : sh; }) : S.shapes;
  // JSON.stringify walks one board record and all its children before the next.
  // Only direct fields of that record are runtime slots; its children can contain user JSON.
  let record: unknown;
  return JSON.stringify(S, function (this: unknown, k: string, v: unknown) {
    if (this === S) { if (VIEW_KEYS.includes(k)) return undefined; if (k === 'nodes') return nodes; if (k === 'shapes') return shapes; if (k === 'cam') return BOARD_CAM; }
    if (this === nodes || this === S.strokes || this === shapes || this === S.edges) record = v;
    return k.startsWith('_') && (this === record || this === S || this === S.dockTerm) ? undefined : v;
  });
}
// One PUT in flight: each 204 carries the ETag the next PUT's If-Match needs (30 §2.3).
export const SAVE: SaveState = { busy: false, again: false, paused: null, pending: false, err: 0, theirs: null, lastJson: null, recheck: null, retryT: null, leaving: false, dbQueue: new Set() };
export function save(): void {
  if (!S || !BOOTED) return;
  if (DESK.cur) { deskRecord(); viewSave(); }   // a scratch desk's rectangles live in the view
  if (SAVE.paused) { SAVE.pending = true; if (NET.state === 'signed_out') authBar(); return; }
  if (SAVE.busy) { SAVE.again = true; return; }
  const json = serialize();
  if (json === SAVE.lastJson) { SAVE.pending = false; SAVE.err = 0; barClear('save'); return; }   // nothing to write: a pan, a re-layout that changed nothing, or an edit undone before its retry
  SAVE.busy = true; SAVE.pending = true; clearTimeout(SAVE.retryT);
  fetch('/api/board', { method: 'PUT', redirect: 'manual', cache: 'no-store', headers: { 'Content-Type': 'application/json', 'If-Match': BOARD_ETAG! }, body: json })
    .then(async r => {
      if (r.status === 204) { setBoardEtag(r.headers.get('ETag')); SAVE.lastJson = json; SAVE.err = 0; SAVE.pending = SAVE.again; barClear('save'); if (FR.hold.size) frRelease(json); return; }
      if (r.type === 'opaqueredirect' || r.status === 401) { SAVE.paused = 'auth'; return netSet('signed_out'); }
      if (r.status === 412) {
        const theirs = (await r.json().catch(() => ({}))).etag;
        if (snapOnly(json)) { SAVE.recheck = theirs || 'stale'; SAVE.again = false; return; }   // only a page snapshot: take their board (boardChanged, below)
        SAVE.theirs = theirs; SAVE.paused = 'conflict'; return conflictBar();
      }
      throw new Error((await r.json().catch(() => ({}))).error || 'HTTP ' + r.status);
    })
    .catch(e => { SAVE.err++; SAVE.again = false; bar('save', 'Board not saved: ' + e.message + '. Retrying…'); SAVE.retryT = setTimeout(save, backoff(SAVE.err)); netKick(); })
    .finally(() => {
      SAVE.busy = false;
      if (SAVE.again && !SAVE.paused) { SAVE.again = false; save(); }
      if (SAVE.recheck) { const e = SAVE.recheck; SAVE.recheck = null; boardChanged(e); }
    });
}
// A change not yet on disk, including one still inside the 500 ms debounce (SAVE.pending misses those).
export const changed = (): boolean => (saveT !== null || SAVE.pending) && serialize() !== SAVE.lastJson;
export const unsaved = (): boolean => !!SAVE.paused || changed();
export function changeCount(): number {   // this tab's changes against the board it last loaded or saved
  const a: Board = JSON.parse(serialize()), b: Partial<Board> = JSON.parse(SAVE.lastJson || '{}'), an = a.nodes || {}, bn = b.nodes || {};
  let c = 0;
  for (const id of new Set([...Object.keys(an), ...Object.keys(bn)])) if (JSON.stringify(an[id]) !== JSON.stringify(bn[id])) c++;
  for (const k of ['edges', 'strokes', 'shapes'] as const) if (JSON.stringify(a[k] || []) !== JSON.stringify(b[k] || [])) c++;
  return c;
}
function conflictBar() {
  const c = changeCount();
  bar('conflict', `The board changed in another tab or device. This tab: ${c} change${c === 1 ? '' : 's'}; server: newer.`, [
    ['Load it', () => { SAVE.leaving = true; location.reload(); }],
    ['Overwrite with this tab', () => { setBoardEtag(SAVE.theirs); SAVE.paused = null; SAVE.lastJson = null; barClear('conflict'); save(); dbFlush(); }],
  ]);
}
// A frames-mode page caches its first lines on the node (snap, F-A27). It is derived from the page's file, so a tab whose
// only change is a snap is clean for another tab's board: it takes that board instead of showing the conflict bar. A
// page's buf that only followed a rename edwind made (frMoved) counts the same way: ids compare as they are now.
const noSnap: (j: string | null | undefined) => string = j => JSON.stringify(JSON.parse(j || '{}'), (k, v) => (k === 'snap' ? undefined : k === 'buf' ? frBufNow(v) : v));
const snapOnly = (json = serialize()): boolean => FR.on && !SAVE.paused && SAVE.lastJson != null && noSnap(json) === noSnap(SAVE.lastJson);
// /rpc board{etag}: another tab or device saved (F-A7). Each (re)connect brings one with the board's tag then, which
// catches a save made before this tab's /rpc was subscribed: after its boot GET, or while it was disconnected.
export async function boardChanged(etag: string | null): Promise<void> {
  if (!BOOTED || etag === BOARD_ETAG) return;   // our own save
  if (SAVE.busy) { SAVE.recheck = etag; return; }          // our PUT's 204 may carry this very ETag
  if (unsaved() && !snapOnly()) { if (SAVE.paused !== 'auth') { SAVE.theirs = etag; SAVE.paused = 'conflict'; conflictBar(); } return; }
  let b: BootFetched<Board>; try { b = await bootFetch<Board>('/api/board'); } catch { return netKick(); }
  if (b.etag === BOARD_ETAG || b.body?.v !== 5) return;
  if (unsaved() && !snapOnly()) { SAVE.theirs = b.etag; SAVE.paused = 'conflict'; return conflictBar(); }
  if (b.body.boardId && b.body.boardId !== S.boardId) {
    SAVE.paused = 'conflict';
    bar('conflict', 'A different board is now served here. Reload to switch boards.', [['Reload', () => location.reload()]]);
    return;
  }
  boardAdopt(b.body); setBoardEtag(b.etag);
  // snapOnly() took their board as one that follows the renames this tab heard of; one saved by a tab that followed
  // fewer (only the pages it had open) is made to follow them here, and saved.
  if (FR.on) { let moved = false; for (const n of nodeList()) if (n.kind === 'buffer' && n.buf && frBufNow(n.buf) !== n.buf) { n.buf = frBufNow(n.buf); moved = true; } if (moved) dirty(); }
}
function prunePlaces(b: Board, gone: Set<string>) {
  if (b.treeClosed) for (const id of gone) delete b.treeClosed[id];
  if (b.edPage && gone.has(b.edPage)) delete b.edPage;
  if (b.rgBookmarks) for (const [k, dir] of Object.entries(b.rgBookmarks)) {
    if (gone.has(dir) || dir.startsWith('proc:') || dir.startsWith('unit:')) delete b.rgBookmarks[k];
  }
}
// Older boards stored live PTY reports. The next attachment learns them from the hub.
function dropPtyReports(n: TermNode & { fg?: string; cwdLive?: string }): void {
  delete n.fg;
  delete n.cwdLive;
}

// Clean the incoming board before mounting or reconciling live objects. Removing
// a retired card here must never run a command or kill a session.
export function cleanBoard(b: Board, scratch?: Desk[]) {
  const legacy = b as Board & { chat?: unknown; fs?: unknown };
  const original = b.nodes;
  const gone = new Set<string>();
  if (legacy.chat && !b.nodes.chat) gone.add('chat');
  delete legacy.chat; delete legacy.fs;
  if (b.dockTerm) dropPtyReports(b.dockTerm);
  for (const id in b.nodes) {
    const n = b.nodes[id], kind: string = n.kind;
    if (n.kind === 'term') dropPtyReports(n);
    if (n.kind === 'artifact') { const old = n as ArtifactNode & { grants?: unknown; grantRevision?: unknown }; delete old.grants; delete old.grantRevision; }
    if (kind === 'op' || kind === 'agent' || kind === 'repl' || (n.kind === 'frame' && ['proc', 'unit'].includes(n.derived || ''))
      || (n.kind === 'ghost' && ('procPid' in n || 'unitName' in n))) gone.add(id);
  }
  // Restore folders stashed by older perspective saves, after recording any retired
  // generated folders but before examining the restored cards for references.
  if (b.manual && b.persp && b.persp !== 'manual') b.nodes = manualNodesOf(original, b.manual);
  if (gone.size) {
    // References can themselves be referenced. Walk reverse links once, including chains.
    const refs = new Map<string, string[]>();
    for (const id in b.nodes) {
      const n = b.nodes[id]; if (n.kind !== 'ref' || !n.src?.node) continue;
      const ids = refs.get(n.src.node);
      if (ids) ids.push(id); else refs.set(n.src.node, [id]);
    }
    for (const id of gone) for (const ref of refs.get(id) || []) gone.add(ref);
  }
  prunePlaces(b, gone); // retired navigator addresses need no matching card
  if (!gone.size) return gone;
  for (const s of b.strokes || []) if (s.owner && gone.has(s.owner)) {
    const owner = b.nodes[s.owner] || original[s.owner];
    if (owner) for (const p of s.pts) { p[0] += owner.x; p[1] += owner.y; }
    s.owner = null; delete s.aid;
  }
  for (const s of b.shapes || []) {
    if (s.in && gone.has(s.in)) delete s.in;
    for (const end of ['a', 'b'] as const) {
      const bind = s[end]; if (!bind || !gone.has(bind.id)) continue;
      const owner = b.nodes[bind.id] || original[bind.id];
      if (owner) { s[end === 'a' ? 'x1' : 'x2'] = owner.x + bind.dx; s[end === 'a' ? 'y1' : 'y2'] = owner.y + bind.dy; }
      delete s[end];
    }
  }
  for (const id of gone) delete b.nodes[id];
  for (const desks of [b.desks, scratch]) if (Array.isArray(desks)) for (const d of desks) {
    if (d?.members) for (const id of gone) delete d.members[id];
    if (d?.saved?.members) for (const id of gone) delete d.saved.members[id];
  }
  for (const id in b.nodes) {
    const n = b.nodes[id];
    for (const key of ['in', 'spawnFrom', 'agg'] as const) if (n[key] && gone.has(n[key])) delete n[key];
    if (n.kind === 'frame' && n.owner && gone.has(n.owner)) delete n.owner;
    if (n.kind === 'buffer' && n.artifactOf && gone.has(n.artifactOf)) delete n.artifactOf;
    if (n.kind === 'artifact' && n.block && gone.has(n.block.page)) delete n.block;
    if (n.kind === 'ghost' && n.alias && gone.has(n.alias)) delete n.alias;
    if (n.kind === 'ghost' && n.hardlink && gone.has(n.hardlink)) delete n.hardlink;
    if (n.kind === 'image' && n.at && gone.has(n.at.node)) delete n.at;
  }
  if (b.edges) b.edges = b.edges.filter(e => !gone.has(e.from) && !gone.has(e.to));
  if (b.sticky) b.sticky = b.sticky.filter(id => !gone.has(id));
  return gone;
}
// A clean tab takes another tab's board in place: nodes, links and ink. The camera and the view stay this device's: a tab
// inside a perspective goes back to the manual layout, takes the board, and builds its perspective again over it.
export function boardAdopt(b: Board): void {
  ADOPTING = true;
  try {
    const p = perspCur(); if (p !== 'manual') { perspClear(); S.persp = 'manual'; }
    ovlHide();
    const dk = deskAt(DESK.cur); if (dk) deskUnapply();   // the same for a desk: take the Board, then stand the desk up again
    const gone = cleanBoard(b, DESK.scratch);
    if (gone.size) {
      prunePlaces(S, gone);
      OVL.ids = OVL.ids.filter(id => !gone.has(id));
      RING.list = RING.list.filter(k => !k.startsWith('tab:') || !gone.has(k.slice(4)));
      viewSaveDeferred = true;
    }
    const cur = S.nodes; let roChanged = false, edStale = false, edRebound = false;
    for (const id of Object.keys(cur)) if (!b.nodes?.[id] || b.nodes[id].kind !== cur[id].kind || b.nodes[id].kind === 'term' && b.nodes[id].backend !== (cur[id] as TermNode).backend) { unmountQuiet(id); delete cur[id]; }
    for (const [id, nn] of Object.entries(b.nodes || {})) {
      const o = cur[id];
      if (!o) { cur[id] = nn; continue; }
      const was = o.kind === 'buffer' ? o.text : undefined, wasSnap = o.kind === 'buffer' ? o.snap : undefined, wasBuf = o.kind === 'buffer' ? o.buf : undefined;
      for (const k of Object.keys(o)) if (!k.startsWith('_') && !(k in nn)) delete (o as Partial<BoardNode>)[k as keyof BoardNode];
      Object.assign(o, nn);   // in place: the mounted card's closures hold this object
      if (o.kind === 'buffer') {
        const rebound = (wasBuf && frBufNow(wasBuf)) !== (o.buf && frBufNow(o.buf));
        const textChanged = was !== o.text || wasSnap !== o.snap || wasBuf !== o.buf;
        if (!FR.on) roRender(o);
        else if (rebound) frRebindPage(o);
        else if (textChanged) frSnapRefresh(o);
        roChanged ||= textChanged;
        if (ED.node === o) { edRebound = rebound; edStale = textChanged; }
      }
    }
    S.views = b.views || {}; S.rgBookmarks = b.rgBookmarks; RG.bm = b.rgBookmarks || {};
    const inkOwners = new Set<string | null>();
    for (const s of S.strokes) inkOwners.add(s.owner); // repaint even if the owner's last stroke was erased
    S.edges = b.edges || []; S.strokes = b.strokes || []; S.shapes = b.shapes || []; if (Array.isArray(b.desks)) S.desks = b.desks; else delete S.desks; if (Array.isArray(b.sticky)) S.sticky = b.sticky; else delete S.sticky; setStoredCamera(b.cam);
    deskSlotsFix();
    frameList().filter(f => !live[f.id]).sort((x, y) => depthOf(x) - depthOf(y)).forEach(mount);
    nodeList().filter(n => !live[n.id]).forEach(mount);
    syncArtifactViews();
    frameList().forEach(placeFrame); nodeList().forEach(place);
    frameList().sort((x, y) => depthOf(y) - depthOf(x)).forEach(f => relayout(f));
    if (p !== 'manual') { perspBuild(p); S.persp = p; perspChip(); wsApply(false); }
    else if (WS.cur && gone.has(WS.cur)) wsApply(false);
    if (dk) { const d = dk.smart ? dk : deskList().find(x => x === dk || (deskPinned(x) && x.slot === dk.slot)); if (d) { if (d.smart) DESK.smart = d; deskApply(d); } }   // a pinned desk comes back as the other device saved it
    deskRefresh(true);
    const focused = FOCUS.cur && S.nodes[FOCUS.cur];
    if (focused) { focusRememberRect(focused); focusGeometry(focused); }
    refreshBlockCards();   // a page the other tab removed, restored or rewrote
    if (roChanged) scheduleCrossRefresh();   // backlinks and the views over the pages, as a local edit does
    restack(); updateAllTitles(); renderTree(); renderLinks();
    for (const s of S.strokes) inkOwners.add(s.owner);
    inkOwners.forEach(renderInk);
    SAVE.lastJson = serialize();
    edSyncPage(edRebound, edStale);
  } finally { ADOPTING = false; }
  if (viewSaveDeferred) { viewSaveDeferred = false; ringRecord(); viewSave(); }
  hashRestore('board');
}
function unmountQuiet(id: string): void {   // the card went in another tab: drop it here without killing its session
  cancelCardFlight(id);
  focusClose(id);
  const L = live[id]; if (!L) return;
  pdfClose(L); L.backend?.dispose?.(); L.ro?.disconnect(); L.term?.dispose(); if (L.frame?.contentWindow) HOSTS.delete(L.frame.contentWindow);
  if (FR.on) frUnmount(id);
  L.el.remove(); delete live[id];
}

// ------------------------------------------------------------------ export (JSON Canvas 1.0)
type JsonCanvasNode = { id: string; type: 'group' | 'text' | 'link'; x: number; y: number; width: number; height: number; label?: string; text?: string; url?: string; color?: string };
export async function toJsonCanvas(): Promise<string> {
  const nodes: JsonCanvasNode[] = [], edges: { id: string; fromNode: string; toNode: string; label: string; color?: string }[] = [];
  const all = [...frameList(), ...nodeList()];
  const texts = new Map(await Promise.all(all.filter(n => n.kind === 'buffer').map(async n =>   // at once: one wait for the board, not one per page
    [n.id, await pageTextFull(n).catch(() => `> ${n.buf}: only its first lines are here (${RO_FILE})\n\n${roText(n)}`)] as const)));
  for (const n of all) {
    const base = { id: n.id, x: Math.round(n.x), y: Math.round(n.y), width: Math.round(n.w), height: Math.round(n.h) };
    if (n.kind === 'frame') nodes.push({ ...base, type: 'group', label: n.name });
    else if (n.kind === 'buffer') nodes.push({ ...base, type: 'text', text: texts.get(n.id)! });
    else if (n.kind === 'image' && n.blob) nodes.push({ ...base, type: 'link', url: location.origin + imgUrl(n) });
    else if (n.kind === 'ref') nodes.push({ ...base, type: 'text', text: `> from ${n.srcLabel}\n\n\`\`\`\n${n.text}\n\`\`\``, color: '6' });
    else nodes.push({ ...base, type: 'text', text: `**${pathOf(n.id)}** · ${badgeOf(n)}\n\n\`\`\`\n${snapshotText(n, 30)}\n\`\`\``, color: '4' });
  }
  for (const e of S.edges) edges.push({ id: e.id, fromNode: e.from, toNode: e.to, label: e.type, color: ({ spawn: '2', pipe: '5', ref: '6' } as Record<string, string | undefined>)[e.type] });
  return JSON.stringify({ nodes, edges }, null, 2);
}

export function registerPersistence(): void {
  $('#ex-close')!.onclick = () => { $('#export-box')!.hidden = true; };
  $('#ex-copy')!.onclick = () => { const t = $('#ex-text') as HTMLTextAreaElement; try { navigator.clipboard.writeText(t.value).then(() => toast('Copied JSON Canvas'), () => { t.select(); toast('Press Ctrl-C to copy'); }); } catch { t.select(); } };
  $('#ex-dl')!.onclick = () => {
    const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([($('#ex-text') as HTMLTextAreaElement).value], { type: 'application/json' }));
    a.download = 'board.canvas'; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  };
}
