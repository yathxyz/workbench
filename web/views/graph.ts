import { copyText } from '../board/connection';
import { INFO } from '../board/rpc';
import type { CardNavDir } from '../canvas/arrangement';
import { snapshotText } from '../canvas/camera';
import { badgeOf } from '../canvas/cards';
import { findFolder, jumpFolder } from '../canvas/selection';
import { tagsOf } from '../canvas/tags';
import { $, clamp, cssVar, el, MONO } from '../core/dom';
import { frameList, nodeList, pathOf, S } from '../core/state';
import { findPage, openPage } from '../pages/links';
import { focusOpen } from '../places/focus';
import { wsEnter } from '../places/workspace';
import { cardActions } from '../shell/actions';
import { browserOwnsKey } from '../shell/keyboard';
import { label } from '../shell/host-keys';
import { runCommand } from '../shell/view-commands';
import { meshFlat, meshName, meshOpen, meshRows, meshText } from './agents';
import { edOpen } from './editor';
import { addrOf } from './navigator';
import { pages, pageText, setView, VIEW } from './switch';
import type { ViewContext } from './registry';

// ------------------------------------------------------------------ graph view: pages and nodes as a link graph (Logseq-style)
// A graph node: a board node, a folder, or a ghost for a link to no page.
interface GraphNodeG { id: string; label: string; kind: NodeKind | 'folder' | 'host' | 'project' | 'session'; ref: BoardNode | null; deg: number; state?: SessionState }
export interface GraphEdgeG { a: string; b: string; type: string }
interface GraphPosG { x: number; y: number; vx: number; vy: number }
// The graph view's state: nodes, edges, simulated positions, its own camera and pointer state.
interface GraphState {
  N: Map<string, GraphNodeG>; E: GraphEdgeG[]; pos: Map<string, GraphPosG>; cam: Cam; alpha: number; raf: number;
  hover: string | null; sel: string | null; drag: { id: string } | null; colors: Record<string, string> | null;
}
export const G: GraphState = { N: new Map(), E: [], pos: new Map(), cam: { x: 0, y: 0, z: 1 }, alpha: 1, raf: 0, hover: null, sel: null, drag: null, colors: null };
const gCanvas = $('#g-canvas') as HTMLCanvasElement, gctx = gCanvas.getContext('2d')!;
let graphContext: ViewContext, restored = false;
let centerFrame = 0, endDrag: (() => void) | undefined;
const graphFilters = [
  ['g-all', 'wb-graph-toggle-nodes', 'Graph: Toggle shells and agents'],
  ['g-ghost', 'wb-graph-toggle-ghosts', 'Graph: Toggle pages not written yet'],
  ['g-mesh', 'wb-graph-toggle-mesh', 'Graph: Toggle agents on the mesh'],
] as const;
const selectedGraphNode = () => VIEW === 'graph' && G.sel ? G.N.get(G.sel) : undefined;

