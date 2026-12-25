import { authBar, backoff, bar, barClear, BOARD_SCOPE_HEADER, bootFetch, type BootFetched, NET, netKick, netSet } from './connection';
import { cancelCardFlight, snapshotText } from '../canvas/camera';
import { badgeOf, mount, place, placeFrame, renderTree, updateAllTitles } from '../canvas/cards';
import { renderLinks } from '../canvas/edges';
import { renderInk } from '../canvas/ink';
import { depthOf, relayout, restack } from '../canvas/layout';
import { clearRemoval } from '../canvas/removal';
import { clearLayoutUndo } from '../canvas/selection';
import { dbFlush, refreshBlockCards } from '../cards/artifact';
import { imgUrl } from '../cards/images';
import { pdfClose } from '../cards/pdf';
import { rememberAdoptedDraft, rememberDetachedPty, restoredAttachment } from '../cards/session-undo';
import { quietPty } from '../cards/terminal';
import { $, store } from '../core/dom';
import { BOARD_CAM, BOARD_ETAG, BOOTED, FR, frameList, live, nodeList, pathOf, S, setBoardEtag, setStoredCamera } from '../core/state';
import { toast } from '../core/toast';
import { appPath } from '../core/urls';
import { frBufNow, frFollowMoves, frInline, frRebindPage, frRelease, frSnapRefresh, frUnmount } from '../pages/edwin';
import { scheduleCrossRefresh } from '../pages/links';
import { RO_FILE, roRender, roText } from '../pages/readonly';
import { pageTextFull } from '../pages/text-doc';
import { FOCUS, focusClose, focusGeometry, focusRememberRect } from '../places/focus';
import { manualNodes, manualNodesOf, PERSP, perspBuild, perspChip, perspClear, perspCur } from '../places/perspectives';
import { ovlHide, ringRecord } from '../places/ring';
import { leaderChanged } from '../shell/actions';
import { setTheme } from '../shell/chrome';
import { runCommand, viewCommands } from '../shell/view-commands';
import { ED, edSyncPage } from '../views/editor';
import { hashRestore, renderRanger, RG } from '../views/navigator';
import { syncArtifactViews } from '../views/switch';
import { VIEW } from '../views/visit';

