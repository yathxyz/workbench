import { copyText } from '../board/connection';
import { $, el } from '../core/dom';
import { appPath } from '../core/urls';
import { toast } from '../shell/chrome';
import { runCommand } from '../shell/view-commands';
import { TreeWindow, type BodyChunk, type TreeNode, type TreePage, type TreeRow } from './agent-tree-page';
import { forkBox, type ReadContext } from './fork';
import { hashLeaveAddress } from './navigator';
import type { ViewContext } from './registry';

interface Address { id: string; agent?: string; node?: string }
interface Anchor { key?: string; offset: number; top: number }
type Query = Record<string, string | number>;
type Jump = 'first' | 'last' | 'message' | 'question' | 'error' | 'edit';

// Parse the raw fragment: decoding it before splitting would turn an opaque
// worker name containing '&' or '+' into a different address.
export function agentTreeTarget(): JsonObject | undefined {
  if (!location.hash.startsWith('#agent-tree=')) return;
  const params = new URLSearchParams(location.hash.slice(1));
  const target: JsonObject = { kind: 'agent-tree', id: params.get('agent-tree')! };
  if (params.has('agent')) target.agent = params.get('agent')!;
  if (params.has('node')) target.node = params.get('node')!;
  return target;
}
function fragment({ id, agent, node }: Address): string {
  const params = new URLSearchParams({ 'agent-tree': id });
  if (agent) params.set('agent', agent);
  if (node) params.set('node', node);
  return '#' + params;
}

class Visit extends TreeWindow {
  address: Address;
  anchor?: Anchor;
  constructor(address: Address) { super(); this.address = address; }
  get key() { return this.nodes.get(this.point)?.key ?? this.address.node; }
  link() { return fragment({ ...this.address, node: this.key }); }

  async read<T>(query: Query, signal: AbortSignal): Promise<T> {
    const { id, agent } = this.address, params = new URLSearchParams();
    if (agent) params.set('agent', agent);
    for (const [k, v] of Object.entries(query)) params.set(k, String(v));
    // Positions count in the index that this page came from.
    if (['around', 'children', 'body', 'from', 'context'].some(k => k in query)) params.set('revision', this.revision);
    const path = `/api/observed/${encodeURIComponent(id)}/tree` + (params.size ? '?' + params : '');
    const response = await fetch(appPath(path), { signal, cache: 'no-store', redirect: 'error' });
    if (!response.ok) throw new Error(response.status === 404 ? 'Agent or entry not available.'
      : response.status === 409 ? 'The transcript changed. Refresh to read this entry.' : `Cannot read transcript (HTTP ${response.status}).`);
    const result = await response.json();
    signal.throwIfAborted();
    return result;
  }
}

function button(label: string, command: string, id?: number, tip?: string) {
  const b = el('button', 'tb', label), name = 'wb-agent-tree-' + command;
  b.dataset.command = name;
  if (id !== undefined) { b.dataset.commandArg = String(id); b.tabIndex = -1; }
  if (tip) {
    b.title = tip; b.setAttribute('aria-label', tip);
    if (id === undefined) { b.dataset.keyTip = name; b.dataset.tip = tip; }
  }
  b.onclick = e => { e.stopPropagation(); runCommand(name, id); };
  return b;
}

