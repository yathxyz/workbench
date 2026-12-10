import { ask } from '../board/connection';
import { DESK, dirty, OVL, viewSave } from '../board/persistence';
import { animateTo, cam, camTarget, cancelCardFlight, lastLod, leaveFocus, pushHistory, s2w, w2s } from './camera';
import { activate, deactivate, mount, mountRestored, renderTree, updateAllTitles } from './cards';
import { extractEdges, flowPipe, renderEdges, renderLinks } from './edges';
import { containerAt, depthOf, placeAny, relayout, restack, SEP, separate } from './layout';
import { ignoreRemoval, rememberRemoval } from './removal';
import { pickChip, PICKED, reveal, SEL } from './selection';
import { detachArrowEnds, extractOrdered } from './shapes';
import { AcpBackend } from '../cards/agent';
import { blockCardsChanged } from '../cards/artifact';
import { pdfClose, pdfJumpQuote, pdfSel } from '../cards/pdf';
import { captureCardSession, restoreCardSession } from '../cards/session-undo';
import { PtyBackend, quietPty, shellName } from '../cards/terminal';
import { clamp, el, MOTION, reduceMotion, uid } from '../core/dom';
import { activeId, BOOTED, childrenOf, clean, focusedBuf, FR, live, nodesEl, pathOf, S, setFocusedBuffer, VH, VW } from '../core/state';
import { bufferAddress, fmtAddr } from '../pages/address';
import { frAnchorAdd, frBufNow, frBufOf, frEdit, frFocus, frUnmount, frWhenWritable } from '../pages/edwin';
import { scheduleCrossRefresh } from '../pages/links';
import { RO_FILE, roAnchorAdd, roScrollTo, roSelection, roText } from '../pages/readonly';
import { pageAnchors, pageEdit, pagePoint, pageState, TextDoc } from '../pages/text-doc';
import { captureScratchDeskRestore, deskAt, deskJoin, deskList, deskOff, deskPager, isSticky } from '../places/desks';
import { FOCUS, focusClose, focusRestoreTabs } from '../places/focus';
import { manualNodes, PERSP } from '../places/perspectives';
import { WS, wsApply } from '../places/workspace';
import { toast } from '../shell/chrome';
import { nativeConfirm } from '../shell/confirm';
import { edOpen, edSyncPage } from '../views/editor';
import { editorLayout } from '../views/editor-layout';
import { advanceViewNavigation, pageText, registerArtifactView, setView, syncArtifactViews, VIEW, viewFocusIntent, viewNavigation } from '../views/switch';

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
  if (n.kind === 'artifact') registerArtifactView(n as ArtifactNode);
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
function unmountCard(n: BoardNode) {
  const { id } = n;
  cancelCardFlight(id);
  const L = live[id];
  if (!L) return;
  pdfClose(L);
  L.backend?.dispose?.();
  L.ro?.disconnect();
  clearTimeout(L.fitT);
  L.term?.dispose();
  if (FR.on) frUnmount(id);
  cardGhost(L.el);
  L.el.remove();
  delete live[id];
}

function refreshAfterCards(nodes: BoardNode[]) {
  if (nodes.some(n => n.kind === 'artifact')) syncArtifactViews();
  const pages = nodes.filter(n => n.kind === 'buffer');
  if (pages.length) {
    edSyncPage(); editorLayout.syncBoard(); scheduleCrossRefresh();
    pages.forEach(blockCardsChanged);
  }
  if (WS.cur) wsApply(false); else viewSave();
  restack(); renderLinks(); updateAllTitles(); renderTree(); deskPager(); pickChip();
}

type OverlayParent = { n: BoardNode; ovl: typeof OVL.saved[string]; old: string; up: string | null };
type LayoutNode = BoardNode & Pick<FrameNode, 'packScale'>;
// Only reverse writes made by this removal, and only while they are still current.
function changedFields<T, K extends keyof T>(object: T, before: Pick<T, K>, allow: (key: K, value: T[K]) => boolean) {
  let changed: [K, T[K], T[K]][] | undefined;
  for (const k in before) if (!Object.is(object[k], before[k])) (changed ??= []).push([k, before[k], object[k]]);
  if (!changed) return;
  const fields = changed;
  return () => {
    for (const [k, old, gone] of fields) if (Object.is(object[k], gone) && allow(k, old)) {
      if (old === undefined) delete (object as Partial<T>)[k]; else object[k] = old;
    }
  };
}