// ------------------------------------------------------------------ persistence
export let saveT: number | null = null, camT: number | null = null;
export function clearSaveTimer(): void { saveT = null; }
export let ADOPTING = false;   // applying another tab's board: nothing in it is this tab's edit
export function dirty() { if (!S || ADOPTING) return; clearTimeout(saveT); saveT = setTimeout(() => { saveT = null; save(); }, 500); }
// Resolve once at boot, not during a reconnect to a potentially different server.
export let boardScope = '';
let browserBoardPrefix = '', atRoot = false;
export function bindBoardScope(scope: string | null) {
  boardScope = scope || '';
  const mount = appPath('/');
  atRoot = mount === '/';
  browserBoardPrefix = 'wb-board:v1:' + JSON.stringify([mount, boardScope]) + ':';
}
// Browser storage is origin-local already. Don't send this key to the daemon.
export const boardBrowserKey = (name: string): string => browserBoardPrefix + name;
// Only passive preferences keep pre-split keys, and only at the root mount.
const preferenceKey = (name: 'cam' | 'recent-commands') => atRoot ? `wb-${name}-${boardScope}` : boardBrowserKey(name);
const camKey = () => preferenceKey('cam');
export function camLoad(): Cam | null { if (!boardScope) return null; try { const c = JSON.parse(store.get(camKey())!) as Cam; if ([c.x, c.y, c.z].every(Number.isFinite) && c.z > 0) return { x: c.x, y: c.y, z: c.z }; } catch {} return null; }
export function dirtyCam() { if (!boardScope) return; clearTimeout(camT); camT = setTimeout(() => store.set(camKey(), JSON.stringify(S.cam)), 400); }
const recentCommandKey = () => preferenceKey('recent-commands');
const RECENT_COMMAND_LIMIT = 5;
export function recentCommandNames(): string[] {
  const names: string[] = [];
  if (!boardScope) return names;
  try {
    const saved: unknown = JSON.parse(store.get(recentCommandKey())!);
    if (Array.isArray(saved)) for (const name of saved) {
      if (typeof name !== 'string' || names.includes(name)) continue;
      names.push(name);
      if (names.length === RECENT_COMMAND_LIMIT) break;
    }
  } catch {}
  return names;
}
export function rememberCommand(name: string): void {
  if (!boardScope) return;
  const names = recentCommandNames(), index = names.indexOf(name);
  if (index === 0) return;
  if (index > 0) names.splice(index, 1);
  names.unshift(name);
  if (names.length > RECENT_COMMAND_LIMIT) names.pop();
  store.set(recentCommandKey(), JSON.stringify(names));
}
// The view is per device too (F-A22): the focus tabs and the perspective. The board keeps none of
// them, and inside a perspective it keeps the manual layout, so another device opens the board as it was made.
const VIEW_KEYS = ['view', 'focusTabs', 'persp', 'manual', 'edPage'];
export const viewKey = () => boardBrowserKey('view');
export function viewLoad(): Partial<BoardViewState> | null { if (!boardScope) return null; try { const v: unknown = JSON.parse(store.get(viewKey())!); if (v && typeof v === 'object') return v as Partial<BoardViewState>; } catch {} return null; }
let viewSaveDeferred = false;
export function viewSave() {
  if (!S || !BOOTED || !boardScope) return;
  if (ADOPTING) { viewSaveDeferred = true; return; }
  store.set(viewKey(), JSON.stringify({ view: S.view, focusTabs: S.focusTabs || [], persp: perspCur(), perspCams: PERSP.cams, ring: RING.list, overlay: OVL.ids }));
}
// The recent-places ring (perspectives, focus tabs, views) and the scratch overlay's cards are this device's too.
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
  syncBuffers();
  const nodes = manualNodes();
  // JSON.stringify walks one board record and all its children before the next.
  // Only direct fields of that record are runtime slots; its children can contain user JSON.
  let record: unknown;
  return JSON.stringify(S, function (this: unknown, k: string, v: unknown) {
    if (this === S) { if (VIEW_KEYS.includes(k)) return undefined; if (k === 'nodes') return nodes; if (k === 'cam') return BOARD_CAM; }
    if (this === nodes || this === S.strokes || this === S.shapes || this === S.edges) record = v;
    return k.startsWith('_') && (this === record || this === S || this === S.dockTerm) ? undefined : v;
  });
}
// One PUT in flight: each 204 carries the ETag the next PUT's If-Match needs (30 §2.3).
export const SAVE: SaveState = { busy: false, again: false, paused: null, pending: false, err: 0, theirs: null, lastJson: null, recheck: null, retryT: null, leaving: false, dbQueue: new Set() };
let verifying = false, verification = 0, overwriteTag: string | null = null;
export function boardWriteHeaders(tag = BOARD_ETAG): Record<string, string> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (tag) headers['If-Match'] = tag;
  if (boardScope) headers[BOARD_SCOPE_HEADER] = boardScope;
  return headers;
}
// Saves sent on the tag this tab has whose answer has not come, one on its way included: the server may hold any one of
// them. The first and the latest are kept.
const unanswered: string[] = [];
const bare = (b: Board): string => JSON.stringify({ ...b, boardId: undefined });   // the server puts its own id on a board
export function save(): void {
  if (!S || !BOOTED) return;
  if (SAVE.paused || verifying) { SAVE.pending = true; if (NET.state === 'signed_out') authBar(); return; }
  if (SAVE.busy) { SAVE.again = true; return; }
  const json = serialize();
  if (!overwriteTag && json === SAVE.lastJson && !unanswered.length) { SAVE.pending = false; if (SAVE.err) barClear('save'); SAVE.err = 0; return; }   // nothing to write: a pan, a re-layout that changed nothing, or an edit undone before its retry
  SAVE.busy = true; SAVE.pending = true; clearTimeout(SAVE.retryT);
  const first = !unanswered.includes(json); if (first && unanswered.push(json) > 8) unanswered.splice(1, 1);
  fetch(appPath('/api/board'), { method: 'PUT', redirect: 'manual', cache: 'no-store', headers: boardWriteHeaders(overwriteTag || BOARD_ETAG), body: json })
    .then(async r => {
      if (r.status === 204) {
        setBoardEtag(r.headers.get('ETag')); SAVE.lastJson = json; SAVE.pending = SAVE.again; unanswered.length = 0;
        if (SAVE.err) barClear('save'); SAVE.err = 0;
        if (FR.hold.size) frRelease(json);
        if (overwriteTag) { overwriteTag = null; dbFlush(); }
        return;
      }
      if (first && (r.type === 'opaqueredirect' || r.status >= 400 && r.status < 500)) unanswered.pop();   // refused: the server did not take this one
      if (r.type === 'opaqueredirect' || r.status === 401) return netSet('signed_out');
      if (r.status === 412) {
        overwriteTag = null;
        SAVE.recheck = ''; SAVE.again = false;   // verify with a fresh GET after this PUT leaves flight
        return;
      }
      throw new Error((await r.json().catch(() => ({}))).error || 'HTTP ' + r.status);
    })
    .catch(e => { SAVE.err++; SAVE.again = false; bar('save', 'Board not saved: ' + e.message + '. Retrying…'); SAVE.retryT = setTimeout(save, backoff(SAVE.err)); netKick(); })
    .finally(() => {
      SAVE.busy = false;
      if (SAVE.recheck !== null) { const e = SAVE.recheck; SAVE.recheck = null; void boardChanged(e || null); }
      if (SAVE.again && !SAVE.paused) { SAVE.again = false; save(); }
    });
}
// A change not yet on disk, including one still inside the 500 ms debounce (SAVE.pending misses those). One taken back
// while its save is unanswered counts: the server may have it.
export const changed = (): boolean => (saveT !== null || SAVE.pending) && (unanswered.length > 0 || serialize() !== SAVE.lastJson);
// The page is hidden or closes, and its script may not run again: what waits for the pause in the edits goes out at once.
export function saveNow(): void { if (!changed()) return; clearTimeout(saveT); clearSaveTimer(); save(); }
const without: (j: string | null | undefined, buf?: (id: string) => string) => string = (j, buf = id => id) => JSON.stringify(JSON.parse(j || '{}'), (k, v) => (k === 'snap' ? undefined : k === 'buf' ? buf(v) : v));
// What closing the tab now would lose. A page's cached first lines are not that: its file has them. A file's new name is:
// after a reload nothing here leads from the old one to it.
export function unsavedWork(): boolean { if (!changed()) return false; const now = without(serialize()); return [SAVE.lastJson, ...unanswered].some(j => without(j) !== now); }
export const unsaved = (): boolean => !!SAVE.paused || !!overwriteTag || changed();
export function changeCount(): number {   // this tab's changes against the board it last loaded or saved
  const a: Board = JSON.parse(serialize()), b: Partial<Board> = JSON.parse(SAVE.lastJson || '{}'), an = a.nodes || {}, bn = b.nodes || {};
  let c = 0;
  for (const id of new Set([...Object.keys(an), ...Object.keys(bn)])) if (JSON.stringify(an[id]) !== JSON.stringify(bn[id])) c++;
  for (const k of ['edges', 'strokes', 'shapes'] as const) if (JSON.stringify(a[k] || []) !== JSON.stringify(b[k] || [])) c++;
  return c;
}
// Whether a reload may open another board than this one, which does not get what this one stored.
export const boardReplaced = (): boolean => SAVE.paused === 'reset' || SAVE.paused === 'conflict' && SAVE.theirs === null;
const reloadBoard = () => { SAVE.leaving = true; location.reload(); };
function conflictBar(tag: string) {
  const c = changeCount();
  SAVE.theirs = tag;
  bar('conflict', `The board changed in another tab or device. This tab: ${c} change${c === 1 ? '' : 's'}; server: newer.`, [
    ['Load it', reloadBoard],
    ['Overwrite with this tab', () => void verifyBoard(tag)],
  ]);
}
function blockedBoard(text: string, retry = false) {
  SAVE.paused = 'conflict';
  SAVE.theirs = null;
  bar('conflict', text, retry ? [['Retry', () => runCommand('wb-recheck-board')], ['Reload', reloadBoard]] : [['Reload', reloadBoard]]);
}
// The old board stays until the page has reloaded: timers read it, and the reader can still refuse to leave.
// Only the reload ends this pause, so nothing of that board is saved over the empty one.
export function boardReset(): void {
  verification++; verifying = false;
  SAVE.paused = 'reset';
  bar('conflict', 'The board was reset. Reload to open it.', [['Reload', reloadBoard]]);
  reloadBoard();
}