function makeRow(s: Visit, { node: n, depth, expanded, missing }: TreeRow) {
  const row = el('div', 'at-row'), line = el('div', 'at-line');
  const body = s.bodies.get(n.id), worker = n.kind === 'agent' && (n.observed || n.agent);
  row.id = 'at-' + n.id; row.dataset.id = String(n.id); row.dataset.kind = n.kind;
  if (n.parent) row.dataset.parent = String(n.parent);
  row.setAttribute('role', 'treeitem'); row.setAttribute('aria-level', String(depth + 1));
  row.style.setProperty('--at-level', String(depth));
  row.classList.toggle('at-failure', n.error); row.classList.toggle('at-question', n.question);
  if (n.children || n.body) {
    const open = n.children ? expanded : !!body;
    row.setAttribute('aria-expanded', String(open));
    line.append(button(open ? '▾' : '▸', 'fold', n.id, open ? 'Fold' : 'Expand'));
  } else line.append(el('span', 'at-leaf', worker ? '↗' : '·'));
  const text = el('div', 'at-text'), badges = el('div', 'at-badges');
  if (n.branch) text.append(button('Fork #' + n.branch, 'seek', n.id, 'Go to fork point'));
  text.append(el('bdi', 'at-label', n.label), ' ', el('bdi', 'at-summary', n.summary));
  if (n.errors) badges.append(el('span', 'at-errors', `${n.errors} error${n.errors === 1 ? '' : 's'}`));
  if (n.open) badges.append(el('span', 'at-open', `${n.open} open question${n.open === 1 ? '' : 's'}`));
  if (n.edit) badges.append(el('span', 'at-edit', 'edit'));
  if (n.children && !expanded) badges.append(el('span', '', '+' + n.children));
  if (worker) badges.append(button('Open →', 'enter', n.id, 'Enter child agent'));
  if (n.body && n.children) badges.append(button(body ? 'Hide text' : 'Text', 'body', n.id));
  if (expanded && missing && s.scope?.parent !== n.id) badges.append(button('All ' + n.children, 'children', n.id, 'Browse all children'));
  line.append(text, badges); row.append(line);
  line.onclick = () => {
    if (!getSelection()?.isCollapsed) return;
    runCommand(worker ? 'wb-agent-tree-enter' : 'wb-agent-tree-select', n.id);
  };
  if (body) {
    const box = el('div', 'at-body'); box.append(el('pre', '', body.text));
    if (body.offsets.length > 1) box.append(button('← Previous text', 'prev-body', n.id));
    if (body.next !== null) box.append(button('More text →', 'next-body', n.id));
    row.append(box);
  }
  return row;
}

export interface AgentTree { active(): boolean; open(target: JsonObject): void; close(): void }