type CardGeometry = Pick<BoardNodeBase, 'x' | 'y' | 'w' | 'h' | 'in' | 'order'>;
function geometry(n: BoardNode): CardGeometry {
  return { x: n.x, y: n.y, w: n.w, h: n.h, in: n.in, order: n.order };
}
function setGeometry(n: BoardNode, g: CardGeometry, valid: (id: string) => boolean) {
  n.x = g.x; n.y = g.y; n.w = g.w; n.h = g.h;
  if (g.in === undefined || g.in && !valid(g.in)) delete n.in; else n.in = g.in;
  if (g.order === undefined) delete n.order; else n.order = g.order;
}

/** Remove cards together, without ending their sessions or writing the undo slot. */
export function removeCards(nodes: BoardNode[]): () => void {
  const board = S, gone = new Map(nodes.filter(n => S.nodes[n.id] === n).map(n => [n.id, n]));
  if (!gone.size) return () => {};
  nodes = [...gone.values()];
  const ids = new Set(gone.keys()), original = new Map<string, BoardNode>();
  const track = (id: string | null | undefined) => {
    if (id && S.nodes[id]) original.set(id, S.nodes[id]);
  };
  const same = (id: string) => !!S.nodes[id] && S.nodes[id] === original.get(id);
  // A perspective stashes manual folders separately from the folders it shows.
  const manualFolder = (id: string) => {
    const n = S.manual?.frames?.[id] ?? S.nodes[id];
    return n?.kind === 'frame' && !n.derived ? n : undefined;
  };
  const snap = DESK.snap, manual = S.manual, overlay = OVL.saved;
  const stored = snap || manual || OVL.on ? manualNodes() : null;
  const cards = nodes.map(n => {
    const shown = { ...geometry(n), ...(FOCUS.cur === n.id ? FOCUS.rect : null) };
    const overlayRect = overlay[n.id];
    const underOverlay = overlayRect ? { ...shown, ...overlayRect } : shown;
    const base = stored?.[n.id] ? geometry(stored[n.id]) : underOverlay;
    const baseFolder = base.in ? manualFolder(base.in) : undefined;
    track(n.id); track(shown.in); track(underOverlay.in);
    return { n, shown, underOverlay, overlaid: !!overlayRect, base, baseFolder, z: live[n.id]?.el.style.zIndex, session: captureCardSession(n, live[n.id]) };
  });
  for (const n of nodes) quietPty(live[n.id]);
  const desks = [...deskList(), ...(DESK.smart ? [DESK.smart] : [])], shownDesk = deskAt(DESK.cur);
  const memberships = desks.flatMap(d => {
    const record = d.saved;
    const members = cards.flatMap(({ n: { id }, underOverlay: r }) => {
      const mem: BoardRect | null | undefined = d === shownDesk && DESK.mem.has(id) ? [r.x, r.y, r.w, r.h] : d.members[id];
      const saved = record?.members[id];
      delete d.members[id];
      if (record) delete record.members[id];
      return mem === undefined && saved === undefined ? [] : [{ id, mem, saved }];
    });
    if (!members.length) return [];
    const revive = DESK.scratch.includes(d) && !Object.keys(d.members).length && members.some(m => m.mem !== undefined)
      ? captureScratchDeskRestore(d) : null;
    return [{ d, members, record, revive }];
  });
  const restoreTabs = FOCUS.tabs.some(id => ids.has(id)) ? extractOrdered([...FOCUS.tabs], ids) : null;
  const restoreSticky = S.sticky && extractOrdered(S.sticky, ids);
  if (!S.sticky?.length) delete S.sticky;
  const restoreOverlay = extractOrdered(OVL.ids, ids);
  const restoreEdges = extractEdges(new Set(S.edges.filter(e => ids.has(e.from) || ids.has(e.to))));
  const restoreStrokes = extractOrdered(S.strokes, new Set(S.strokes.filter(s => {
    if (!s.owner || !ids.has(s.owner)) return false;
    SEL.strokes.delete(s.id);
    return true;
  })));

  const canRelayout = nodes.some(n => n.in || FOCUS.cur === n.id);
  const remaining = Object.values(S.nodes).filter(n => !ids.has(n.id));
  const affected = remaining.filter(n => canRelayout || n.in && ids.has(n.in));
  const before = affected.map((n: LayoutNode) => ({ ...geometry(n), tile: n.tile, prePack: n.prePack, packScale: n.packScale }));
  const shapes = S.shapes.filter(sh => canRelayout || sh.in && ids.has(sh.in));
  const beforeShapes = shapes.map(({ x, y, in: parent }) => ({ x, y, in: parent }));
  const restoreArrowEnds = detachArrowEnds(ids);
  for (const sh of shapes) if (sh.in && ids.has(sh.in)) delete sh.in;

  const lift = (p: string | null | undefined, parent: (id: string) => string | null | undefined) => {
    while (p && gone.has(p)) p = parent(p);
    return p || null;
  };
  const liveParent = (id: string) => gone.get(id)?.in;
  // A desk or overlay can be showing a different folder from the one on the Board.
  const hidden = snap || manual;
  const hiddenParents: { n: BoardNode; old: string; up: string | null }[] = [];
  const overlayParents: OverlayParent[] = [];
  for (const n of remaining) {
    const id = n.id;
    const old = hidden?.in[id];
    const ovl = overlay[id];
    if (old && ids.has(old)) {
      const up = lift(old, key => hidden!.in[key]);
      hidden!.in[id] = up;
      hiddenParents.push({ n, old, up });
    } else if (!hidden && n.in && ids.has(n.in)) {
      hiddenParents.push({ n, old: n.in, up: lift(n.in, liveParent) });
    }
    if (ovl?.in && ids.has(ovl.in)) {
      const up = lift(ovl.in, liveParent);
      overlayParents.push({ n, ovl, old: ovl.in, up });
      ovl.in = up;
    }
  }
  const parents = new Set<BoardNode>();
  for (const n of nodes) {
    const p = lift(n.in, liveParent); if (p && S.nodes[p]) parents.add(S.nodes[p]);
    focusClose(n.id);
  }
  if (activeId && ids.has(activeId)) deactivate();
  if (focusedBuf && ids.has(focusedBuf)) setFocusedBuffer(null);
  for (const n of affected) if (n.in && ids.has(n.in)) {
    const p = lift(n.in, liveParent);
    if (p) n.in = p; else delete n.in;
  }
  for (const n of nodes) {
    unmountCard(n);
    const { id } = n;
    delete S.nodes[id]; delete OVL.saved[id]; PICKED.delete(id); DESK.mem.delete(id);
    if (snap) { delete snap.pos[id]; delete snap.in[id]; delete snap.order[id]; }
    if (manual) { delete manual.pos[id]; delete manual.in[id]; delete manual.order[id]; if (manual.frames) delete manual.frames[id]; }
  }
  for (const p of [...parents].sort((a, b) => depthOf(b) - depthOf(a))) relayout(p, true);

  const layout = affected.flatMap((n, i) => {
    const apply = changedFields(n as LayoutNode, before[i], (k, old) => k !== 'in' || typeof old !== 'string' || same(old));
    return apply ? [{ n, apply }] : [];
  });
  const shapeLayout = shapes.flatMap((sh, i) => {
    const apply = changedFields(sh, beforeShapes[i], (k, old) => k === 'in'
      ? typeof old !== 'string' || same(old) : snap === DESK.snap && manual === S.manual);
    return apply ? [{ sh, apply }] : [];
  });
  refreshAfterCards(nodes);

  let undone = false;
  return () => {
    if (undone || S !== board) return;
    undone = true;
    const hiddenFrames = S.manual?.frames;
    const geometryIds = new Set<string>();
    for (const sh of S.shapes) geometryIds.add(sh.id);
    for (const st of S.strokes) geometryIds.add(st.id);
    const occupied = (id: string) => geometryIds.has(id) || Object.hasOwn(S.nodes, id) || !!live[id] ||
      (!!hiddenFrames && Object.hasOwn(hiddenFrames, id));
    const restored = new Set(cards.filter(({ n }) => !occupied(n.id) &&
      (manual === S.manual || n.kind !== 'ghost' && !(n.kind === 'frame' && n.derived))).map(({ n }) => n.id));
    if (!restored.size) return;
    for (const n of nodes) if (restored.has(n.id)) S.nodes[n.id] = n;
    const currentDesk = deskAt(DESK.cur);
    for (const { d, members, record, revive } of memberships) {
      if (deskAt(d.slot) !== d && !(revive && members.some(m => m.mem !== undefined && restored.has(m.id)) && revive())) continue;
      for (const { id, mem, saved } of members) {
        if (!restored.has(id)) continue;
        if (mem !== undefined && !Object.hasOwn(d.members, id)) {
          d.members[id] = mem;
          if (d === currentDesk) DESK.mem.add(id);
        }
        if (saved !== undefined && record && d.saved === record && !Object.hasOwn(record.members, id)) record.members[id] = saved;
      }
    }
    if (restoreSticky) {
      const sticky = S.sticky || (S.sticky = []);
      restoreSticky(sticky, id => restored.has(id) && !sticky.includes(id));
      if (!sticky.length) delete S.sticky;
    }
    restoreOverlay(OVL.ids, id => restored.has(id) && !OVL.ids.includes(id));
    const newBase = DESK.snap || S.manual, samePlace = snap === DESK.snap && manual === S.manual;
    for (const { n, shown, underOverlay, overlaid, base, baseFolder } of cards) if (restored.has(n.id)) {
      const id = n.id;
      const baseParent = baseFolder && manualFolder(baseFolder.id) === baseFolder ? baseFolder : null;
      if (samePlace) setGeometry(n, underOverlay, same);
      else setGeometry(n, base, id => !!baseParent && S.nodes[id] === baseParent);
      if (newBase) {
        newBase.pos[id] = [base.x, base.y, base.w, base.h];
        newBase.in[id] = baseParent?.id ?? null;
        if (base.order !== undefined) newBase.order[id] = base.order;
        if (newBase.frames && n.kind === 'frame' && !n.derived) newBase.frames[id] = n;
      }
      if (!samePlace) {
        const r = currentDesk?.members[id];
        if (r) [n.x, n.y, n.w, n.h] = r;
      }
      if (OVL.on && OVL.ids.includes(id)) {
        OVL.saved[id] = { x: n.x, y: n.y, w: n.w, h: n.h, in: n.in || null };
        if (overlaid) setGeometry(n, shown, same); else delete n.in;
      }
    }
    if (!samePlace && currentDesk) for (const n of nodes) {
      if (!restored.has(n.id) || !n.in) continue;
      if (DESK.mem.has(n.id) || isSticky(n)) {
        if (deskOff(S.nodes[n.in])) delete n.in;
      } else {
        for (let p: BoardNode | undefined = S.nodes[n.in]; p; p = p.in ? S.nodes[p.in] : undefined) {
          if (!DESK.mem.has(p.id)) continue;
          const r = DESK.snap?.pos[p.id];
          if (r) { n.x += p.x - r[0]; n.y += p.y - r[1]; }
          break;
        }
      }
    }
    for (const { n, old, up } of hiddenParents) {
      const parent = gone.get(old);
      if (S.nodes[n.id] !== n || !parent || manualFolder(old) !== parent) continue;
      const id = n.id;
      if (newBase && (newBase.in[id] || null) === up) newBase.in[id] = old;
      else if (!samePlace && !OVL.saved[id] && (n.in || null) === up && S.nodes[old] === parent && !deskOff(parent)) n.in = old;
    }
    for (const { n, ovl, old, up } of overlayParents) {
      if (S.nodes[n.id] !== n || !same(old)) continue;
      const r = OVL.saved[n.id];
      if (r === ovl && r.in === up) r.in = old;
      else if (!r && samePlace && (n.in || null) === up) n.in = old;
    }
    if (samePlace) for (const { n, apply } of layout) if (S.nodes[n.id] === n) { apply(); placeAny(n); }
    for (const { sh, apply } of shapeLayout) if (S.shapes.includes(sh)) apply();
    restoreArrowEnds(same);
    restoreEdges();
    restoreStrokes(S.strokes, s => {
      if (!restored.has(s.owner!) || occupied(s.id)) return false;
      geometryIds.add(s.id); return true;
    });
    for (const { n, z, session } of cards) if (restored.has(n.id)) {
      restoreCardSession(n, session);
      mountRestored(n);
      const e = live[n.id].el;
      if (z) e.style.zIndex = z;
      e.classList.toggle('sticky', isSticky(n));
      e.classList.toggle('ovl', OVL.on && OVL.ids.includes(n.id));
    }
    if (restoreTabs) {
      restoreTabs(FOCUS.tabs, id => restored.has(id) && !FOCUS.tabs.includes(id));
      S.focusTabs = FOCUS.tabs;
      focusRestoreTabs();
    }
    refreshAfterCards(nodes.filter(n => restored.has(n.id)));
  };
}