export function registerBoardRecovery(): void {
  viewCommands.register('wb-recheck-board', 'Recheck the board served here before recovering local edits.', async () => {
    if (SAVE.paused === 'conflict' && SAVE.theirs === null) await verifyBoard();
  }, undefined, () => SAVE.paused === 'conflict' && SAVE.theirs === null && !verifying);
}
// A frames-mode page caches its first lines on the node (snap, F-A27). It is derived from the page's file, so a tab whose
// only change is a snap is clean for another tab's board: it takes that board instead of showing the conflict bar. A
// page's buf that only followed a rename edwind made (frMoved) counts the same way: ids compare as they are now.
const noSnap = (j: string | null | undefined): string => without(j, id => frBufNow(id, true));
// So does a page this tab moved to its file (frAdopt) as it was last saved and still holds: the file has that text, and
// only this tab's link to it is unsaved. The other tab moved the page to the same file, or saved before it had moved it;
// then the page is linked to that file again, which frAdopt() finds by the page's name.
function nothingToLose(json: string, theirs: Board): boolean {
  if (!FR.on || SAVE.lastJson == null || unanswered.some(j => noSnap(j) !== noSnap(json))) return false;
  const own: Board = JSON.parse(json), was: Board = JSON.parse(SAVE.lastJson);
  for (const [id, n] of Object.entries(own.nodes)) {
    const old = was.nodes[id], other = theirs.nodes?.[id], hold = FR.hold.get(id);
    if (n.kind !== 'buffer' || !n.buf || old?.kind !== 'buffer' || old.buf || other?.kind !== 'buffer'
      || hold?.buf !== n.buf || hold.from !== frInline(old) || (other.buf ? other.buf !== n.buf : other.name !== n.name || hold.from !== frInline(other))) continue;
    delete n.buf; delete old.text; delete old.anchors;
  }
  return noSnap(JSON.stringify(own)) === noSnap(JSON.stringify(was));
}
// /rpc board{etag}: another tab or device saved (F-A7). Each (re)connect brings one with the board's tag then, which
// catches a save made before this tab's /rpc was subscribed: after its boot GET, or while it was disconnected.
export async function boardChanged(etag: string | null): Promise<void> {
  if (!BOOTED || etag && etag === BOARD_ETAG && !verifying && !SAVE.paused) return;
  if (SAVE.busy) { if (SAVE.recheck !== '') SAVE.recheck = etag ?? ''; return; }   // our 204 may carry this ETag
  await verifyBoard();
}