export function mountAgentTree(ctx: ViewContext, returnToList: (id: string) => void): AgentTree {
  const layout = $('.mesh-layout')!, panel = el('section'), list = el('div');
  const header = el('div', 'at-header'), title = el('strong'), trail = el('div', 'at-trail');
  const position = el('span', 'at-position'), path = el('div', 'at-path');
  const follow = button('Follow', 'follow', undefined, 'Follow new activity');
  const unread = button('', 'last'), notice = el('div', 'at-notice');
  const controls = el('div', 'at-controls');
  panel.id = 'agent-tree'; panel.hidden = true; panel.setAttribute('aria-label', 'Agent tree');
  list.id = 'agent-tree-list'; list.tabIndex = 0; list.setAttribute('role', 'tree'); list.setAttribute('aria-label', 'Transcript');
  unread.id = 'agent-tree-new'; unread.setAttribute('aria-live', 'polite');
  notice.setAttribute('role', 'status');
  header.append(button('← Back', 'back', undefined, 'Back to parent or sessions'), title,
    button('Fork', 'fork', undefined, 'Fork a new session from here'), button('Copy link', 'copy-link', undefined, 'Copy link to this entry'), follow);
  trail.append(position, path, unread);
  const jumps = [['question', 'Prompt', 'q'], ['error', 'Error', 'e'], ['edit', 'Edit', 'd']] as const;
  for (const [kind, label] of jumps) {
    const pair = el('div', 'at-pair');
    pair.append(button('‹', 'prev-' + kind, undefined, 'Previous ' + label.toLowerCase()),
      button(label + ' ›', 'next-' + kind, undefined, 'Next ' + label.toLowerCase()));
    controls.append(pair);
  }
  controls.append(button('First', 'first', undefined, 'First entry'), button('Message', 'message', undefined, 'Last message'),
    button('End', 'last', undefined, 'Last entry'));
  panel.append(header, trail, notice, list, controls); $('#v-agents')!.append(panel);

  let box: HTMLElement | undefined;
  let current: Visit | undefined, request: AbortController | undefined, timer = 0, expectedTop = 0;
  const parents: Visit[] = [];
  let rows: TreeRow[] = [];
  const painted = new Map<number, { row: TreeRow; body?: BodyChunk; element: HTMLElement }>();

  function remember(): Anchor {
    const top = list.scrollTop;
    for (const { node } of rows) {
      const e = painted.get(node.id)!.element;
      if (e.offsetTop + e.offsetHeight > top) return { key: node.key, offset: top - e.offsetTop, top };
    }
    return { top, offset: 0 };
  }
  function status(s: Visit) {
    if (notice.textContent !== s.notice) notice.textContent = s.notice;
    const n = Math.max(0, s.total - s.seen);
    position.textContent = s.revision ? `${s.point} / ${s.total}` : '';
    unread.hidden = !n; unread.textContent = n ? `${n} new` : '';
    follow.setAttribute('aria-pressed', String(s.follow)); follow.classList.toggle('on', s.follow);
  }
  function showPoint(s: Visit, anchor?: Anchor) {
    const chain = s.ancestors(), ids = new Set(chain.map(n => n.id));
    path.replaceChildren();
    for (const n of chain) {
      const e = painted.get(n.id)?.element;
      if (n.id === s.point) continue;
      const item = button('#' + n.id + ' ' + n.label, 'select', n.id, n.label + ' ' + n.summary);
      path.append(item, ' › ');
      e?.classList.add('at-path-row');
    }
    for (const [id, { element }] of painted) {
      if (!ids.has(id) || id === s.point) element.classList.remove('at-path-row');
      const selected = String(id === s.point);
      if (element.getAttribute('aria-selected') !== selected) element.setAttribute('aria-selected', selected);
    }
    const selected = painted.get(s.point)?.element;
    if (selected) list.setAttribute('aria-activedescendant', selected.id); else list.removeAttribute('aria-activedescendant');
    status(s);
    if (anchor) {
      const row = rows.find(r => r.node.key === anchor.key), e = row && painted.get(row.node.id)!.element;
      list.scrollTop = e ? e.offsetTop + anchor.offset : anchor.top;
    } else if (selected) {
      const bottom = selected.offsetTop + Math.min(selected.offsetHeight, list.clientHeight);
      if (selected.offsetTop < list.scrollTop) list.scrollTop = selected.offsetTop;
      else if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = bottom - list.clientHeight;
    }
    expectedTop = list.scrollTop;
  }
  function paint(s: Visit, anchor?: Anchor) {
    rows = s.rows();
    const content: HTMLElement[] = [];
    if (s.scope) content.push(button('Show in transcript', 'refresh'));
    if (canPage(s, -1)) content.push(button('↑ Earlier', 'earlier'));
    const retained = new Set<number>();
    for (const row of rows) {
      const { node, expanded, depth, missing } = row, old = painted.get(node.id), body = s.bodies.get(node.id);
      const e = old && old.row.node === node && old.row.expanded === expanded && old.row.depth === depth &&
        old.row.missing === missing && old.body === body ? old.element : makeRow(s, row);
      painted.set(node.id, { row, body, element: e }); retained.add(node.id); content.push(e);
    }
    for (const id of painted.keys()) if (!retained.has(id)) painted.delete(id);
    if (canPage(s, 1)) content.push(button('↓ Later', 'later'));
    if (!rows.length) content.push(el('p', 'muted', s.revision ? 'No entries yet.' : 'Reading transcript…'));
    // Keep an unchanged row (and a text selection in it) mounted during polls.
    const keep = new Set(content);
    for (const e of Array.from(list.children)) if (!keep.has(e as HTMLElement)) e.remove();
    content.forEach((e, i) => { if (list.children[i] !== e) list.insertBefore(e, list.children[i] || null); });
    showPoint(s, anchor);
  }

  function cancel() { request?.abort(); request = undefined; list.removeAttribute('aria-busy'); }
  async function load(s: Visit, work: (signal: AbortSignal) => Promise<void>, quiet = false) {
    cancel();
    const job = request = new AbortController();
    if (!quiet) list.setAttribute('aria-busy', 'true');
    try { await work(job.signal); }
    catch (e) {
      if (job.signal.aborted) return;
      if (!s.revision) list.replaceChildren();
      notice.replaceChildren(el('span', '', e.message), button('Retry', 'refresh'));
    } finally { if (request === job) cancel(); }
  }
  function visit(s: Visit, query: Query, follow = false) {
    return load(s, async signal => {
      const page = await s.read<TreePage>(query, signal);
      if (query.jump && !page.target && page.total) { toast('No matching entry.'); return; }
      s.replace(page, page.target ?? page.nodes.at(-1)?.id ?? 0); s.follow = follow;
      if (query.node && !page.target) s.notice = 'The linked entry is not in this transcript. This is its end. ' + s.notice;
      paint(s);
    });
  }
  function jump(s: Visit, kind: Jump, direction?: 'prev' | 'next') {
    return visit(s, direction ? { jump: kind, direction, from: s.point } : { jump: kind });
  }
  function children(s: Visit, parent: number, after: number[] = []) {
    return load(s, async signal => {
      const query: Query = { children: parent };
      if (after.length) query.after = after.at(-1)!;
      const page = await s.read<TreePage>(query, signal);
      if (!page.nodes.length) { toast('No more children.'); return; }
      s.replace(page, page.nodes[0].id, { parent, after }); paint(s);
    });
  }
  function canPage(s: Visit, step: number): boolean {
    const scope = s.scope;
    if (!scope) return step < 0 ? s.first > 1 : s.last < s.total;
    if (step < 0) return !!scope.after.length;
    return (scope.after.length + 1) * 64 < (s.nodes.get(scope.parent)?.children ?? 0);
  }
  function page(s: Visit, step: number) {
    if (!canPage(s, step)) return;
    if (!s.scope) return visit(s, { around: step < 0 ? s.first - 1 : s.last + 1 });
    const { parent, after } = s.scope;
    return children(s, parent, step < 0 ? after.slice(0, -1) : [...after, s.last]);
  }
  function body(s: Visit, n: TreeNode, step = 0) {
    if (!n.body) return;
    const old = s.bodies.get(n.id);
    if (old && !step) { s.bodies.delete(n.id); paint(s); return; }
    if (step < 0 && (!old || old.offsets.length < 2) || step > 0 && old?.next == null) return;
    const offsets = !old ? [0] : step < 0 ? old.offsets.slice(0, -1) : [...old.offsets, old.next!];
    return load(s, async signal => {
      const chunk = await s.read<BodyChunk>({ body: n.id, offset: offsets.at(-1)! }, signal);
      s.bodies.set(n.id, { ...chunk, offsets }); paint(s);
    });
  }
  function fold(s: Visit, row: TreeRow) {
    const { node: n, expanded, missing } = row;
    if (!n.children) return body(s, n);
    if (!expanded && missing === n.children) return children(s, n.id);
    if (expanded) s.bodies.delete(n.id);
    s.folds.set(n.key, !expanded); paint(s);
  }
  function select(s: Visit, id: number) {
    s.point = id;
    if (id === s.total) s.seen = id;
    showPoint(s);
  }
  function move(s: Visit, step: number) {
    const row = rows[rows.findIndex(r => r.node.id === s.point) + step];
    if (row) select(s, row.node.id); else return page(s, step);
  }
  function left(s: Visit, row: TreeRow) {
    const n = row.node;
    if (s.bodies.has(n.id)) return body(s, n);
    if (row.expanded) return fold(s, row);
    if (n.parent && painted.has(n.parent)) select(s, n.parent);
  }
  function right(s: Visit, row: TreeRow) {
    const n = row.node;
    if (n.kind === 'agent') return enter(s, row);
    if (!row.expanded) return fold(s, row);
    const child = rows.find(r => r.node.parent === n.id);
    if (child) select(s, child.node.id); else return children(s, n.id);
  }

  function unfork() { box?.remove(); box = undefined; }
  function fork(s: Visit, { node: n }: TreeRow) {
    return load(s, async signal => {
      const read: ReadContext = query => s.read({ ...query }, new AbortController().signal);
      const made = await forkBox(s.address.id, n, read, sid => { void ctx.open('agents', { kind: 'agent-row', id: sid }); },
        () => { unfork(); list.focus({ preventScroll: true }); });
      signal.throwIfAborted();
      unfork(); box = made; controls.before(made);
      showPoint(s); (made.querySelector('textarea') || made.querySelector('button'))!.focus();
    });
  }

  function refresh(s: Visit) {
    return visit(s, s.key ? { node: s.key } : {});
  }
  function poll() {
    const s = current;
    if (!s?.revision || request || document.hidden) return;
    void load(s, async signal => {
      const delta = await s.read<TreePage>({ since: s.revision }, signal);
      if (!delta.reset) {
        const changed = delta.revision !== s.revision && s.update(delta);
        if (changed) paint(s, s.follow ? undefined : remember()); else status(s);
        return;
      }
      // A missed window need not mean a lost place. Resolve the old point,
      // then the nearest remaining owner, before accepting a new tail.
      const lost = s.follow ? [] : s.ancestors().reverse();
      let page = delta, found: TreeNode | undefined;
      for (const { key } of lost) {
        const around = await s.read<TreePage>({ node: key }, signal);
        found = around.nodes.find(n => n.key === key);
        if (found) { page = around; break; }
      }
      const point = found?.id ?? page.target ?? page.nodes.at(-1)?.id ?? 0;
      const anchor = s.follow ? undefined : remember(), moved = !!lost.length && found?.key !== lost[0].key;
      s.bodies.clear(); s.seen = Math.min(s.seen, page.total);
      s.replace(page, point);
      s.notice = (moved ? 'The original entry is gone. ' : '') + (delta.notice || page.notice || 'Transcript refreshed.');
      paint(s, moved ? undefined : anchor);
    }, true);
  }

  function activate(s: Visit) {
    // A dock restored from a wider display covers the whole phone.
    if (document.body.classList.contains('side-open') && (innerWidth <= 760 || document.body.dataset.mode === 'phone')) {
      runCommand('wb-side-close');
    }
    cancel(); unfork(); current = s; layout.hidden = true; panel.hidden = false;
    const { id, agent } = s.address;
    const name = ctx.sessions.list().observed[id]?.title;
    const labels = [...parents, s].map(v => v.address.agent || ctx.sessions.list().observed[v.address.id]?.title || v.address.id);
    title.textContent = labels.join(' › '); title.title = [name, id, agent].filter(Boolean).join(' · ');
    panel.dataset.observed = id; panel.dataset.agent = agent || '';
    painted.clear(); paint(s, s.anchor); list.focus({ preventScroll: true });
    if (!timer) timer = setInterval(poll, 2500);
    if (s.revision) poll(); else void refresh(s);
  }
  function enter(s: Visit, row: TreeRow) {
    const n = row.node;
    if (n.kind !== 'agent' || !(n.observed || n.agent)) return n.body ? body(s, n) : fold(s, row);
    const address = n.observed ? { id: n.observed } : { id: s.address.id, agent: n.agent };
    // One browser entry per visit, not per keystroke. Back and b both restore
    // the precise parent window, including folded rows and a partial body.
    history.replaceState(null, '', s.link());
    history.pushState(null, '', fragment(address));
    s.anchor = remember(); parents.push(s); activate(new Visit(address));
  }
  function close() {
    if (!current) return;
    cancel(); unfork(); clearInterval(timer); timer = 0; current = undefined; parents.length = 0;
    rows = []; painted.clear(); list.replaceChildren(); path.replaceChildren();
    panel.hidden = true; layout.hidden = false;
    if (location.hash.startsWith('#agent-tree=')) hashLeaveAddress();
  }
  function back(s: Visit) {
    if (parents.length) { history.back(); return; }
    close(); returnToList(s.address.id);
  }
  function open(t: JsonObject) {
    const address: Address = { id: t.id as string, agent: t.agent as string | undefined, node: t.node as string | undefined };
    const hash = fragment(address);
    if (location.hash !== hash) history.replaceState(null, '', hash);
    if (parents.at(-1)?.link() === hash) { activate(parents.pop()!); return; }
    parents.length = 0; activate(new Visit(address));
  }

  function pause() { if (current?.follow) { current.follow = false; status(current); } }
  list.onwheel = list.ontouchmove = pause;
  list.onscroll = () => { if (Math.abs(list.scrollTop - expectedTop) > 1) pause(); };
  document.addEventListener('visibilitychange', poll, { signal: ctx.signal });
  ctx.onDispose(() => { close(); panel.remove(); });
  const active = () => !!current;
  const bind = (id: string, doc: string, action: (s: Visit) => unknown, ...keys: string[]) => {
    const name = `wb-agent-tree-${id}` as const;
    ctx.commands.register(name, 'Agent tree: ' + doc, () => {
      if (!current) return;
      list.focus({ preventScroll: true });
      if (id !== 'copy-link') {
        if (id !== 'follow') pause();
        if (current.revision) cancel();
      }
      return action(current);
    }, undefined, active, 'agents');
    for (const key of keys) ctx.commands.bind('agent-tree', key, name);
  };
  const at = (id: string, doc: string, action: (s: Visit, row: TreeRow) => unknown, ...keys: string[]) => {
    const name = `wb-agent-tree-${id}` as const;
    ctx.commands.register(name, 'Agent tree: ' + doc, (point?: number) => {
      const s = current; if (!s) return;
      const row = rows.find(r => r.node.id === (point ?? s.point));
      if (!row) return;
      list.focus({ preventScroll: true }); pause(); cancel();
      if (id !== 'select' && row.node.id !== s.point) select(s, row.node.id);
      return action(s, row);
    }, { optional: 'number' }, active, 'agents');
    for (const key of keys) ctx.commands.bind('agent-tree', key, name);
  };
  bind('next', 'Next visible entry', s => move(s, 1), 'j', '<down>');
  bind('prev', 'Previous visible entry', s => move(s, -1), 'k', '<up>');
  at('left', 'Fold or go to parent', left, 'h', '<left>');
  at('right', 'Expand or enter first child', right, 'l', '<right>');
  at('enter', 'Open child agent or read entry', enter, 'RET');
  at('fold', 'Toggle fold', fold, 'TAB');
  at('select', 'Select entry', (s, row) => select(s, row.node.id));
  at('seek', 'Go to fork point', (s, row) => row.node.branch && visit(s, { around: row.node.branch }));
  at('children', 'Browse all children', (s, row) => children(s, row.node.id));
  at('body', 'Show or hide full text', (s, row) => body(s, row.node));
  at('prev-body', 'Previous text', (s, row) => body(s, row.node, -1));
  at('next-body', 'More text', (s, row) => body(s, row.node, 1));
  at('fork', 'Fork a new session from here', fork, 'F');
  bind('earlier', 'Earlier entries', s => page(s, -1), '<prior>');
  bind('later', 'Later entries', s => page(s, 1), '<next>');
  bind('first', 'First entry', s => jump(s, 'first'), 'g g', '<home>');
  bind('last', 'Last entry', s => jump(s, 'last'), 'G', '<end>');
  for (const [kind, label, key] of jumps) {
    bind('prev-' + kind, 'Previous ' + label.toLowerCase(), s => jump(s, kind, 'prev'), '[ ' + key);
    bind('next-' + kind, 'Next ' + label.toLowerCase(), s => jump(s, kind, 'next'), '] ' + key);
  }
  bind('message', 'Last message', s => jump(s, 'message'), '] m', '[ m');
  bind('follow', 'Toggle Follow', s => s.follow ? pause() : visit(s, {}, true), 'f');
  bind('back', 'Back to parent or sessions', back, 'b', 'ESC');
  bind('copy-link', 'Copy link to entry', s => copyText(location.origin + location.pathname + s.link()), 'y');
  bind('refresh', 'Refresh around entry', refresh, 'r');
  return { active, open, close };
}