export function removeNode(id: string) {
  const n = S.nodes[id];
  if (n) { removeCards([n]); dirty(); }
}

export function removeCard(n: BoardNode): void {
  if (ignoreRemoval() || S.nodes[n.id] !== n) return;
  const restore = removeCards([n]);
  rememberRemoval(n.name, () => {
    if (Object.hasOwn(S.nodes, n.id)) return false;
    restore();
  });
  toast(`Removed ${n.name}. Undo brings it back.`);
}
export function confirmSessionKill(n: BoardNode, L: LiveEntry, current = () => live[n.id] === L && S.nodes[n.id] === n): boolean {
  const backend = L.backend;
  if (backend instanceof AcpBackend) return backend.end(current);
  const epoch = backend?.endEpoch?.(), process = backend?.processVersion, url = backend?.host?.url, navigation = viewNavigation;
  if (current() && n.kind === 'term' && n.sessionAttachment && backend && !backend.dead && backend.epoch === n.sessionAttachment.epoch && epoch === undefined) {
    toast('End this restored shell with the session CLI or API.'); return false;
  }
  if (!(backend instanceof PtyBackend) || epoch === undefined || !current()) { toast('No live session.'); return false; }
  return nativeConfirm({
    title: 'Kill session?', message: n.name + ' · this ends the running process.', confirm: 'Kill session',
  }, () => {
    if (viewNavigation !== navigation || !current() || L.backend !== backend || backend.host?.url !== url ||
      backend.endEpoch?.() !== epoch || backend.processVersion !== process)
      return toast('The session changed. Request termination again.');
    backend.end(true);
  });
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
export function selectionOf(n: BoardNode): string {
  const L = live[n.id];
  if (L.term) return L.term.getSelection();
  if (n.kind === 'buffer' && !FR.on) { const t = roText(n), r = roSelection(n as PageNode);   // the shown text: a file page shows its snap
    return !r ? '' : r[0] !== r[1] ? t.slice(r[0], r[1]) : new TextDoc(t).lineAt(r[0]).text; }
  if (n.kind === 'buffer') { const b = frBufOf(n); if (!b) return ''; if (b.markActive && b.mark != null && b.mark !== b.pt) return b.text.slice(Math.min(b.pt, b.mark), Math.max(b.pt, b.mark)); return new TextDoc(b.text).lineAt(b.pt).text; }
  if (n.kind === 'acp') { const s = getSelection(); return s && L.body!.contains(s.anchorNode) ? String(s) : ''; }
  if (n.kind === 'pdf') return pdfSel(n)?.text || '';
  return '';
}
export async function pipeFrom(n: BoardNode) {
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
export function refFrom(n: BoardNode) {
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
export function anchorAtCursor(n: PageNode) {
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
  advanceViewNavigation();
  leaveFocus();
  reveal(n); pushHistory(); activate(n.id);
  animateTo(camTarget(n.x, n.y, n.w, n.h, maxZ), done, n.id);
}
export function jumpBuffer(n: PageNode, pos: number) {
  if (VIEW === 'editor') return edOpen(n, pos);
  const buf = n.buf, intent = viewFocusIntent;
  jumpNode(n, 1, () => {
    if (VIEW !== 'canvas' || nav !== viewNavigation || intent !== viewFocusIntent ||
        S.nodes[n.id] !== n || (buf && (!n.buf || frBufNow(buf) !== frBufNow(n.buf)))) return;
    if (FR.on) { if (n.buf) frFocus(n, (f, b) => f.setPoint(Math.min(pos, b.text.length))); return; }
    roScrollTo(n, pos);
  });
  const nav = viewNavigation;
}
export function jumpRef(r: RefNode, onQuoteSettled?: () => void) {
  const n = S.nodes[r.src?.node]; if (!n) return toast('The source node is gone.');
  if (n.kind === 'pdf') return pdfJumpQuote(r, n, onQuoteSettled);
  if (r.src.aid) {
    const a = pageAnchors(n as PageNode).find(x => x.id === r.src.aid);
    return a ? jumpBuffer(n as PageNode, a.pos) : jumpNode(n);
  }
  jumpNode(n, 1, () => { const t = live[n.id]?.term; if (t) { t.scrollToLine(Math.max(0, r.src.line! - 2)); t.select(0, r.src.line!, t.cols * r.src.lines!); } });
}