async function verifyBoard(approved?: string): Promise<void> {
  if (NET.state === 'signed_out' || SAVE.paused === 'reset') return;
  const seq = ++verification;
  verifying = true;
  overwriteTag = null;
  if (SAVE.paused === 'conflict') {
    SAVE.theirs = null;
    bar('conflict', 'Checking which board is served here…');
  }
  let b: BootFetched<Board | null>;
  try { b = await bootFetch<Board | null>('/api/board'); }
  catch (e) {
    if (seq !== verification) return;
    verifying = false;
    if (SAVE.paused !== 'auth') blockedBoard('Could not verify the current board. This tab has not been changed.', true);
    if ((e as BootError).kind === 'signed_out') netSet('signed_out'); else netKick();
    return;
  }
  if (seq !== verification) return;   // a later notice or action superseded this response
  verifying = false;
  if (SAVE.paused === 'auth') return;
  const v = b.body?.v;
  const seed = v === 0 || (b.body === null && b.etag === '"empty"');
  if (!b.etag || !b.scope || !boardScope || (!seed && v !== 5)) {
    return blockedBoard('The current board could not be identified. Reload to check it.');
  }
  if (b.scope !== boardScope) return blockedBoard('A different board is now served here. Reload to switch boards.');
  if (seed && b.etag !== BOARD_ETAG) return blockedBoard('The board was reset. Reload to open it.');
  if (approved === b.etag) {
    overwriteTag = approved;
    SAVE.paused = null; barClear('conflict'); save();
    return;
  }
  if (b.etag === BOARD_ETAG) {
    if (SAVE.paused === 'conflict') { SAVE.paused = null; barClear('conflict'); }
    if (SAVE.pending) save();
    return;
  }
  const served = bare(b.body!), own = unanswered.find(j => bare(JSON.parse(j)) === served);
  if (own !== undefined) {   // this tab's own save: go on as if its answer had come
    setBoardEtag(b.etag); SAVE.lastJson = own; unanswered.length = 0;
    if (SAVE.paused === 'conflict') { SAVE.paused = null; barClear('conflict'); }
    if (SAVE.err) barClear('save'); SAVE.err = 0;
    if (FR.hold.size) frRelease(own);
    dbFlush(); save();
    return;
  }
  const json = serialize();
  if (approved || changed() && !nothingToLose(json, b.body!)) {
    SAVE.paused = 'conflict'; return conflictBar(b.etag);
  }
  if (SAVE.paused === 'conflict') { SAVE.paused = null; barClear('conflict'); }
  clearTimeout(saveT); clearSaveTimer(); clearTimeout(SAVE.retryT);
  SAVE.pending = false;
  if (SAVE.err) barClear('save'); SAVE.err = 0;
  // nothingToLose() took their board as one that follows the renames this tab heard of; it is made to follow them here,
  // and saved.
  const was = FR.on ? frFollowMoves(b.body!) : new Map<string, string>();
  boardAdopt(b.body!); setBoardEtag(b.etag); unanswered.length = 0;
  if (was.size) {
    const served: Board = JSON.parse(SAVE.lastJson!);
    for (const [id, buf] of was) { const n = served.nodes[id]; if (n?.kind === 'buffer') n.buf = buf; }
    SAVE.lastJson = JSON.stringify(served); dirty();
  }
  if (FR.hold.size) frRelease(SAVE.lastJson!);   // their save carries the link a page of this tab waited for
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
export function cleanBoard(b: Board) {
  const legacy = b as Board & { chat?: unknown; fs?: unknown; recentCmds?: unknown; desks?: unknown; sticky?: unknown; ws?: unknown };
  const original = b.nodes;
  const gone = new Set<string>();
  if (legacy.chat && !b.nodes.chat) gone.add('chat');
  delete legacy.chat; delete legacy.fs; delete legacy.desks; delete legacy.sticky; delete legacy.ws;
  delete legacy.recentCmds;   // never seed device preferences from shared history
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
  return gone;
}
function sessionAttachmentChanged(a: BoardNode, b: BoardNode): boolean {
  if ((a.kind !== 'term' && a.kind !== 'acp') || (b.kind !== 'term' && b.kind !== 'acp')) return false;
  const x = restoredAttachment(a), y = restoredAttachment(b);
  return x == null || y == null ? x !== y : x.epoch !== y.epoch || x.host !== y.host || x.hostUrl !== y.hostUrl;
}

// What a tab keeps of its own when it takes a board: its view, its panes, and what boardAdopt() takes over piece by piece.
const TAB_KEYS = [...VIEW_KEYS, 'v', 'boardId', 'cam', 'nodes', 'edges', 'strokes', 'shapes', 'views', 'rgBookmarks', 'fresh',
  'treeW', 'tree', 'treeClosed', 'paneW', 'meshW', 'side', 'sideTab', 'docks', 'dockTerm', 'modeToastShown'];
// The rest is the board's: its settings, and any field this page does not know. A tab with a setting of its own that is
// not saved yet gets the conflict bar instead.
function adoptSettings(b: Board): void {
  const { theme, leader } = S, mine = S as unknown as Record<string, unknown>, theirs = b as unknown as Record<string, unknown>;
  for (const k of new Set([...Object.keys(mine), ...Object.keys(theirs)])) {
    if (k.startsWith('_') || TAB_KEYS.includes(k)) continue;
    if (k in theirs) mine[k] = theirs[k]; else delete mine[k];
  }
  if (S.theme !== theme) setTheme(S.theme || 'auto');
  if (S.leader !== leader) leaderChanged();
}

// A clean tab takes another tab's board in place: nodes, links and ink. The camera and the view stay this device's: a tab
// inside a perspective goes back to the manual layout, takes the board, and builds its perspective again over it.
export function boardAdopt(b: Board): void {
  clearRemoval();
  clearLayoutUndo();
  ADOPTING = true;
  try {
    const p = perspCur(); if (p !== 'manual') { perspClear(); S.persp = 'manual'; }
    ovlHide();
    const gone = cleanBoard(b);
    adoptSettings(b);
    if (gone.size) {
      prunePlaces(S, gone);
      OVL.ids = OVL.ids.filter(id => !gone.has(id));
      RING.list = RING.list.filter(k => !k.startsWith('tab:') || !gone.has(k.slice(4)));
      viewSaveDeferred = true;
    }
    const cur = S.nodes; let roChanged = false, edStale = false, edRebound = false;
    const unmounting: string[] = [];
    for (const id of Object.keys(cur)) if (!b.nodes?.[id] || b.nodes[id].kind !== cur[id].kind ||
      b.nodes[id].kind === 'term' && b.nodes[id].backend !== (cur[id] as TermNode).backend || sessionAttachmentChanged(cur[id], b.nodes[id])) {
      quietPty(live[id]);
      unmounting.push(id);
    }
    for (const id of unmounting) {
      if (!b.nodes?.[id]) rememberDetachedPty(live[id]?.backend);
      rememberAdoptedDraft(cur[id], b.nodes?.[id]?.kind === 'acp', live[id]);
      unmountQuiet(id); delete cur[id];
    }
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
    S.edges = b.edges || []; S.strokes = b.strokes || []; S.shapes = b.shapes || []; setStoredCamera(b.cam);
    frameList().filter(f => !live[f.id]).sort((x, y) => depthOf(x) - depthOf(y)).forEach(mount);
    nodeList().filter(n => !live[n.id]).forEach(mount);
    syncArtifactViews();
    frameList().forEach(placeFrame); nodeList().forEach(place);
    frameList().sort((x, y) => depthOf(y) - depthOf(x)).forEach(f => relayout(f));
    if (p !== 'manual') { perspBuild(p); S.persp = p; perspChip(); }
    const focused = FOCUS.cur && S.nodes[FOCUS.cur];
    if (focused) { focusRememberRect(focused); focusGeometry(focused); }
    refreshBlockCards();   // a page the other tab removed, restored or rewrote
    if (roChanged) scheduleCrossRefresh();   // backlinks and the views over the pages, as a local edit does
    restack(); updateAllTitles(); renderTree(); renderLinks(); if (VIEW === 'ranger') renderRanger();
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
  clearTimeout(L.fitT);
  pdfClose(L); L.backend?.dispose?.(); L.ro?.disconnect(); L.term?.dispose();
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
