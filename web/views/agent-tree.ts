import { copyText } from '../core/clipboard';
import { $, el } from '../core/dom';
import { readNumber } from '../core/number';
import { toast } from '../core/toast';
import { appPath } from '../core/urls';
import { hl } from '../shell/palette';
import { runCommand } from '../shell/view-commands';
import { TreeWindow, type Chunk, type Detail, type Hit, type Line, type Part, type TreeNode, type TreePage } from './agent-tree-page';
import { ago, doing, icon, makeRow, shows, stateMark, treeButton as button } from './agent-tree-rows';
import { contextBox, type ReadContext } from './agent-tree-context';
import { forkBox } from './fork';
import { hashLeaveAddress } from './navigator';
import type { ViewContext } from './registry';

interface Address { id: string; agent?: string; node?: string }
interface Anchor { key?: string; offset: number; top: number }
type Query = Record<string, string | number>;
type Jump = 'first' | 'last' | 'message' | 'question' | 'error' | 'edit';
const PAGE = 128;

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
  // A number led here: from now on this is the session's own id.
  replace(page: TreePage, point: number) { super.replace(page, point); this.address = { ...this.address, id: page.agent.observed }; }
  get key() { return this.nodes.get(Math.abs(this.point))?.key ?? this.address.node; }
  link() { return fragment({ ...this.address, node: this.key }); }
  is(a: Address) { return this.address.id === a.id && (this.address.agent ?? '') === (a.agent ?? ''); }

  async read<T>(query: Query, signal: AbortSignal): Promise<T> {
    const { id, agent } = this.address, params = new URLSearchParams();
    if (agent) params.set('agent', agent);
    for (const [k, v] of Object.entries(query)) params.set(k, String(v));
    // Positions count in the index that this page came from.
    if (['around', 'children', 'body', 'raw', 'from', 'context'].some(k => k in query) && !params.has('revision') && this.revision) params.set('revision', this.revision);
    const path = `/api/observed/${encodeURIComponent(id)}/tree` + (params.size ? '?' + params : '');
    const response = await fetch(appPath(path), { signal, cache: 'no-store', redirect: 'error' });
    const number = this.revision ? null : readNumber(id);
    if (!response.ok) throw new Error(response.status === 404 ? number ? `No such session: ${number}.` : 'Agent or entry not available.'
      : response.status === 409 ? 'The transcript changed. Refresh to read this entry.' : `Cannot read transcript (HTTP ${response.status}).`);
    const result = await response.json();
    signal.throwIfAborted();
    return result;
  }
}

/* A search shows its hits in a visit of its own, so that the reader's place stays as it was. */
interface Search { origin: Visit; follow: boolean; view: Visit; hits: Hit[]; more: boolean; at: number; kind: string; timer: number; request?: AbortController }

export interface AgentTree { active(): boolean; open(target: JsonObject): void; close(): void }

