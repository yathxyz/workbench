import { DESK, dirty, viewSave } from '../board/persistence';
import { AGENT_TOOLS, n0 } from '../board/tools';
import { applyCam, cam } from '../canvas/camera';
import { mount, renderTree, updateAllTitles } from '../canvas/cards';
import { renderLinks } from '../canvas/edges';
import { foldTarget, LABEL_H, PAD, placeAny, relayout, renumber, restack, separateAll } from '../canvas/layout';
import { addNode } from '../canvas/nodes';
import { adopt, clearLayoutUndo } from '../canvas/selection';
import { tagsOf } from '../canvas/tags';
import { $, el, uid } from '../core/dom';
import { BOOTED, frameList, live, nodeList, S, TODAY } from '../core/state';
import { deskBoardOf, deskGo, deskPager, deskPlace } from './desks';
import { fsCommonDir, fsExpand, fsFrameFor, fsIdent, type FsIdent, hostFrames, hostRes } from './filesystem';
import { FOCUS, focusHide } from './focus';
import { ovlHide, ovlNodes, ringNote } from './ring';
import { WS, wsApply } from './workspace';
import { leaderName, LEADERS } from '../shell/actions';
import { toast } from '../shell/chrome';
import { askName, cmd } from '../shell/palette';
import { journalOpen, journalPerspBuild, journalStep, linkEntities, linkPerspBuild, linkPerspFrom, linkTargets,
  renderRanger } from '../views/navigator';
import { VIEW } from '../views/switch';

// ---- perspectives (user, 09:36): a folder is a view of one relation. The manual relation is the stored one; another
// perspective derives folders from a different relation and shows them with the same layout engine. While a derived
// perspective is shown, the manual relation and every position are kept in S.manual and restored exactly on return.
/* The perspectives' state: whether one is being built, the fs hook on a cd, its edges, the link root and pending loads. */
interface PerspState { building: boolean; onCwd: ((n: TermNode) => void) | null; fsReady: boolean; edges: Edge[]; linkRoot?: string; linkWait?: string }
export const PERSP: PerspState = { building: false, onCwd: null, fsReady: true, edges: [] };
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
export function perspSwitch(p: PerspName): void {
  const cur = perspCur(); if (cur === p) return;
  if (FOCUS.cur) focusHide();
  if (WS.cur) { WS.cur = null; WS.last = null; wsApply(false); }
  ovlHide();
  clearLayoutUndo();
  if (cur !== 'manual') perspClear();
  if (p !== 'manual') perspBuild(p);
  S.persp = p; viewSave(); perspChip(); restack(); renderTree(); renderLinks(); updateAllTitles(); if (VIEW === 'ranger') renderRanger(); dirty();
}
export function perspRebuild() { const p = perspCur(); if (p === 'manual') return toast('The manual perspective is the stored one; nothing to rebuild.'); perspClear(); perspBuild(p); restack(); renderTree(); renderLinks(); dirty(); toast('Rebuilt the ' + p + ' perspective.'); }
export function perspChip() {
  let chip = $('#persp-chip'); const p = perspCur();
  if (p === 'manual') { chip?.remove(); return; }
  if (!chip) { chip = el('div'); chip.id = 'persp-chip'; document.body.append(chip); }
  chip.replaceChildren('perspective: ' + p); const x = el('button', 'mini', '✕'); x.title = 'Back to the manual perspective (folders as you made them)'; x.onclick = () => perspSet('manual'); chip.append(x);
}

export function registerPerspectives(): void {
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
}
