import { sessShown } from '../board/connection';
import { INFO } from '../board/rpc';
import { attnSignal } from '../board/shell-tools';
import { confirmSessionKill } from '../canvas/nodes';
import { ACP_BAD, AcpBackend, adoptOrphan, agentLabel } from '../cards/agent';
import { vtext } from '../cards/agent-items';
import { webUrlOk } from '../cards/create';
import { PtyBackend } from '../cards/terminal';
import { copyText } from '../core/clipboard';
import { $, clamp, el, hhmm } from '../core/dom';
import { readNumber } from '../core/number';
import { live, S } from '../core/state';
import { openPicker } from '../shell/palette';
import { runCommand } from '../shell/view-commands';
import { mountAgentTree, type AgentTree } from './agent-tree';
import { ago as agoShort } from './agent-tree-rows';
import { closeNote, finishedRender, finishedSoon, mountFinished, noteShown, openNote } from './finished';
import { closeMade, madeOpen, madeRender, madeShown, mountMade } from './made';
import { closeUnseen, unseenOpen, unseenShown } from './unseen';
import { G, graphRebuild, graphSelect } from './graph';
import type { ViewContext } from './registry';
import { OBS, openObservedTerminal, sessionClient, type SessionViewer } from './sessions';
import { steerBox } from './steer';
import { VIEW } from './visit';
import { setMeshW, wireMeshGrip } from './tasks';

// ------------------------------------------------------------------ agents on the mesh: every session the hub runs or is told of (§3.8.3, F-A47)
export { OBS, sessionClient };
let context: ViewContext;
let agentTree: AgentTree;
type SessionTarget = { kind: 'session' | 'observed' | 'agent-row'; id: string; epoch?: number; source?: string };
let openedTarget: SessionTarget | undefined;
const viewers: Partial<Record<'$agents' | '$agentsAttach', SessionViewer>> = {};
export const MESH: { open: string | null; ended: boolean; facts: boolean; collapsed: Set<string>; graph: string; topo: string; t: number } = { open: null, ended: false, facts: false, collapsed: new Set(), graph: '', topo: '', t: 0 };
const MESH_ROWS = new Map<string, HTMLElement>(), MESH_GROUPS = new Map<string | null, HTMLElement>();
const meshByTask = $<HTMLInputElement>('#mesh-by-task')!;
export const MESH_PANE: { row: string | null; hubKey: string; actions: string; node: TermNode | AcpNode | null; attach: string; committed: boolean; terminal: boolean; rows: string[] } =
  { row: null, hubKey: '', actions: '', node: null, attach: '', committed: false, terminal: false, rows: [] };