export function mountAgentTree(ctx: ViewContext, returnToList: (id: string) => void): AgentTree {
  const layout = $('.mesh-layout')!, panel = el('section'), list = el('div');
  const header = el('div', 'at-header'), trail = el('nav', 'at-trail'), number = el('span', 'num'), title = el('strong'), state = el('span', 'at-status');
  const now = el('div', 'at-now'), notice = el('div', 'at-notice'), controls = el('div', 'at-controls');
  const input = el('input'), field = el('label', 'at-field'), found = el('div'), kinds = el('div', 'at-kinds'), hits = el('div', 'at-hits');
  const follow = button('Follow', 'follow', undefined, 'Follow new activity'), unread = button('', 'last');
  panel.id = 'agent-tree'; panel.hidden = true; panel.setAttribute('aria-label', 'Agent tree');
  list.id = 'agent-tree-list'; list.tabIndex = 0; list.setAttribute('role', 'tree'); list.setAttribute('aria-label', 'Transcript');
  trail.setAttribute('aria-label', 'Started by');
  unread.id = 'agent-tree-new'; unread.setAttribute('aria-live', 'polite');
  notice.setAttribute('role', 'status');
  input.id = 'at-find'; input.type = 'search'; input.placeholder = 'Find in this session'; input.maxLength = 60; input.autocomplete = 'off';
  input.setAttribute('aria-label', 'Find in this session'); input.setAttribute('aria-controls', 'at-hits');
  field.append(icon('search'), input, el('kbd', null, '/'));
  found.id = 'at-found'; found.hidden = true; hits.id = 'at-hits'; hits.setAttribute('role', 'listbox'); hits.setAttribute('aria-label', 'Found');
  found.append(kinds, hits);
  header.append(button('‹', 'back', undefined, 'Back to parent or sessions'), trail, number, title, state, field, follow,
    button('Context', 'context', undefined, 'What the model had in front of it here'), button('Fork', 'fork', undefined, 'Fork a new session from here'), button('Link', 'copy-link', undefined, 'Copy link to this entry'));
  const jumps = [['question', 'You', 'q'], ['error', 'Errors', 'e'], ['edit', 'Edits', 'd']] as const;
  const names = { question: 'prompt', error: 'error', edit: 'edit' };
  for (const [kind, label, key] of jumps) {
    const pair = el('div', 'at-pair');
    pair.append(button('‹', 'prev-' + kind, undefined, 'Previous ' + names[kind]), el('kbd', null, '[' + key), el('span', null, label), el('kbd', null, ']' + key),
      button('›', 'next-' + kind, undefined, 'Next ' + names[kind]));
    controls.append(pair);
  }
  controls.append(button('First', 'first', undefined, 'First entry'), button('Newest', 'last', undefined, 'Newest entry, and follow'));
  panel.append(header, now, notice, found, list, unread, controls); $('#v-agents')!.append(panel);

  let box: HTMLElement | undefined;
  let current: Visit | undefined, search: Search | undefined, request: AbortController | undefined, timer = 0, expectedTop = 0;
  const parents: Visit[] = [];
  let lines: Line[] = [];
  const painted = new Map<number, { deps: unknown[]; element: HTMLElement }>();
  const lineOf = (s: Visit, id = s.point) => lines.find(l => l.id === (s.place.get(id) ?? id));
  const elementOf = (line?: Line) => line && painted.get(line.id)?.element;
  const showing = () => !!search && !found.hidden;

  // A run is remembered by its last call: earlier ones can still join it from above.
  function remember(): Anchor {
    const top = list.scrollTop;
    for (const line of lines) {
      const e = elementOf(line)!;
      if (e.offsetTop + e.offsetHeight > top) return { key: (line.run?.parts.at(-1) ?? line.node).key, offset: top - e.offsetTop, top };
    }
    return { top, offset: 0 };
  }
  function status(s: Visit) {
    const { head } = s, n = Math.max(0, s.total - s.seen);
    if (notice.textContent !== s.notice) notice.textContent = s.notice;
    panel.dataset.observed = s.address.id;
    number.textContent = head?.number ?? ''; number.title = head?.spoken ?? '';
    title.textContent = title.title = head?.name ?? '';
    const crumbs = (head?.trail ?? []).flatMap(step => {
      const b = el('button', 'tb', step.name); b.title = step.name;
      b.onclick = () => climb({ id: step.observed, agent: step.agent });
      return [b, el('span', null, '›')];
    });
    if (trail.textContent !== crumbs.map(c => c.textContent).join('')) trail.replaceChildren(...crumbs);
    state.replaceChildren(...(head ? [stateMark(head.state)] : []));
    now.replaceChildren(...(head?.type ? [el('span', 'at-type', head.type)] : []), ...doing(head?.doing, head?.state === 'running'),
      ...(head?.doing?.at ? [el('span', 'at-time', ago(head.doing.at).replace(/^\d.*/, head.state === 'running' && !head.doing.done ? 'for $&' : '$& ago'))] : []));
    unread.hidden = !n || s.follow; unread.textContent = n ? `${n} new ↓` : '';
    follow.setAttribute('aria-pressed', String(s.follow)); follow.classList.toggle('on', s.follow);
  }
  type Place = Anchor | 'middle' | undefined;
  function showPoint(s: Visit, place?: Place) {
    const line = lineOf(s), chosen = elementOf(line);
    for (const { element } of painted.values()) {
      const selected = String(element === chosen);
      if (element.getAttribute('aria-selected') !== selected) element.setAttribute('aria-selected', selected);
    }
    if (chosen) list.setAttribute('aria-activedescendant', chosen.id); else list.removeAttribute('aria-activedescendant');
    status(s);
    if (place && place !== 'middle') {
      const node = place.key && [...s.nodes.values()].find(n => n.key === place.key), e = node && elementOf(lineOf(s, node.id));
      list.scrollTop = e ? e.offsetTop + place.offset : place.top;
    } else if (s.follow) list.scrollTop = list.scrollHeight;
    else if (chosen && place) list.scrollTop = chosen.offsetTop - list.clientHeight / 3;
    else if (chosen) {
      const bottom = chosen.offsetTop + Math.min(chosen.offsetHeight, list.clientHeight);
      if (chosen.offsetTop < list.scrollTop) list.scrollTop = chosen.offsetTop;
      else if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = bottom - list.clientHeight;
    }
    expectedTop = list.scrollTop;
  }
  function paint(s: Visit, place?: Place) {
    lines = s.lines();
    const content: HTMLElement[] = [], kept = new Set<number>();
    for (const line of lines) {
      const d = line.run ? undefined : s.details.get(line.node.key), deps = shows(line, d), old = painted.get(line.id);
      const same = old && old.deps.length === deps.length && old.deps.every((x, i) => x === deps[i]);
      const element = same ? old.element : makeRow(line, d);
      painted.set(line.id, { deps, element }); kept.add(line.id); content.push(element);
    }
    for (const id of painted.keys()) if (!kept.has(id)) painted.delete(id);
    if (s.last < s.total) content.push(button('↓ Later', 'later'));
    if (!lines.length) content.push(el('p', 'muted', s.revision ? 'No entries yet.' : 'Reading transcript…'));
    // Keep an unchanged row (and a text selection in it) mounted during polls.
    const keep = new Set(content);
    for (const e of Array.from(list.children)) if (!keep.has(e as HTMLElement)) e.remove();
    content.forEach((e, i) => { if (list.children[i] !== e) list.insertBefore(e, list.children[i] || null); });
    showPoint(s, place);
  }

  function cancel() { request?.abort(); request = undefined; list.removeAttribute('aria-busy'); }
  async function load(s: Visit, work: (signal: AbortSignal) => Promise<void>, quiet = false) {
    cancel();
    const job = request = new AbortController();
    if (!quiet) list.setAttribute('aria-busy', 'true');
    try {
      await work(job.signal);
      if (request === job) { cancel(); fill(); }
    } catch (e) {
      if (job.signal.aborted) return;
      cancel();
      if (!s.revision) list.replaceChildren();
      notice.replaceChildren(el('span', '', e.message), button('Retry', 'refresh'));
    }
  }
  function visit(s: Visit, query: Query, follow = false) {
    return load(s, async signal => {
      const page = await s.read<TreePage>({ limit: PAGE, ...query }, signal);
      if (query.jump && !page.target && page.total) { toast('No matching entry.'); return; }
      s.replace(page, page.target ?? page.nodes.at(-1)?.id ?? 0); s.follow = follow;
      if (!follow) s.reveal(s.point);
      if (query.node && !page.target) s.notice = 'The linked entry is not in this transcript. This is its end. ' + s.notice;
      current = s;
      paint(s, 'middle');
    });
  }
  function jump(s: Visit, kind: Jump, direction?: 'prev' | 'next') {
    // From a call the next error can be its own result, which it already shows.
    const at = Math.max(Math.abs(s.point), direction === 'next' ? lineOf(s)?.results?.at(-1)?.id ?? 0 : 0);
    return visit(s, direction ? { jump: kind, direction, from: direction === 'next' ? at : lineOf(s)?.node.id ?? at } : { jump: kind });
  }
  // Load before the reader reaches the edge of what is there.
  function fill(force = 0) {
    const s = current;
    if (!s?.revision || request) return;
    const below = list.scrollHeight - list.scrollTop - list.clientHeight, near = list.clientHeight;
    const step = force || (s.last < s.total && below < near ? 1 : s.first > 1 && list.scrollTop < near ? -1 : 0);
    if (!step || (step < 0 ? s.first <= 1 : s.last >= s.total)) return;
    void load(s, async signal => {
      const around = step < 0 ? Math.max(1, s.first - PAGE / 2) : Math.min(s.total, s.last + PAGE / 2 + 1);
      const page = await s.read<TreePage>({ around, limit: PAGE }, signal);
      if (!s.extend(page)) throw new Error('The transcript changed.');
      if (current === s) paint(s, s.follow ? undefined : remember());
    }, true);
  }

  async function detail(s: Visit, n: TreeNode, raw: boolean, signal: AbortSignal): Promise<Detail> {
    const part = async (of: TreeNode, name: string): Promise<Part> => {
      const chunk: Chunk = raw || of.body ? await s.read({ [raw ? 'raw' : 'body']: of.id }, signal) : { text: of.summary, next: null };
      return { ...chunk, id: of.id, title: name };
    };
    if (raw || n.kind !== 'tool') return { raw, parts: [await part(n, '')], children: n.children };
    const [own, kids] = await Promise.all([part(n, n.label), n.children ? s.read<TreePage>({ children: n.id }, signal) : undefined]);
    const results = (kids?.nodes ?? []).filter(k => k.kind === 'result');
    return { raw, parts: [own, ...await Promise.all(results.map(k => part(k, k.error ? 'Failed' : 'Output')))], children: n.children };
  }
  function read(s: Visit, n: TreeNode, raw = false) {
    if (s.details.get(n.key)?.raw === raw) { s.details.delete(n.key); paint(s); return; }
    if (!raw && !n.body && n.kind !== 'tool') return;
    return load(s, async signal => { s.details.set(n.key, await detail(s, n, raw, signal)); paint(s); });
  }
  function more(s: Visit, n: TreeNode) {
    const d = s.details.get(n.key), part = d?.parts.find(p => p.next !== null);
    if (!d || !part) return;
    return load(s, async signal => {
      const chunk = await s.read<Chunk>({ [d.raw ? 'raw' : 'body']: part.id, offset: part.next! }, signal);
      s.details.set(n.key, { ...d, parts: d.parts.map(p => p === part ? { ...p, text: p.text + chunk.text, next: chunk.next } : p) });
      paint(s, remember());
    });
  }
  function helpers(s: Visit, n: TreeNode) {
    return load(s, async signal => {
      const after = Math.max(n.id, ...[...s.nodes.values()].filter(k => k.parent === n.id && k.kind === 'agent').map(k => k.id));
      const page = await s.read<TreePage>({ children: n.id, after, limit: 256 }, signal);
      for (const k of page.nodes) s.nodes.set(k.id, k);
      paint(s, remember());
    });
  }
  function fold(s: Visit, line: Line) {
    const n = line.node;
    if (line.run) {
      for (const t of line.run.parts) if (line.run.open) s.opened.delete(t.key); else s.opened.add(t.key);
    } else if (line.folded !== undefined) {
      if (line.folded) s.folded.delete(n.key); else s.folded.add(n.key);
    } else return n.kind === 'agent' ? undefined : read(s, n);
    paint(s); fill();
  }
  function select(s: Visit, line?: Line) {
    if (!line) return;
    s.point = line.id;
    if (line === lines.at(-1) && s.last === s.total) s.seen = s.total;
    showPoint(s); fill();
  }
  // A row taller than the window is read before the point leaves it.
  function move(s: Visit, step: number) {
    const line = lineOf(s), e = elementOf(line), view = list.clientHeight;
    if (e && e.offsetHeight > view) {
      const rest = step > 0 ? e.offsetTop + e.offsetHeight - list.scrollTop - view : list.scrollTop - e.offsetTop;
      if (rest > 2 && rest < e.offsetHeight) { list.scrollTop += step * Math.min(rest, view * .7); return fill(); }
    }
    select(s, lines[lines.indexOf(line!) + step]);
  }
  function screen(s: Visit, step: number) {
    list.scrollTop += step * list.clientHeight * .85;
    const edge = list.scrollTop, line = lines.find(l => elementOf(l)!.offsetTop >= edge) ?? lines.at(-1);
    if (line) { s.point = line.id; const top = list.scrollTop; showPoint(s, { offset: 0, top }); }
    fill();
  }
  function left(s: Visit, line: Line) {
    const n = line.node, up = lines.slice(0, lines.indexOf(line)).reverse();
    if (s.details.has(n.key) && !line.run) { s.details.delete(n.key); paint(s); return; }
    if (line.run?.open || line.folded === false) return fold(s, line);
    select(s, up.find(l => l.level < line.level));
  }
  function right(s: Visit, line: Line) {
    const n = line.node;
    if (n.kind === 'agent' && !line.run) return enter(s, line);
    if (line.run ? !line.run.open : line.folded) return fold(s, line);
    if (!line.run && line.folded === undefined && !s.details.has(n.key)) return read(s, n);
    move(s, 1);
  }

  function shut() { box?.remove(); box = undefined; }
  function leaveBox() { shut(); list.focus({ preventScroll: true }); }
  function openBox(s: Visit, make: (read: ReadContext) => Promise<HTMLElement>) {
    return load(s, async signal => {
      const made = await make(query => s.read({ ...query }, new AbortController().signal));
      signal.throwIfAborted();
      shut(); box = made; controls.before(made);
      showPoint(s); (made.querySelector('textarea') || made.querySelector('button'))!.focus();
    });
  }
  function context(s: Visit, { node }: Line) { return openBox(s, read => contextBox(node, read, leaveBox)); }
  function fork(s: Visit, { node }: Line) {
    return openBox(s, read => forkBox(s.address.id, node, read, sid => { void ctx.open('agents', { kind: 'agent-row', id: sid }); }, leaveBox));
  }

  function refresh(s: Visit) {
    s.details.clear();
    return visit(s, s.key ? { node: s.key } : {}, !s.key);
  }
  function poll() {
    const s = current;
    if (!s?.revision || request || document.hidden) return;
    void load(s, async signal => {
      const delta = await s.read<TreePage>({ since: s.revision, limit: 256 }, signal);
      if (!delta.reset) {
        s.head = delta.agent;   // its state changes without a new record
        if (s.said !== (delta.notice ?? '')) s.notice = s.said = delta.notice ?? '';
        const place = s.follow ? undefined : remember(), changed = delta.revision !== s.revision && s.update(delta);
        // A call that was open while it ran has its output now.
        for (const n of delta.ancestors) {
          const d = s.details.get(n.key);
          if (d && !d.raw && n.kind === 'tool' && d.children !== n.children) s.details.set(n.key, await detail(s, n, false, signal));
        }
        if (changed) paint(s, place); else status(s);
        return;
      }
      // A missed window need not mean a lost place. Resolve the old point,
      // then the nearest remaining owner, before accepting a new end.
      const lost: string[] = [];
      for (let n = s.follow ? undefined : s.nodes.get(Math.abs(s.point)); n; n = n.parent ? s.nodes.get(n.parent) : undefined) lost.push(n.key);
      let page = delta, kept: string | undefined;
      for (const node of lost) {
        const around = await s.read<TreePage>({ node, limit: PAGE }, signal);
        if (around.target) { page = around; kept = node; break; }
      }
      const place = s.follow ? undefined : remember(), moved = !!lost.length && kept !== lost[0];
      s.details.clear(); s.seen = Math.min(s.seen, page.total);
      s.replace(page, page.target ?? page.nodes.at(-1)?.id ?? 0);
      if (!s.follow) s.reveal(s.point);
      s.notice = (moved ? 'The original entry is gone. ' : '') + (delta.notice || page.notice || 'Transcript refreshed.');
      paint(s, moved ? undefined : place);
    }, true);
  }

  // ---- search
  const KINDS = [['', 'All'], ['you', 'You'], ['agent', 'Helpers'], ['error', 'Errors'], ['edit', 'Edits']];
  for (const [kind, label] of KINDS) {
    const b = el('button', 'tb', label); b.dataset.kind = kind;
    b.onclick = () => { if (search) { search.kind = kind; input.focus(); seek(); } };
    kinds.append(b);
  }
  function find() {
    const s = current; if (!s) return;
    if (!search) {
      s.anchor = remember();
      search = { origin: s, follow: s.follow, view: new Visit(s.address), hits: [], more: false, at: 0, kind: '', timer: 0 };
      s.follow = false;
    }
    found.hidden = false; panel.classList.add('at-finding');
    input.focus(); input.select(); seek();
  }
  function seek() {
    const f = search; if (!f) return;
    for (const b of kinds.children as HTMLCollectionOf<HTMLElement>) b.setAttribute('aria-pressed', String(b.dataset.kind === f.kind));
    clearTimeout(f.timer); f.request?.abort();
    const job = f.request = new AbortController();
    f.timer = setTimeout(async () => {
      try {
        const answer = await f.origin.read<{ hits: Hit[]; more: boolean }>({ find: input.value, limit: 50, ...(f.kind ? { kind: f.kind } : {}) }, job.signal);
        f.hits = answer.hits; f.more = answer.more; f.at = 0; drawHits(f); preview(f);
      } catch (e) { if (!job.signal.aborted) hits.replaceChildren(el('p', 'muted', e.message)); }
    }, 80);
  }
  function drawHits(f: Search) {
    hits.replaceChildren(...f.hits.map(({ node: n, line, marks, turn }, i) => {
      // The sign already says which tool it is.
      const tool = n.kind === 'tool' && n.does !== 'other' && line.startsWith(n.label + ' ') ? n.label.length + 1 : 0;
      const row = el('div', 'at-hit'), text = el('span', 'at-hit-line'), said = n.kind !== 'tool' && n.kind !== 'agent';
      const sign = said ? el('span', 'at-hit-kind', n.kind === 'message' ? 'Agent' : n.kind === 'result' ? 'Output' : n.label) : icon(n.kind === 'agent' ? 'helper' : n.does);
      row.id = 'at-hit-' + i; row.dataset.kind = n.kind; row.setAttribute('role', 'option'); row.classList.toggle('at-failure', n.error);
      text.append(hl(line.slice(tool), marks.flatMap(m => m >= tool ? [m - tool] : [])));
      row.append(sign, text, el('span', 'at-hit-turn', turn ? turn.summary : ''), el('span', 'at-time', n.at ? ago(n.at) : ''));
      row.onclick = () => { f.at = i; accept(); };
      return row;
    }));
    if (!f.hits.length) hits.append(el('p', 'muted', input.value ? 'Nothing found.' : 'None here.'));
    else if (f.more) hits.append(el('p', 'muted', `The best ${f.hits.length} are shown. Type more to narrow them.`));
    mark(f);
  }
  function mark(f: Search) {
    f.hits.forEach((_, i) => hits.children[i].setAttribute('aria-selected', String(i === f.at)));
    if (f.hits.length) { input.setAttribute('aria-activedescendant', 'at-hit-' + f.at); hits.children[f.at].scrollIntoView({ block: 'nearest' }); }
    else input.removeAttribute('aria-activedescendant');
  }
  // Opens what hides the hit, down to the output of a call, and nothing else.
  async function show(s: Visit, { node }: Hit) {
    await visit(s, { around: node.id });
    const line = lineOf(s);
    if (current === s && node.kind === 'result' && line && !line.run && !s.details.has(line.node.key)) await read(s, line.node);
  }
  function preview(f: Search) {
    const hit = f.hits[f.at];
    if (hit) { f.view.revision = f.origin.revision; f.view.seen = f.origin.seen; return show(f.view, hit); }
    cancel(); current = f.origin; paint(f.origin, f.origin.anchor);
  }
  function choose(step: number) {
    const f = search; if (!f?.hits.length) return;
    f.at = Math.max(0, Math.min(f.hits.length - 1, f.at + step)); mark(f); void preview(f);
  }
  function endSearch() {
    if (!search) return;
    clearTimeout(search.timer); search.request?.abort(); search = undefined;
    found.hidden = true; panel.classList.remove('at-finding'); input.value = ''; hits.replaceChildren();
    input.blur();
  }
  async function accept() {
    const f = search, hit = f?.hits[f.at];
    if (!f || !hit) return leaveSearch();
    const { view } = f, there = current === view && Math.abs(view.point) === hit.node.id;
    endSearch(); list.focus({ preventScroll: true });
    if (!there) await show(view, hit);
    history.replaceState(null, '', view.link());
  }
  function leaveSearch() {
    if (!search) return;
    const { origin: s, follow } = search;
    s.follow = follow; endSearch(); cancel(); current = s; paint(s, s.anchor); list.focus({ preventScroll: true });
  }

  function activate(s: Visit) {
    // A dock restored from a wider display covers the whole phone.
    if (document.body.classList.contains('side-open') && (innerWidth <= 760 || document.body.dataset.mode === 'phone')) {
      runCommand('wb-side-close');
    }
    endSearch(); cancel(); shut(); current = s; layout.hidden = true; panel.hidden = false;
    panel.dataset.observed = s.address.id; panel.dataset.agent = s.address.agent || '';
    painted.clear(); list.replaceChildren(); paint(s, s.anchor); list.focus({ preventScroll: true });
    if (!timer) timer = setInterval(poll, 2500);
    if (s.revision) poll(); else void refresh(s);
  }
  function go(s: Visit, address: Address) {
    // One browser entry per visit, not per keystroke. Back and b both restore
    // the precise parent window, including folded rows and a partial body.
    history.replaceState(null, '', s.link());
    history.pushState(null, '', fragment(address));
    s.anchor = remember(); parents.push(s); activate(new Visit(address));
  }
  function enter(s: Visit, line: Line) {
    const n = line.node;
    if (line.run || n.kind !== 'agent' || !(n.observed || n.agent)) return line.run || line.folded ? fold(s, line) : read(s, n);
    go(s, n.observed ? { id: n.observed } : { id: s.address.id, agent: n.agent });
  }
  // To an agent above: back to the visit it was left from, if there was one.
  function climb(address: Address) {
    const s = current; if (!s) return;
    const at = parents.findLastIndex(p => p.is(address));
    if (at >= 0) history.go(at - parents.length); else go(s, address);
  }
  function close() {
    if (!current) return;
    endSearch(); cancel(); shut(); clearInterval(timer); timer = 0; current = undefined; parents.length = 0;
    lines = []; painted.clear(); list.replaceChildren(); trail.replaceChildren();
    panel.hidden = true; layout.hidden = false;
    if (location.hash.startsWith('#agent-tree=')) hashLeaveAddress();
  }
  function back(s: Visit) {
    if (parents.length) { history.back(); return; }
    close(); returnToList(s.address.id);
  }
  function open(t: JsonObject) {
    const address: Address = { id: readNumber(t.id as string) ?? t.id as string, agent: t.agent as string | undefined, node: t.node as string | undefined };
    const hash = fragment(address);
    if (location.hash !== hash) history.replaceState(null, '', hash);
    const at = parents.findLastIndex(p => p.link() === hash);
    if (at >= 0) { const s = parents[at]; parents.length = at; activate(s); return; }
    parents.length = 0; activate(new Visit(address));
  }

  function pause() { if (current?.follow) { current.follow = false; status(current); } }
  list.onwheel = list.ontouchmove = pause;
  list.onpointerdown = () => { if (showing()) void accept(); };
  list.onscroll = () => {
    if (Math.abs(list.scrollTop - expectedTop) <= 1) return;
    pause();
    const s = current;
    if (s && s.last === s.total && s.seen !== s.total && list.scrollHeight - list.scrollTop - list.clientHeight < 4) { s.seen = s.total; status(s); }
    fill();
  };
  input.oninput = seek;
  input.onfocus = () => { if (!showing()) find(); };
  document.addEventListener('visibilitychange', poll, { signal: ctx.signal });
  ctx.onDispose(() => { close(); panel.remove(); });
  const active = () => !!current;
  const name = (id: string) => `wb-agent-tree-${id}` as const;
  const bind = (id: string, doc: string, action: (s: Visit) => unknown, ...keys: string[]) => {
    ctx.commands.register(name(id), 'Agent tree: ' + doc, () => {
      if (!current) return;
      list.focus({ preventScroll: true });
      if (id !== 'copy-link') {
        if (id !== 'follow') pause();
        if (current.revision) cancel();
      }
      return action(current);
    }, undefined, active, 'agents');
    for (const key of keys) ctx.commands.bind('agent-tree', key, name(id));
  };
  const at = (id: string, doc: string, action: (s: Visit, line: Line) => unknown, ...keys: string[]) => {
    ctx.commands.register(name(id), 'Agent tree: ' + doc, (point?: number) => {
      const s = current; if (!s) return;
      const line = point === undefined ? lineOf(s) : lines.find(l => l.id === point);
      if (!line) return;
      list.focus({ preventScroll: true }); pause(); cancel();
      if (id !== 'select' && line.id !== s.point) { s.point = line.id; showPoint(s, { offset: 0, top: list.scrollTop }); }
      return action(s, line);
    }, { optional: 'number' }, active, 'agents');
    for (const key of keys) ctx.commands.bind('agent-tree', key, name(id));
  };
  bind('next', 'Next visible entry', s => move(s, 1), 'j', '<down>');
  bind('prev', 'Previous visible entry', s => move(s, -1), 'k', '<up>');
  at('left', 'Fold or go to parent', left, 'h', '<left>');
  at('right', 'Expand or enter helper', right, 'l', '<right>');
  at('enter', 'Open helper or read entry', enter, 'RET');
  at('fold', 'Toggle fold', fold, 'TAB');
  at('select', 'Select entry', select);
  at('seek', 'Go to fork point', (s, { node }) => node.branch && visit(s, { around: node.branch }));
  at('children', 'Show all helpers of a call', (s, { node }) => helpers(s, node));
  at('body', 'Show or hide full text', (s, line) => line.run ? fold(s, line) : read(s, line.node), 'o');
  at('raw', 'Show or hide the stored record', (s, line) => line.run || read(s, line.node, true), 'J');
  at('next-body', 'More text', (s, { node }) => more(s, node), 'm');
  at('context', 'Show what the model had here', context, 'C');
  at('fork', 'Fork a new session from here', fork, 'F');
  bind('earlier', 'One screen up', s => list.scrollTop > 0 ? screen(s, -1) : fill(-1), '<prior>');
  bind('later', 'One screen down', s => screen(s, 1), '<next>');
  bind('first', 'First entry', s => jump(s, 'first'), 'g g', '<home>');
  bind('last', 'Newest entry, and follow', s => visit(s, {}, true), 'G', '<end>');
  for (const [kind, , key] of jumps) {
    bind('prev-' + kind, 'Previous ' + names[kind], s => jump(s, kind, 'prev'), '[ ' + key);
    bind('next-' + kind, 'Next ' + names[kind], s => jump(s, kind, 'next'), '] ' + key);
  }
  bind('message', 'Last message', s => jump(s, 'message'), '] m', '[ m');
  bind('follow', 'Toggle Follow', s => s.follow ? pause() : visit(s, {}, true), 'f');
  bind('back', 'Back to parent or sessions', back, 'b');
  bind('escape', 'Close the box, or go back', s => box ? leaveBox() : back(s), 'ESC');
  bind('copy-link', 'Copy link to entry', s => copyText(location.origin + location.pathname + s.link()), 'y');
  bind('refresh', 'Refresh around entry', refresh, 'r');
  const seeking = (id: string, doc: string, action: () => unknown, ...keys: string[]) => {
    ctx.commands.register(name(id), 'Agent tree: ' + doc, action, undefined, showing, 'agents');
    for (const key of keys) ctx.commands.bind('agent-tree-find', key, name(id));
  };
  ctx.commands.register(name('find'), 'Agent tree: Find in this session', find, undefined, active, 'agents');
  ctx.commands.bind('agent-tree', '/', name('find'));
  seeking('find-next', 'Next match', () => choose(1), '<down>', 'C-j');
  seeking('find-prev', 'Previous match', () => choose(-1), '<up>', 'C-p', 'C-k');
  seeking('find-accept', 'Go to the match', accept, 'RET');
  seeking('find-close', 'Return to where you were', leaveSearch, 'ESC');
  return { active, open, close };
}
