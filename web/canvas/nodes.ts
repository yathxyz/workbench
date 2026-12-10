import { ask } from '../board/connection';
import { DESK, dirty, OVL, viewSave } from '../board/persistence';
import { animateTo, cam, camTarget, cancelCardFlight, lastLod, leaveFocus, pushHistory, s2w, w2s } from './camera';
import { activate, mount, renderTree, updateAllTitles } from './cards';
import { flowPipe, renderEdges } from './edges';
import { frameTouchDrop } from './input';
import { containerAt, kidsOf, relayout, restack, SEP, separate, setMode } from './layout';
import { pickChip, PICKED, reveal } from './selection';
import { blockCardsChanged, HOSTS } from '../cards/artifact';
import { pdfClose, pdfJumpQuote, pdfSel } from '../cards/pdf';
import { shellName } from '../cards/terminal';
import { clamp, el, MOTION, reduceMotion, uid } from '../core/dom';
import { BOOTED, childrenOf, clean, FR, live, nodesEl, pathOf, S, VH, VW } from '../core/state';
import { bufferAddress, fmtAddr } from '../pages/address';
import { frAnchorAdd, frBufNow, frBufOf, frEdit, frFocus, frUnmount, frWhenWritable } from '../pages/edwin';
import { RO_FILE, roAnchorAdd, roScrollTo, roSelection, roText } from '../pages/readonly';
import { pageAnchors, pageEdit, pagePoint, pageState, TextDoc } from '../pages/text-doc';
import { deskJoin, deskList, ovlHas } from '../places/desks';
import { focusClose } from '../places/focus';
import { PERSP } from '../places/perspectives';
import { toast } from '../shell/chrome';
import { confirmBoardRemoval, nativeConfirm } from '../shell/confirm';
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
  if (gone?.kind === 'artifact') syncArtifactViews();
  if (S.sticky) { S.sticky = S.sticky.filter(x => x !== id); if (!S.sticky.length) delete S.sticky; } if (ovlHas({ id })) { OVL.ids = OVL.ids.filter(x => x !== id); delete OVL.saved[id]; viewSave(); }
  S.edges = S.edges.filter(e => e.from !== id && e.to !== id);
  S.strokes = S.strokes.filter(s => s.owner !== id);
  if (parent) relayout(parent, true);
  if (gone?.kind === 'buffer') { edSyncPage(); editorLayout.syncBoard(); blockCardsChanged(gone); }
  restack(); renderEdges(); updateAllTitles(); renderTree(); dirty();
}
// Closing an owned card forgets its session; closing an adopted card just detaches.
// Compare the remembered incarnation even when the owner is temporarily offline.
export function captureSessionCleanup(id: string) {
  const n = S.nodes[id], L = live[id], backend = L?.backend;
  if (!backend?.kill) return;
  const adopted = !!n?.adopted, epoch = backend.killEpoch, process = backend.processVersion, url = backend.host?.url, ws = backend.ws;
  return {
    name: n?.name ?? 'Dock shell', owned: !adopted,
    identified: epoch !== undefined,
    current: () => S.nodes[id] === n && !!n?.adopted === adopted && live[id] === L &&
      L.backend === backend && (adopted || backend.killEpoch === epoch && backend.processVersion === process &&
        backend.host?.url === url && (epoch !== undefined || backend.ws === ws)),
    cleanup: () => { if (adopted) backend.dispose?.(); else backend.kill!(); },
  };
}
export function requestRemoveNodes(nodes: BoardNode[], options: { title: string; message?: string; confirm?: string; valid?: () => boolean }, after?: () => void): void {
  const sessions = nodes.map(n => captureSessionCleanup(n.id)).filter(x => x !== undefined);
  const owned = sessions.filter(x => x.owned);
  const message = options.message ?? nodes.map(n => n.name).join(', ');
  confirmBoardRemoval({
    title: options.title, confirm: options.confirm ?? 'Delete',
    message: message + (owned.length ? ` This also ends sessions owned by: ${owned.map(x => x.name).join(', ')}.` : '') +
      (owned.some(x => !x.identified) ? ' A disconnected session without a known identity is left running.' : ''),
  }, () => options.valid?.() !== false && nodes.every(n => S.nodes[n.id] === n) && sessions.every(s => s.current()), () => {
    for (const n of nodes) removeNode(n.id);
    after?.();
  });
}
export function requestRemoveNode(n: BoardNode): void {
  const folder = n.kind === 'frame';
  requestRemoveNodes([n], {
    title: folder ? 'Delete folder?' : 'Delete card?',
    message: folder ? `${n.name} · its items move up one level.` : `${n.name} · this removes the card.`,
    confirm: folder ? 'Delete folder' : 'Delete card',
  });
}
export function confirmSessionKill(n: BoardNode, L: LiveEntry, current = () => live[n.id] === L && S.nodes[n.id] === n): boolean {
  const backend = L.backend, epoch = backend?.endEpoch?.(), process = backend?.processVersion, url = backend?.host?.url, navigation = viewNavigation;
  if (!backend?.end || epoch === undefined || !current()) { toast('No live session.'); return false; }
  return nativeConfirm({
    title: 'Kill session?', message: n.name + ' · this ends the running process.', confirm: 'Kill session',
  }, () => {
    if (viewNavigation !== navigation || !current() || L.backend !== backend || backend.host?.url !== url ||
      backend.endEpoch?.() !== epoch || backend.processVersion !== process)
      return toast('The session changed. Request termination again.');
    backend.end!(true);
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