// The card's primary action is also the Graph Return command.
function graphOpenSelected() {
  const g = selectedGraphNode();
  if (!g) return;
  if (g.kind === 'ghost') { const n = openPage(g.label, null, true); graphRebuild(); edOpen(n); }
  else if (g.kind === 'buffer') edOpen(g.ref);
  else if (g.kind === 'session') meshOpen(g.id.slice(5));
  else if (g.ref) return graphContext.open('canvas', { kind: 'node', id: g.ref.id });
}
export function graphData() {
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
export function graphRebuild(move = true) {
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
export function graphColors() {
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
export function graphDraw() {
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
function graphKick() { if (VIEW === 'graph' && !graphContext.signal.aborted && !G.raf) G.raf = requestAnimationFrame(graphLoop); }
export function graphStart() {
  if (!restored) {
    const state = graphContext.state.read();
    for (const [id] of graphFilters) if (typeof state?.[id] === 'boolean') $<HTMLInputElement>('#' + id)!.checked = state[id];
    restored = true;
  }
  graphColors(); const first = !G.pos.size; graphRebuild();
  if (first) { for (let i = 0; i < 220; i++) graphTick(); G.alpha = 0.3; graphFit(); }
  graphKick();
}
export function graphStop() {
  cancelAnimationFrame(G.raf); cancelAnimationFrame(centerFrame);
  G.raf = centerFrame = 0; endDrag?.();
}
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
export function refreshGraphSelectionKey(): void {
  if (VIEW !== 'graph') return;
  const field = $('#g-card:not([hidden]) .gc-key');
  if (!field) return;
  const { Ed, L } = window;
  if (!Ed || !L) return;
  const maps = [L.get('wb-graph-map'), L.get('wb-global-map')].filter((m): m is EdwinKeymap => m instanceof Ed.Keymap);
  for (const name of ['wb-graph-clear-selection', 'wb-esc']) {
    const cmd = L.intern(name), proc = L.fnOrNull(cmd);
    if (!proc) continue;
    const key = Ed.whereIs(cmd, maps).find(k => !k.split(' ').some(browserOwnsKey) && L.fnOrNull(Ed.lookupWith(maps, k)) === proc);
    if (key) { field.textContent = label(key) + ', '; return; }
  }
  field.textContent = '';
}

export function graphSelect(id: string | null) {
  const card = $('#g-card')!, g = id ? G.N.get(id) : undefined;   // a card's button can outlive the node it names (F-A47)
  G.sel = g ? id : null;
  if (!g || !id) { card.hidden = true; graphKick(); return; }
  card.hidden = false; card.replaceChildren();
  const row = g.kind === 'session' ? meshFlat().find(r => 'mesh:' + r.id === id) : undefined, onMesh = g.kind === 'host' || g.kind === 'project' || g.kind === 'session';
  const head = el('div', 'gc-head'); head.innerHTML = '<b></b><span class="badge"></span><button class="mini gc-x" title="Show everything again">✕</button>';
  const close = $('.gc-x', head)!; close.dataset.command = 'wb-graph-clear-selection';
  close.onclick = () => runCommand('wb-graph-clear-selection');
  $('b', head)!.textContent = g.label; $('.badge', head)!.textContent = (g.kind === 'buffer' ? 'page' : g.kind === 'ghost' ? 'no page yet' : onMesh ? (row ? meshName(row) + ' @' + row.host : g.kind) : badgeOf(g.ref!)) + (g.ref ? tagsOf(g.ref).map(t => ' #' + t).join('') : '');
  const nb = G.E.filter(e => e.a === id || e.b === id).map(e => ({ id: e.a === id ? e.b : e.a, type: e.type }));
  const pre = el('pre'); pre.textContent = g.ref ? (g.kind === 'buffer' ? pageText(g.ref as PageNode).split('\n').slice(0, 8).join('\n') : snapshotText(g.ref, 8)) : row ? meshText(row)
    : onMesh ? nb.length + ' live session' + (nb.length === 1 ? '' : 's') + ' ' + (g.kind === 'host' ? 'on this host.' : 'in this project.') : 'Linked from ' + nb.map(x => G.N.get(x.id)?.label).join(', ') + '.';
  const links = el('div', 'gc-links');
  for (const x of nb.slice(0, 12)) { const b = el('button', 'chip'); b.textContent = (G.N.get(x.id)?.label || '?') + ' · ' + x.type; b.onclick = () => { graphSelect(x.id); graphCenter(x.id); }; links.append(b); }
  const acts = el('div', 'ex-btns');
  const B = (label: string, command: `wb-graph-${string}`) => {
    const b = el('button', 'tb', label); b.dataset.command = command; b.onclick = () => runCommand(command); acts.append(b);
  };
  if (g.ref) {
    const ad = el('div', 'gc-addr'), code = el('code'), cp = el('button', 'mini', '⧉');
    code.textContent = addrOf(g.ref); cp.title = 'Copy the address'; cp.dataset.command = 'wb-graph-copy-address';
    cp.onclick = () => runCommand('wb-graph-copy-address'); ad.append(code, cp); card.append(ad);
  }
  if (g.kind === 'ghost') B('Create page', 'wb-graph-open');
  if (g.kind === 'buffer') B('Open in editor', 'wb-graph-open');
  if (row) B('Show in the Agents view', 'wb-graph-open');
  if (g.ref) B('Show on canvas', g.kind === 'buffer' ? 'wb-graph-show-on-canvas' : 'wb-graph-open');
  if (g.ref?.kind === 'frame') B('Enter as workspace', 'wb-graph-enter-workspace');
  else if (g.ref) B('Open as tab', 'wb-graph-open-focus-tab');
  const hint = el('div', 'gc-hint', 'Neighbours of ' + g.label + ' are bright; the rest is dimmed. ');
  hint.append(el('span', 'gc-key'), '✕ or a click on empty space will show all.');
  card.append(head, pre, ...(nb.length ? [links] : []), acts, hint);
  refreshGraphSelectionKey();
  graphKick();
}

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
export function graphCenter(id: string) {
  const p = G.pos.get(id); if (!p) return;
  const from = { ...G.cam }, t0 = performance.now();
  cancelAnimationFrame(centerFrame);
  const step = (now: number) => {
    centerFrame = 0;
    if (VIEW !== 'graph' || G.sel !== id) return;
    const k = Math.min(1, (now - t0) / 300), e = 1 - (1 - k) ** 3;
    G.cam.x = from.x + (p.x - from.x) * e; G.cam.y = from.y + (p.y - from.y) * e;
    graphDraw(); if (k < 1) centerFrame = requestAnimationFrame(step);
  };
  centerFrame = requestAnimationFrame(step);
}

export function mountGraph(context: ViewContext): void {
  graphContext = context;
  const { commands, signal } = context;
  context.onDispose(() => { restored = false; graphStop(); });
  for (const [dir, key] of [['left', 'h'], ['down', 'j'], ['up', 'k'], ['right', 'l']] as const) {
    const name = `wb-graph-${dir}` as const;
    commands.register(name, `Select the graph node to the ${dir}`, () => graphMove(key), undefined, undefined, 'graph');
    commands.bind('graph', key, name);
  }
  commands.register('wb-graph-actions', 'Open actions of the selected graph node', cardActions, undefined, selectedGraphNode, 'graph');
  commands.bind('graph', '.', 'wb-graph-actions');
  commands.register('wb-graph-open', 'Open the selected graph node', graphOpenSelected, undefined, selectedGraphNode, 'graph');
  commands.bind('graph', 'RET', 'wb-graph-open');
  const withRef = () => selectedGraphNode()?.ref;
  context.commands.register('wb-graph-clear-selection', 'Graph: Clear selection', () => graphSelect(null), undefined, selectedGraphNode, 'graph');
  context.commands.register('wb-graph-copy-address', 'Graph: Copy the address', () => {
    const ref = withRef(); if (ref) copyText(addrOf(ref));
  }, undefined, withRef, 'graph');
  context.commands.register('wb-graph-show-on-canvas', 'Graph: Show on canvas', () => {
    const ref = withRef(); if (ref) return context.open('canvas', { kind: 'node', id: ref.id });
  }, undefined, withRef, 'graph');
  context.commands.register('wb-graph-enter-workspace', 'Graph: Enter as workspace', () => {
    const ref = withRef(); if (ref?.kind === 'frame') { setView('canvas'); wsEnter(ref); }
  }, undefined, () => withRef()?.kind === 'frame', 'graph');
  context.commands.register('wb-graph-open-focus-tab', 'Graph: Open as tab', () => {
    const ref = withRef(); if (ref && ref.kind !== 'frame') { setView('canvas'); focusOpen(ref); }
  }, undefined, () => { const ref = withRef(); return ref && ref.kind !== 'frame'; }, 'graph');
  context.commands.register('wb-graph-jump-folder', 'Graph: Jump to folder', () => {
    const g = selectedGraphNode(); if (g?.kind === 'folder' && g.ref?.kind === 'frame') jumpFolder(g.ref);
  }, undefined, () => selectedGraphNode()?.kind === 'folder', 'graph');
  gCanvas.addEventListener('pointerdown', ev => {
    if (endDrag) return;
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
    const end = endDrag = () => {
      gCanvas.removeEventListener('pointermove', mv); gCanvas.removeEventListener('pointerup', up);
      gCanvas.removeEventListener('pointercancel', end); gCanvas.removeEventListener('lostpointercapture', end);
      endDrag = undefined; G.drag = null;
      if (gCanvas.hasPointerCapture(ev.pointerId)) gCanvas.releasePointerCapture(ev.pointerId);
    };
    const up = (e: PointerEvent) => {
      if (e.pointerId !== ev.pointerId) return;
      end();
      if (!moved) graphSelect(id && G.N.has(id) ? id : null);
      graphKick();
    };
    gCanvas.addEventListener('pointermove', mv); gCanvas.addEventListener('pointerup', up);
    gCanvas.addEventListener('pointercancel', end); gCanvas.addEventListener('lostpointercapture', end);
  }, { signal });
  gCanvas.addEventListener('pointermove', ev => {
    if (G.drag || ev.buttons) return;
    const r = gCanvas.getBoundingClientRect(), id = gHit(ev.clientX - r.left, ev.clientY - r.top);
    if (id !== G.hover) { G.hover = id; gCanvas.style.cursor = id ? 'pointer' : 'grab'; graphDraw(); }
  }, { signal });
  gCanvas.addEventListener('pointerleave', () => { if (G.hover) { G.hover = null; graphDraw(); } }, { signal });
  gCanvas.addEventListener('dblclick', ev => {
    const r = gCanvas.getBoundingClientRect(), g = G.N.get(gHit(ev.clientX - r.left, ev.clientY - r.top)!); if (!g) return;
    if (G.sel !== g.id) graphSelect(g.id);
    runCommand(g.kind === 'folder' ? 'wb-graph-jump-folder' : 'wb-graph-open');
  }, { signal });
  gCanvas.addEventListener('wheel', e => {
    e.preventDefault();
    const r = gCanvas.getBoundingClientRect(), sx = e.clientX - r.left, sy = e.clientY - r.top, before = gToWorld(sx, sy);
    G.cam.z = clamp(G.cam.z * Math.exp(-e.deltaY * (e.deltaMode ? 0.05 : 0.002)), 0.15, 4);
    const after = gToWorld(sx, sy); G.cam.x += before.x - after.x; G.cam.y += before.y - after.y;
    graphDraw();
  }, { passive: false, signal });
  const search = $<HTMLInputElement>('#g-q')!;
  search.addEventListener('input', () => graphDraw(), { signal });
  context.commands.register('wb-graph-search-select', 'Graph: Select first search match', () => {
    const query = search.value.trim().toLowerCase();
    for (const g of G.N.values()) if (g.label.toLowerCase().includes(query)) { graphSelect(g.id); graphCenter(g.id); break; }
  }, undefined, undefined, 'graph');
  context.commands.bind('graph-search', 'RET', 'wb-graph-search-select');
  for (const [id, name, doc] of graphFilters) {
    const input = $<HTMLInputElement>('#' + id)!;
    context.commands.register(name, doc, () => {
      if (id === 'g-mesh' && !INFO?.mesh) return;
      input.checked = !input.checked;
      context.state.write(Object.fromEntries(graphFilters.map(([key]) => [key, $<HTMLInputElement>('#' + key)!.checked])));
      graphRebuild();
    }, undefined, () => id !== 'g-mesh' || !!INFO?.mesh, 'graph');
    input.dataset.command = name;
    input.addEventListener('change', () => { input.checked = !input.checked; runCommand(name); }, { signal });
  }
  context.commands.register('wb-graph-fit', 'Graph: Fit', () => { graphFit(); graphDraw(); }, undefined, undefined, 'graph');
  const fit = $('#g-fit')!; fit.dataset.command = 'wb-graph-fit';
  fit.addEventListener('click', () => runCommand('wb-graph-fit'), { signal });
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => { graphColors(); if (VIEW === 'graph') graphDraw(); }, { signal });
}