// The hub session an observed one runs in: its WB_SESSION, believed only from the host that session is on.
export function obsSess(o: ObservedSession, hub = context.sessions.list().hub): SessionSummary | null {
  // A subagent can inherit the enclosing hub sid even when its parent was never reported.
  if (!o.wbSession || o.parent) return null;
  const s = hub[o.wbSession];
  return s && s.host === o.host ? s : null;
}
// What a hub session's own harness says of it: the latest of the records that name it, since an older one may still be live.
export function sessObs(s: SessionSummary): ObservedSession | undefined {
  return Object.values(OBS).filter(o => obsSess(o)?.sid === s.sid).sort((a, b) => b.lastAt - a.lastAt)[0];
}
export function obsPut(o: ObservedSession | undefined, was = o && OBS[o.id]?.state): void {
  if (!o?.id) return;
  if (o.leads && o.endedAt && !OBS[o.id]?.endedAt) finishedSoon();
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
// How a session stands by what the hub alone says of it.
function hubStatus(s: SessionSummary | null): RowStatus {
  const p = s?.acp?.pending?.[0], since = p?.ts ?? s?.updatedAt ?? 0;
  if (!s || !s.alive) return { state: 'ended', since };
  switch (s.state) {
    case 'waiting_permission': return { state: 'needs_you', since, reason: 'a permission' };
    case 'waiting_input': return { state: 'needs_you', since, reason: p?.title };
    case 'error': return { state: 'stalled', since, reason: 'its last turn failed: ' + (s.fault?.message || s.acp?.last?.error?.message || 'an error') };
    case 'running': return { state: 'working', since };
    default: return { state: s.acp?.last ? 'turn_ended' : 'idle', since };
  }
}
// The overview's rows: observed sessions with their subagents under them, then the agent sessions of the hub that
// no harness reports. Either side saying a session waits for you makes it waiting.
export function meshRows(includeSid?: string): MeshRow[] {
  const { hub, observed } = context.sessions.list();
  const rows = new Map<string, MeshRow>(), aliases = new Map<string, MeshRow>(), joined = new Set<string>(), top: MeshRow[] = [];
  for (const o of Object.values(observed)) {
    const sess = obsSess(o, hub), acp = sess?.kind === 'acp' ? sess : null, ended = o.endedAt != null; if (sess) joined.add(sess.sid);
    // The hub knows more of a turn that failed or waits, but its failure hides no question that is open since.
    const byHub = !!acp && (ended || ACP_BAD.has(acp.state) && !(acp.alive && acp.state === 'error' && o.status?.state === 'needs_you'));
    const at = o.worksIn && o.worksIn.repoRoot !== o.repoRoot ? { ...o.worksIn, worktree: null, branch: null } : o;   // not in the folder it was started in
    const r: MeshRow = { id: o.id, host: o.host, harness: o.harness, project: o.project, repo: at.repo || o.project,
      task: acp?.acp?.task ?? o.task ?? null,
      repoRoot: at.repoRoot || null, worktree: at.worktree || null, branch: at.branch || null,
      parent: o.parent || o.forkedFrom?.observed || sess?.parent || null, title: acp?.title || o.title, number: o.number, spoken: o.spoken, state: byHub ? acp!.state : o.state,
      since: o.startedAt, at: o.lastAt, live: ended ? !!acp?.alive : true, obs: o, sess, card: (sess && S?.nodes[sess.sid]) || null, kids: [], status: byHub || !o.status ? hubStatus(acp) : o.status, holds: false };
    rows.set(r.id, r); if (sess && !aliases.has(sess.sid)) aliases.set(sess.sid, r);
  }
  for (const s of Object.values(hub)) if ((s.kind === 'acp' || s.sid === includeSid) && !joined.has(s.sid)) {
    const card = S?.nodes[s.sid] || null, agent = s.kind === 'pty' ? 'Shell' : agentLabel(s.acp?.agent), project = s.project || (s.projectRoot || s.cwd)?.replace(/\/+$/, '').split('/').pop() || '(no cwd)';
    rows.set(s.sid, { id: s.sid, host: s.host, harness: agent, project, repo: s.repo || project,
      task: s.acp?.task ?? null,
      repoRoot: s.repoRoot || null, worktree: s.worktree || null, branch: s.branch || null, parent: s.parent || null,
      title: s.kind === 'pty' ? card?.name || s.sid : s.title || agent, number: s.number, spoken: s.spoken, state: s.state, since: s.createdAt, at: s.updatedAt, live: s.alive, obs: null, sess: s, card, kids: [], status: hubStatus(s), holds: false });
  }
  for (const r of rows.values()) aliases.set(r.id, r);
  const parents = new Map<string, MeshRow>();
  for (const r of rows.values()) {
    const up = r.parent ? aliases.get(r.parent) : undefined;
    r.parent = up?.id || r.parent;   // retain ended/unknown lineage for the detail facts
    if (up && up !== r) parents.set(r.id, up);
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
  // One that has ended keeps its place while anything below it runs: a helper outlives the one that started it.
  const holds = new Set<MeshRow>();
  for (const r of rows.values()) if (r.live) for (let up = parents.get(r.id); up && !holds.has(up); up = parents.get(up.id)) holds.add(up);
  for (const r of rows.values()) { r.holds = holds.has(r); (parents.get(r.id)?.kids || top).push(r); }
  return top;
}
// What its history is read by. An agent that runs as another user reports nothing: the hub knows it.
const treeId = (r: MeshRow): string | undefined => r.obs?.id ?? (INFO?.mesh && r.sess?.acp?.workerClone ? r.sess.sid : undefined);
export function meshFlat(rows: MeshRow[] = meshRows()): MeshRow[] { return rows.flatMap(r => [r, ...meshFlat(r.kids)]); }
export const meshBad = (r: MeshRow): boolean => r.live && ACP_BAD.has(r.state);
export const meshName = (r: { harness: string; project: string }): string => r.harness + ' in ' + r.project;
export const meshWants = (st: SessionState): string => st === 'waiting_permission' ? 'needs permission' : st === 'waiting_input' ? 'asks a question' : 'failed';
const STATUS: Record<string, string> = { needs_you: 'needs you', queued: 'in the queue', unsaid: 'did not say how things stand' };
const meshState = (r: MeshRow): string => (STATUS[r.status.state] ?? r.status.state.replace(/_/g, ' ')) + (r.status.place ? ', place ' + r.status.place : '');
// Whether nothing is left to come of its last turn, or it had none.
const rests = (s: RowStatus): boolean => ['unsaid', 'turn_ended', 'done', 'idle'].includes(s.state);
// Whether a session that the hub runs can be ended from its row: a turn of it is over and nothing runs under it. The hub
// can know of a turn before the harness reports it. Several records can name one session, and what runs is below one of
// them, or names the session as its own while its parent is not known.
function endable(r: MeshRow): boolean {
  const s = r.sess, over = (x?: RowStatus | null) => !!x && rests(x) && !x.left;
  return r.live && s?.kind === 'acp' && s.alive && !!s.acp?.last
    && meshFlat(meshFlat().filter(x => x.sess?.sid === s.sid || x.obs?.wbSession === s.sid && x.host === s.host)).every(x => !x.live || over(x.status) && (x.sess?.kind !== 'acp' || ['idle', 'done'].includes(x.sess.state)));
}
// Whether a session goes on by itself, now or once it has what it waits for.
export const atWork = (s?: RowStatus | null): boolean => !!s && ['working', 'queued', 'waiting'].includes(s.state);
// What a session is doing, in one line.
export function meshDoing(r: MeshRow): string {
  const o = r.obs, p = o?.pending, line = (...xs: (string | null | undefined)[]) => xs.filter(Boolean).join(' ').split('\n')[0].slice(0, 120);
  if (!r.live) return 'ended' + (o?.endReason && o.endReason !== 'session_end' ? ' (' + o.endReason.replace(/_/g, ' ') + ')' : '');
  if (ACP_BAD.has(r.state)) { const what = line(p?.tool, p?.input || p?.message) || line(r.sess?.acp?.pending?.[0]?.title) || line(r.sess?.fault?.message); return meshWants(r.state) + (what ? ': ' + what : ''); }
  if (r.status.state === 'working' && r.state === 'running') return line(o?.doing) || (o?.tool ? line(o.tool.name, o.tool.input) : 'working');
  return meshState(r) + (r.status.reason ? ': ' + line(r.status.reason) : '');
}
// Every agent at any depth, for the finder and the palette. `ahead` is what an agent that
// works or waits scores before one that is idle, and that one before an ended one.
export function agentItems(ahead = 2): PaletteItem[] {
  if (!context) return [];
  const rank = (r: MeshRow) => !r.live ? 0 : rests(r.status) ? 1 : 2;
  return meshFlat().sort((a, b) => rank(b) - rank(a) || b.at - a.at).map(r => ({
    k: r.live ? meshState(r) : 'ended', l: r.title, number: r.number ?? '', score: rank(r) * ahead,
    s: [r.obs?.agentType !== r.title && r.obs?.agentType, r.project, r.host, agoShort(r.at)].filter(Boolean).join(' · '),
    facts: [r.obs?.agentType, r.task, r.project, r.repo, r.host, r.harness, r.live ? meshState(r) : 'ended', r.branch].filter(Boolean).join(' '),
    run: () => { const id = treeId(r); return id ? context.open('agents', { kind: 'agent-tree', id }) : meshOpen(r.id); },
  }));
}
function meshRowEl(r: MeshRow): HTMLElement {
  const row = el('div', 'mesh-row'), main = el('div', 'mesh-main'), sub = el('span', 'mesh-sub'), details = el('span', 'mesh-context');
  const toggle = el('button', 'mini mesh-collapse'), name = el('div', 'mesh-name'), go = el('button', 'mini mesh-canvas', '↗');
  row.dataset.id = r.id; row.setAttribute('role', 'listitem');
  details.append(el('span', 'mesh-repo'), el('span', 'mesh-worktree'), el('span', 'mesh-branch'));
  sub.append(details, el('span', 'mesh-harness'), el('span', 'mesh-model'), el('span', 'mesh-state'));
  name.append(el('span', 'num'), el('b'));
  main.append(name, el('span', 'mesh-doing'), sub, el('span', 'mesh-task'), el('span', 'mesh-collapsed')); row.append(toggle, el('i', 'dot'), main, el('span', 'mesh-at'), go);
  toggle.dataset.command = 'wb-agents-toggle-descendants'; toggle.dataset.commandArg = r.id;
  toggle.onclick = e => {
    e.stopPropagation();
    runCommand('wb-agents-toggle-descendants', r.id);
  };
  go.title = 'Show its card on the canvas';
  go.dataset.command = 'wb-agents-show-on-canvas'; go.dataset.commandArg = r.id;
  go.onclick = e => { e.stopPropagation(); runCommand('wb-agents-show-on-canvas', r.id); };
  if (treeId(r)) {
    const tree = el('button', 'mini mesh-tree', 'Tree');
    tree.title = 'Read this agent’s tree'; tree.dataset.command = 'wb-agents-tree'; tree.dataset.commandArg = r.id;
    tree.onclick = e => { e.stopPropagation(); runCommand('wb-agents-tree', r.id); };
    row.append(tree);
  }
  const end = el('button', 'mini mesh-end', 'End');
  end.title = 'End this finished session; its conversation is kept'; end.dataset.command = 'wb-agents-end'; end.dataset.commandArg = r.id;
  end.onclick = e => { e.stopPropagation(); runCommand('wb-agents-end', r.id); };
  row.append(end);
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
function meshFill(row: HTMLElement, r: MeshRow, depth: number, showProject: boolean, visible: Set<string>): void {
  meshAttr(row, 'class', 'mesh-row' + (r.live ? '' : ' ended') + (meshBad(r) ? ' bad' : '') + (r.id === MESH.open ? ' on' : ''));
  const d = String(depth);
  if (row.dataset.depth !== d) { row.dataset.depth = d; row.style.setProperty('--d', d); }
  meshAttr(row, 'data-card', r.card?.id || '');
  meshAttr(row, 'aria-current', String(r.id === MESH.open));
  meshAttr($('.dot', row)!, 'class', 'dot st-' + (r.live ? r.status.state : 'ended'));
  const set = (sel: string, text: string, title?: string) => {
    const e = $(sel, row)!; meshRowText(e, text); if (title !== undefined) meshAttr(e, 'title', title);
  };
  set('.num', r.number ?? '', r.spoken); set('b', r.title, r.title); set('.mesh-at', agoShort(r.status.since), 'since ' + new Date(r.status.since).toLocaleString());
  set('.mesh-task', r.task || '', r.task || '');
  const model = meshConfig(r, 'model') || r.obs?.model || '', harness = depth && r.obs?.agentType && r.obs.agentType !== r.title ? r.harness + '/' + r.obs.agentType : r.harness;
  set('.mesh-harness', meshShort(harness), harness); set('.mesh-model', model ? ' · ' + meshShort(model) : '', model);
  // How it stands has its own line, unless that is only that its turn is over.
  const doing = meshDoing(r), busy = r.live && (!rests(r.status) || !!r.status.reason);
  set('.mesh-doing', busy ? doing : '', busy ? doing : '');
  set('.mesh-state', [...(depth ? [] : ['@' + r.host]), ...(busy ? [] : [doing])].map(s => ' · ' + s).join(''));
  const worktree = r.worktree?.replace(/\/+$/, '').split('/').pop() || '', branch = r.branch && r.branch !== r.worktree ? r.branch : '';
  set('.mesh-repo', showProject ? meshShort(r.repo.split('/').pop()!) + ' · ' : '', r.repo);
  set('.mesh-worktree', worktree ? meshShort(worktree) + ' · ' : '', r.worktree || '');
  set('.mesh-branch', branch ? meshShort(branch) + ' · ' : '', r.branch || '');
  const toggle = $('.mesh-collapse', row) as HTMLButtonElement, collapsed = MESH.collapsed.has(r.id), descendants = meshFlat(r.kids).filter(shown);
  const label = (collapsed ? 'Expand' : 'Collapse') + ' descendants';
  toggle.toggleAttribute('hidden', !descendants.length); meshRowText(toggle, collapsed ? '▸' : '▾');
  meshAttr(toggle, 'title', label); meshAttr(toggle, 'aria-label', label); meshAttr(toggle, 'aria-expanded', String(!collapsed));
  const summary = $('.mesh-collapsed', row)!; summary.toggleAttribute('hidden', !collapsed || !descendants.length);
  if (!summary.hidden) {
    const worst = descendants.reduce((a, b) => meshSeverity(b) < meshSeverity(a) ? b : a);
    meshAttr(summary, 'data-count', String(descendants.length)); meshAttr(summary, 'data-hidden', String(descendants.filter(x => !visible.has(x.id)).length));
    meshAttr(summary, 'data-state', worst.live ? worst.status.state : 'ended');
    meshRowText(summary, `${descendants.length} descendant${descendants.length === 1 ? '' : 's'} · ${meshBad(worst) ? meshWants(worst.state) : worst.live ? meshState(worst) : 'ended'}`);
  }
  $('.mesh-canvas', row)!.toggleAttribute('hidden', !r.card);
  $('.mesh-end', row)!.toggleAttribute('hidden', !endable(r));
}
// The order of a list; one that waits for its place works as well.
const ORDER = ['needs_you', 'stalled', 'unsaid', 'turn_ended', 'working', 'waiting', 'done', 'idle', 'ended'];
const meshSeverity = (r: MeshRow): number => {
  const at = ORDER.indexOf(r.status.state === 'queued' ? 'working' : r.status.state);
  return !r.live ? ORDER.length - 1 : at < 0 ? 3 : at;
};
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
  const parent = !o?.forkedFrom && r.parent && meshFlat().find(x => x.id === r.parent);
  const origin = o?.forkedFrom;
  if (origin) {
    const d = el('div', 'mesh-kv'), go = el('button', 'mesh-parent', (OBS[origin.observed]?.title || origin.observed) + ' at “' + origin.summary + '”');
    go.title = 'Read the entry it was forked from';
    go.onclick = () => { void context.open('agents', { kind: 'agent-tree', id: origin.observed, node: origin.node }); };
    d.append(el('span', '', 'forked from'), go); out.push(d);
  }
  if (parent) {
    const d = el('div', 'mesh-kv'), go = el('button', 'mesh-parent', parent.title);
    go.title = parent.id; go.onclick = () => meshSelect(parent.id); d.append(el('span', '', 'started by'), go); out.push(d);
  }
  kv('waiting', meshBad(r) && meshDoing(r));
  const work = o?.background;
  if (work) kv('left running', `As of its last stop, ${hhmm(work.at)}; it may have ended since.\n`
    + work.tasks.map(t => t.type + (t.description ? ': ' + t.description : '') + ', first seen ' + hhmm(t.since)).join('\n')
    + (work.total > work.tasks.length ? `\nand ${work.total - work.tasks.length} more` : ''));
  kv('prompt', o?.lastPrompt); kv('reply', o?.lastMessage);
  kv('started', new Date(r.since).toLocaleString()); kv('last active', new Date(r.at).toLocaleString());
  if (o) kv('counts', o.counts.prompts + ' prompt(s), ' + o.counts.tools + ' tool call(s)' + (o.counts.toolFailures ? ', ' + o.counts.toolFailures + ' failed' : ''));
  if (o?.tail.length) out.push(el('pre', '', o.tail.slice(-12).map(t => hhmm(t.at) + ' ' + t.kind.replace(/_/g, ' ') + (t.text ? ' ' + t.text : '')).join('\n')));
  box.replaceChildren(...out);
}
function meshHeader(r: MeshRow): void {
  const box = $('#mesh-detail')!, title = $('h3', box)!, meta = $('.mesh-meta', box)!, b = live.$agents?.backend;
  const number = $('.num', box)!; meshRowText(number, r.number ?? ''); number.title = r.spoken ?? '';
  if (title.textContent !== r.title) title.textContent = r.title; title.title = r.title;
  const values = [r.harness, meshConfig(r, 'model') || r.obs?.model, r.host, r.obs?.cwd || r.sess?.cwd,
    b instanceof AcpBackend ? b.mode() || r.obs?.permissionMode : r.obs?.permissionMode, r.live ? meshState(r) : 'ended'];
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
export function meshViewer(): LiveEntry | undefined {
  return live.$agentsAttach || (live.$agents?.el?.hidden ? undefined : live.$agents);
}
function meshUnmount(slot: '$agents' | '$agentsAttach'): void {
  const viewer = viewers[slot]; if (!viewer) return;
  delete viewers[slot]; delete live[slot];
  viewer.detach();
}
export function meshHide(): void {
  agentTree.close();
  meshUnmount('$agents'); MESH_PANE.node = null;
  const helper = live.$agentsAttach;
  if (!helper) return;
  delete live.$agentsAttach;
  // Keep the PTY and scrollback; its backend gates interactive input while detached.
  helper.el.remove();
}
export function meshClose(): void {
  meshUnmount('$agentsAttach'); meshUnmount('$agents');
  MESH_PANE.row = null; MESH_PANE.hubKey = ''; MESH_PANE.actions = ''; MESH_PANE.node = null;
  MESH_PANE.attach = ''; MESH_PANE.committed = false; MESH_PANE.terminal = false;
  $('#mesh-detail')!.classList.remove('mounted');
}
function meshMount(r: MeshRow, attach = false): void {
  const box = $('#mesh-detail .mesh-viewers')!, s = r.sess;
  const viewer = attach ? openObservedTerminal(box, r)
    : context.sessions.attach(box, { sid: s!.sid, epoch: s!.createdAt, source: s!.host }, r.title);
  const slot = attach ? '$agentsAttach' : '$agents';
  viewers[slot] = viewer; live[slot] = viewer.live;
  if (!attach) MESH_PANE.node = viewer.node;
}
const MESH_SETUP = 'Start a Claude background session, use tmux, or run in a Workbench shell or agent card to control it here.';
function meshAttachReason(r: MeshRow): string {
  if (r.obs?.endedAt != null) return 'The observed session has ended.';
  if (!r.obs?.attach) return 'Started in a terminal the hub cannot reach.';
  if (!INFO?.attach) return 'Terminal attachment is not configured.';
  return '';
}
const meshClaude = (r: MeshRow) => r.obs?.harness === 'claude' || r.obs?.attach?.kind === 'claude';

function meshActionRow(id = MESH_PANE.row ?? undefined): MeshRow | undefined {
  if (VIEW === 'agents' && id && !agentTree.active()) return meshFlat(meshRows(id)).find(r => r.id === id);
}

function meshToggleDescendants(id?: string): void {
  const row = meshActionRow(id);
  if (!row?.kids.length) return;
  if (!MESH.collapsed.delete(row.id)) {
    MESH.collapsed.add(row.id);
    if (meshFlat(row.kids).some(r => r.id === MESH.open)) { openedTarget = undefined; MESH.open = row.id; }
  }
  meshRender();
}

// The viewer of the session holds the connection that ends it, so the row is selected first.
async function meshEnd(id?: string): Promise<void> {
  const row = meshActionRow(id);
  if (!row || !endable(row)) return;
  meshSelect(row.id);
  const viewer = live.$agents, backend = viewer?.backend, { createdAt, host } = row.sess!;
  if (!(backend instanceof AcpBackend)) return;
  const still = (): boolean => {
    const now = meshActionRow();
    return live.$agents === viewer && now?.id === row.id && endable(now) && now.sess!.createdAt === createdAt && now.sess!.host === host;
  };
  for (const stop = Date.now() + 8000; !backend.replayed && still() && Date.now() < stop;) await new Promise(r => setTimeout(r, 50));
  // Its own connection can hear of a new turn before the list does.
  if (still()) backend.end(() => still() && backend.sum?.acp?.activity === 'none', true);
}

function meshToggleGrouping(): void {
  meshByTask.checked = !meshByTask.checked;
  MESH_GROUPS.clear(); meshRender();
}

function meshSwitchSource(): void {
  const row = meshActionRow();
  if (row?.sess?.kind !== 'acp' || !viewers.$agents || (!MESH_PANE.terminal && meshAttachReason(row))) return;
  const focused = document.activeElement?.matches('#mesh-detail .mesh-switch');
  meshSetTerminal(!MESH_PANE.terminal);
  if (focused) $('#mesh-detail .mesh-switch')?.focus();
}

function meshOpenManualTerminal(): void {
  const row = meshActionRow();
  if (!row || meshAttachReason(row) || (row.sess && context.sessions.canAttach(row.sess)) || meshClaude(row) || MESH_PANE.terminal) return;
  meshSetTerminal(true); meshFocus();
}

function meshRetryTerminal(): void {
  const backend = live.$agentsAttach?.backend;
  if (VIEW !== 'agents' || !(backend instanceof PtyBackend) || !backend.attachError) return;
  meshUnmount('$agentsAttach'); MESH_PANE.attach = ''; meshRender(); meshFocus();
}

function meshReconcile(r: MeshRow): void {
  const hub = r.sess && context.sessions.canAttach(r.sess) ? r.sess : null;
  const hubKey = hub ? JSON.stringify([hub.host, hub.sid, hub.kind, hub.createdAt]) : '';
  if (hubKey !== MESH_PANE.hubKey) {
    meshUnmount('$agents'); MESH_PANE.node = null; MESH_PANE.hubKey = hubKey;
    if (hub) MESH_PANE.terminal = false;
  }
  if (hub && !viewers.$agents) meshMount(r);
  const claude = meshClaude(r);
  const reason = meshAttachReason(r), canAttach = !reason && hub?.kind !== 'pty';
  const terminal = hub?.kind !== 'pty' && (MESH_PANE.terminal || !hub && MESH_PANE.committed && claude);
  const attach = terminal && canAttach ? JSON.stringify(r.obs!.attach) : '';
  if (attach !== MESH_PANE.attach) {
    meshUnmount('$agentsAttach'); MESH_PANE.attach = attach;
    if (attach) meshMount(r, true);
  }
  const helper = viewers.$agentsAttach?.live;
  if (helper && !live.$agentsAttach) {
    $('#mesh-detail .mesh-viewers')!.append(helper.el);
    live.$agentsAttach = helper;
  }
  const transcript = live.$agents?.el;
  if (transcript && transcript.hidden !== terminal) {
    transcript.hidden = terminal;
    transcript.inert = terminal;
  }
  if (!terminal) live.$agents?.backend?.maybeSeen?.();
  const backend = live.$agentsAttach?.backend, error = backend instanceof PtyBackend ? backend.attachError : '';
  const switchTo = hub?.kind === 'acp' && (canAttach || terminal) ? terminal ? 'Transcript' : 'Terminal' : '';
  const manual = canAttach && !hub && !claude && !terminal;
  let hint = '';
  if (error) hint = 'Terminal attachment failed: ' + error;
  else if (attach || manual) hint = 'Closing this terminal leaves the agent running.';
  else if (!hub || terminal) hint = reason ? reason + ' ' + MESH_SETUP : 'Click this session or press Enter to open its terminal.';
  const key = JSON.stringify([r.card?.id, hubKey, !!hub && r.live, switchTo, manual, !!error, hint]);
  if (key !== MESH_PANE.actions) {
    MESH_PANE.actions = key; meshActions(r, !!hub, switchTo, manual, !!error, hint);
  }
  meshFactsMode();
}
function meshActions(r: MeshRow, reachable: boolean, switchTo: string, manual: boolean, retry: boolean, hint: string): void {
  const box = $('#mesh-detail')!, acts = $('.ex-btns', box)!;
  acts.replaceChildren(); $('.mesh-hint', box)?.remove();
  const B = (label: string, command: `wb-agents-${string}`) => {
    const b = el('button', 'tb', label); b.dataset.command = command; b.onclick = () => runCommand(command); acts.append(b); return b;
  };
  if (r.card) B('Show on canvas', 'wb-agents-show-on-canvas');
  else if (r.sess) B('Add its card', 'wb-agents-add-card');
  B('Copy id', 'wb-agents-copy-id');
  // An epoch-bound PTY viewer is deliberately read/write, not an owner that can kill.
  if (reachable && r.live && r.sess?.kind === 'acp') B('Kill session', 'wb-agents-kill-session').classList.add('mesh-kill');
  if (switchTo) {
    const button = B(switchTo, 'wb-agents-source');
    button.classList.add('mesh-switch'); button.title = 'Switch between Transcript and Terminal';
  }
  if (manual) B('Open terminal', 'wb-agents-open-terminal');
  if (retry) B('Retry', 'wb-agents-retry-terminal');
  if (hint) $('.mesh-head', box)!.append(el('div', 'mesh-hint', hint));
}
function meshSetTerminal(terminal: boolean): void {
  MESH_PANE.terminal = terminal; $('#v-agents')!.classList.add('detail-open'); meshRender();
}
function meshDetail(r: MeshRow): void {
  meshClose(); MESH_PANE.row = r.id;
  const box = $('#mesh-detail')!, head = el('div', 'mesh-head'), back = el('button', 'tb mesh-back', '← Sessions'), toggle = el('button', 'tb mesh-disclose', 'Details'), info = el('div', 'mesh-info');
  info.id = 'mesh-info'; toggle.setAttribute('aria-controls', info.id);
  toggle.dataset.command = 'wb-agents-toggle-details';
  back.dataset.command = 'wb-agents-back';
  toggle.onclick = () => runCommand('wb-agents-toggle-details');
  back.onclick = () => runCommand('wb-agents-back');
  head.append(el('span', 'num'), el('h3', '', r.title), el('div', 'ex-btns'), toggle, el('div', 'mesh-meta'), info); box.replaceChildren(back, head, el('div', 'mesh-viewers'));
  // The hub prompts its own agents itself.
  if (r.obs && r.sess?.kind !== 'acp') box.append(steerBox(r.obs.id));
}
function targetRow(r: MeshRow, t: SessionTarget): boolean {
  if (t.kind === 'observed') return r.obs?.id === t.id;
  if (t.kind === 'agent-row') return r.id === t.id || r.sess?.sid === t.id;
  const s = r.sess;
  return !!s && s.sid === t.id && (t.epoch === undefined || s.createdAt === t.epoch) && (t.source === undefined || s.host === t.source);
}
function meshSelect(id: string, commit = false, target?: SessionTarget): void {
  const all = meshRows(id), flat = meshFlat(all), row = target ? flat.find(r => targetRow(r, target)) : flat.find(r => r.id === id);
  // A standalone PTY is only part of this view when explicitly requested.
  openedTarget = target ?? (!row?.obs && row?.sess?.kind === 'pty' ? { kind: 'session', id } : undefined);
  if (row) {
    id = row.id;
    const expand = (rows: MeshRow[]): boolean => rows.some(r => {
      if (r.id === id) return true;
      if (!expand(r.kids)) return false;
      MESH.collapsed.delete(r.id); return true;
    });
    expand(all);
  }
  closeNote(); closeMade(); closeUnseen();
  if (commit || target) $('#v-agents')!.classList.add('detail-open');
  MESH.open = id; meshRender(commit);
  $(`#mesh-list .mesh-row[data-id="${CSS.escape(id)}"]`)?.scrollIntoView({ block: 'nearest' });
  if (commit) {
    const list = $('#mesh-list')!;
    if (list.getClientRects().length) list.focus({ preventScroll: true });
    else if (live.$agentsAttach) meshFocus();   // the single-pane layout hides the list
  }
}
export function meshBack(): void {
  $('#v-agents')!.classList.remove('detail-open');
  if (openNote || madeOpen || unseenOpen()) { closeNote(); closeMade(); closeUnseen(); meshRender(); }
  if (MESH_PANE.committed || MESH_PANE.terminal) {
    MESH_PANE.committed = false; MESH_PANE.terminal = false; meshRender();
  }
  $('#mesh-list')!.focus();
}
function meshMove(by: number): void {
  const rows = MESH_PANE.rows; if (!rows.length) return;
  $('#v-agents')!.classList.remove('detail-open');
  const i = Math.max(0, rows.indexOf(MESH.open || '')); meshSelect(rows[clamp(i + by, 0, rows.length - 1)]); $('#mesh-list')!.focus();
}
function meshFocus(): void {
  const L = meshViewer();
  if (L?.ta) L.ta.focus(); else if (L?.term) { L.fitNow?.(); L.term.focus(); }
  else $('#mesh-detail button:not(.mesh-back)')?.focus();
}
function meshEnter(): void {
  $('#v-agents')!.classList.add('detail-open'); meshRender(true); meshFocus();
}
const holdsOpen = (r: MeshRow): boolean => r.id === MESH.open || r.kids.some(holdsOpen);
// An ended row shows on request, and else only as the open one or as a parent of one that shows.
const shown = (r: MeshRow): boolean => MESH.ended || r.live || r.holds || holdsOpen(r);
export function meshRender(commit = false): void {
  finishedRender(); madeRender();
  const box = $('#mesh-list');
  if (!box || VIEW !== 'agents' || context.signal.aborted || agentTree.active()) return;
  if (!document.body.classList.contains('pane-drag')) setMeshW(S.meshW);
  const target = openedTarget;
  const all = meshRows(target?.kind !== 'observed' ? target?.id : undefined), flat = meshFlat(all), ranks = new Map<string, number>(), groups = new Map<string | null, MeshRow[]>();
  if (target) MESH.open = flat.find(r => targetRow(r, target))?.id ?? null;
  else if (!flat.some(r => r.id === MESH.open)) MESH.open = flat.find(r => r.sess?.sid === MESH.open)?.id ?? MESH.open;
  // A hub session that starts to report becomes the row of its record: the selection and its viewer stay.
  if (MESH_PANE.row && flat.some(r => r.id === MESH.open && r.sess?.sid === MESH_PANE.row)) MESH_PANE.row = MESH.open;
  // A row stands as high as what is below it.
  const rank = (r: MeshRow): number => {
    const known = ranks.get(r.id); if (known != null) return known;
    const value = Math.min(meshSeverity(r), ...r.kids.map(rank)); ranks.set(r.id, value); return value;
  };
  const order = (a: MeshRow, b: MeshRow) => rank(a) - rank(b) || b.since - a.since || a.id.localeCompare(b.id);
  const byTask = meshByTask.checked;
  for (const r of all.filter(shown).sort((a, b) => (byTask ? Number(!a.task) - Number(!b.task) : 0) || order(a, b))) {
    const key = byTask ? r.task : r.repo, group = groups.get(key);
    if (group) group.push(r); else groups.set(key, [r]);
  }
  const lines: { r: MeshRow; d: number; showProject: boolean; head?: string | null }[] = [];
  // Every session names its project, and a helper does when it works in another one than its parent.
  const walk = (r: MeshRow, d: number, parentRepo: string | null, head?: string | null) => {
    lines.push({ r, d, showProject: !!r.repo && r.repo !== parentRepo, head });
    if (!MESH.collapsed.has(r.id)) r.kids.filter(shown).sort(order).forEach(k => walk(k, d + 1, r.repo));
  };
  for (const [name, rows] of groups) rows.forEach((r, i) => walk(r, 0, null, i ? undefined : name));
  MESH_PANE.rows = lines.map(l => l.r.id);
  const visible = new Set(MESH_PANE.rows), present = new Set(flat.map(r => r.id));
  if (!target && (!MESH.open || !visible.has(MESH.open))) MESH.open = lines[0]?.r.id || null;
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
  if (openNote || madeOpen || unseenOpen()) meshClose();
  if (openNote && noteShown($('#mesh-detail')!)) { /* a closing record is read instead */ }
  else if (madeOpen) madeShown($('#mesh-detail')!);
  else if (unseenOpen()) unseenShown($('#mesh-detail')!);
  else if (selected) {
    if (selected.id !== MESH_PANE.row) meshDetail(selected);
    if (commit) MESH_PANE.committed = true;
    meshReconcile(selected);
    meshHeader(selected);
    meshInfo($('#mesh-detail .mesh-info')!, selected);
  } else {
    meshClose();
    $('#mesh-detail')!.replaceChildren(el('p', 'muted', target ? 'Session ' + target.id + ' is no longer available.' : 'Select a session.'));
    if (!target) $('#v-agents')!.classList.remove('detail-open');
  }
  lines.forEach(l => meshFill(MESH_ROWS.get(l.r.id)!, l.r, l.d, l.showProject, visible));
}
// Open the Agents view, selecting the named session without adding a card.
export function meshOpen(id?: string | null): void {
  if (!id) { void context.open('agents').catch(() => {}); return; }
  // A row id may identify an observation or its hub session. Keep the row
  // address across boot rather than guessing from an incomplete RPC snapshot.
  void context.open('agents', { kind: 'agent-row', id }).catch(() => {});
}
export function openSessionTarget(t: JsonObject): void {
  const number = typeof t.id === 'string' && readNumber(t.id), named = number ? meshFlat().find(r => r.number === number) : undefined;
  if (named) t = t.kind === 'agent-tree' && !treeId(named) ? { kind: 'agent-row', id: named.id } : { ...t, id: named.id };
  if (t.kind === 'agent-tree') {
    if (!agentTree.active()) meshHide();
    agentTree.open(t);
    return;
  }
  let target: SessionTarget;
  if (t.kind === 'session') {
    const s = context.sessions.resolve(t.sid as string, t.epoch as number | undefined, t.source as string | undefined);
    target = { kind: 'session', id: s.sid, epoch: s.createdAt, source: s.host };
  } else {
    const id = t.id as string;
    if (t.kind === 'observed' && !Object.hasOwn(context.sessions.list().observed, id)) throw new Error('No observed session ' + id);
    target = { kind: t.kind === 'observed' ? 'observed' : 'agent-row', id };
  }
  // Changing rows clears the selection in meshDetail. A presentation of the
  // same row keeps any explicit Terminal choice without committing a new one.
  agentTree.close();
  meshSelect(target.id, false, target);
}
// The graph follows the mesh: a session that starts or ends moves the layout, a change of state or title only redraws.
export function graphMesh(): void {
  if (VIEW !== 'graph' || !INFO?.mesh || !($('#g-mesh') as HTMLInputElement).checked) return;
  const rows: MeshRow[] = [], places: string[] = [];
  const walk = (r: MeshRow, up: string) => {
    if (r.live) { rows.push(r); places.push([r.id, r.host, r.repo, up, r.card?.id || ''].join(' ')); }
    r.kids.forEach(k => walk(k, r.live ? r.id : up));
  };
  meshRows().forEach(r => walk(r, ''));
  const topo = places.join('\n'), sig = topo + '\n' + rows.map(r => r.state + ' ' + r.title).join('\n');
  const sel = rows.find(r => 'mesh:' + r.id === G.sel), pre = sel && $('#g-card pre');
  if (sig !== MESH.graph) { const moved = topo !== MESH.topo; MESH.graph = sig; MESH.topo = topo; graphRebuild(moved); if (G.sel && (moved || G.sel.startsWith('mesh:'))) graphSelect(G.sel); }   // the open card names its neighbours
  else if (sel && pre && pre.textContent !== meshText(sel)) pre.textContent = meshText(sel);   // its text in place: the card's buttons stay under the pointer
}
// A session in a few lines, for its card in the graph.
export function meshText(r: MeshRow): string { const o = r.obs; return [meshDoing(r), o?.cwd || r.sess?.cwd, o?.lastPrompt && '› ' + o.lastPrompt, ...(o?.tail.slice(-5).map(t => hhmm(t.at) + ' ' + t.kind.replace(/_/g, ' ') + (t.text ? ' ' + t.text : '')) || [])].filter(Boolean).join('\n'); }

export function mountAgents(ctx: ViewContext): void {
  context = ctx;
  const { signal } = ctx;
  wireMeshGrip(ctx);
  const ended = $<HTMLInputElement>('#mesh-ended')!;
  const { commands } = ctx;
  agentTree = mountAgentTree(ctx, id => {
    if (OBS[id]) meshSelect(id, false, { kind: 'observed', id }); else meshRender();
    meshBack();
  });
  mountFinished(ctx, () => meshRender());
  mountMade(ctx, () => meshRender());
  const hasRow = () => MESH_PANE.row !== null && !agentTree.active();
  const command = (name: `wb-agents-${string}`, doc: string, action: () => void, ...keys: string[]) => {
    commands.register(name, doc, action, undefined, undefined, 'agents');
    for (const key of keys) commands.bind('agents', key, name);
  };
  command('wb-agents-next', 'Select the next agent session', () => meshMove(1), 'j', '<down>');
  command('wb-agents-prev', 'Select the previous agent session', () => meshMove(-1), 'k', '<up>');
  command('wb-agents-enter', 'Open or focus the selected session', meshEnter, 'RET');
  command('wb-agents-back', 'Go back to the session list', meshBack, 'ESC');
  command('wb-agents-source', 'Switch between Transcript and Terminal', meshSwitchSource, 't');
  command('wb-agents-find', 'Find an agent', () => openPicker('Find an agent by number, name, type, task, project, host or state', agentItems(1000)), '/');
  command('wb-agents-group', 'Group sessions by task or repository', meshToggleGrouping, 'g');
  commands.register('wb-agents-focus-request', 'Agents: Inspect the current request', () => {
    const b = meshViewer()?.backend;
    if (b instanceof AcpBackend) b.focusRequest();
  }, undefined, () => {
    const b = meshViewer()?.backend;
    return b instanceof AcpBackend && b.canFocusRequest;
  }, 'agents');
  commands.bind('agents', 'i', 'wb-agents-focus-request');
  command('wb-agents-refresh', 'Refresh the session list and reconnect a disconnected viewer', () => {
    const b = live.$agents?.backend;
    if (b instanceof AcpBackend) b.reconnect();
    meshRender();
  }, 'r');
  commands.bind('agents', 'e', 'wb-agents-toggle-ended');
  commands.register('wb-mesh-reset-width', 'Agents: reset session list width', () => setMeshW(undefined, true), undefined, undefined, 'agents');
  for (const [key, name, label, delta] of [
    ['<left>', 'wb-mesh-list-narrower', 'narrower', -16], ['<right>', 'wb-mesh-list-wider', 'wider', 16],
  ] as const) {
    commands.register(name, `Agents: make the session list ${label}`,
      () => setMeshW($('.mesh-side')!.getBoundingClientRect().width + delta, true), undefined, undefined, 'agents');
    commands.bind('mesh-grip', key, name);
  }
  const rowId = { optional: 'string' } as const;
  commands.register('wb-agents-tree', 'Agents: Read the selected agent’s tree', (id?: string) => {
    const row = meshActionRow(id), tree = row && treeId(row);
    if (tree) return ctx.open('agents', { kind: 'agent-tree', id: tree });
  }, rowId, () => { const row = meshActionRow(); return !!row && !!treeId(row); }, 'agents');
  commands.bind('agents', 'T', 'wb-agents-tree');
  ctx.commands.bind('agents-composer', 'ESC', 'wb-agents-back');
  ctx.commands.register('wb-agents-toggle-ended', 'Agents: Toggle ended sessions', () => {
    ended.checked = MESH.ended = !MESH.ended; meshRender();
  }, undefined, undefined, 'agents');
  ctx.commands.register('wb-agents-toggle-details', 'Agents: Toggle session details', () => {
    const viewer = meshViewer();
    if (viewer) { MESH.facts = !MESH.facts; meshFactsMode(); viewer.fitNow?.(); }
  }, undefined, hasRow, 'agents');
  ctx.commands.register('wb-agents-toggle-descendants', 'Agents: Expand or collapse descendants', meshToggleDescendants, rowId, hasRow, 'agents');
  ctx.commands.register('wb-agents-show-on-canvas', 'Agents: Show its card on the canvas', id => {
    const card = meshActionRow(id)?.card;
    if (card) return ctx.open('canvas', { kind: 'node', id: card.id });
  }, rowId, hasRow, 'agents');
  ctx.commands.register('wb-agents-add-card', 'Agents: Add the session’s card', async () => {
    const row = meshActionRow();
    if (!row?.sess || row.card) return;
    const session = row.sess;
    await ctx.open('canvas');
    if (ctx.sessions.list().hub[session.sid]?.createdAt === session.createdAt) adoptOrphan(session);
  }, undefined, hasRow, 'agents');
  ctx.commands.register('wb-agents-copy-id', 'Agents: Copy session ID', () => {
    const row = meshActionRow();
    if (row) copyText(row.obs?.key || row.id);
  }, undefined, hasRow, 'agents');
  const killTarget = () => {
    const row = meshActionRow();
    return row?.sess?.kind === 'acp' && row.live ? row : undefined;
  };
  ctx.commands.register('wb-agents-kill-session', 'Agents: Request to end this session', () => {
    const n = MESH_PANE.node, viewer = live.$agents, row = killTarget();
    if (n?.kind !== 'acp' || !viewer || !row?.sess) return;
    const session = row.sess;
    confirmSessionKill(n, viewer, () => {
      const current = killTarget();
      return MESH_PANE.node === n && live.$agents === viewer && current?.id === row.id &&
        current.sess?.createdAt === session.createdAt && current.sess.host === session.host;
    });
  }, undefined, () => !!killTarget(), 'agents');
  ctx.commands.register('wb-agents-end', 'Agents: Request to end this finished session', meshEnd, rowId, () => {
    const row = meshActionRow();
    return !!row && endable(row);
  }, 'agents');
  ctx.commands.register('wb-agents-open-terminal', 'Agents: Open terminal', meshOpenManualTerminal, undefined, hasRow, 'agents');
  ctx.commands.register('wb-agents-retry-terminal', 'Agents: Retry terminal attachment', meshRetryTerminal, undefined, hasRow, 'agents');
  const find = $('#mesh-find')!;
  find.dataset.command = find.dataset.keyTip = 'wb-agents-find';
  find.addEventListener('click', () => runCommand('wb-agents-find'), { signal });
  ended.dataset.command = 'wb-agents-toggle-ended'; meshByTask.dataset.command = 'wb-agents-group';
  ended.addEventListener('change', () => { ended.checked = MESH.ended; runCommand('wb-agents-toggle-ended'); }, { signal });
  meshByTask.addEventListener('change', () => { meshByTask.checked = !meshByTask.checked; runCommand('wb-agents-group'); }, { signal });
  const ages = setInterval(() => meshRender(), 30000);
  ctx.onDispose(() => clearInterval(ages));
}
