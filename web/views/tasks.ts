import { dirty } from '../board/persistence';
import { AGENT_TOOLS, findNode, str } from '../board/tools';
import { viewCenterWorld } from '../canvas/nodes';
import { compact, pickClear, removeSelection, sketchFromSelection } from '../canvas/selection';
import { sketchCopy } from '../cards/create';
import { pdfFromPath, pdfText } from '../cards/pdf';
import { $, $$, clamp, el } from '../core/dom';
import { live, pathOf, S } from '../core/state';
import { frDown, frFileOpen, frWhenWritable } from '../pages/edwin';
import { freeSpot, openPage } from '../pages/links';
import { pagePoint, pageState } from '../pages/text-doc';
import { hFetch } from '../places/filesystem';
import { wsLeave } from '../places/workspace';
import { toast } from '../shell/chrome';
import { palSearch } from '../shell/palette';
import { meshRender, meshViewer } from './agents';
import { edOpen } from './editor';
import { G, graphCenter, graphDraw, graphSelect } from './graph';
import { viewById, viewIds } from './registry';
import { setView, VIEW } from './switch';

// ------------------------------------------------------------------ brain tasks: server snapshots, never a browser-side writer or cache
type BrainTask = {
  id: string; number: string; revision: number; title: string; body?: string; tags: string[];
  props: { state: string; priority?: string | null; due?: string | null; scheduled?: string | null };
  owner?: string; owner_title?: string; created_by?: string; created_by_title?: string; why?: string; warning?: string; date_list_ended?: boolean;
};
type BrainAgenda = { overdue: BrainTask[]; dated: Record<string, BrainTask[]>; next: BrainTask[] };
type BrainFields = { title?: string; body?: string; state?: string; priority?: string | null; due?: string | null; scheduled?: string | null; tags?: string[]; add_tags?: string[]; remove_tags?: string[]; expect_revision?: number };
type BrainArrangement = 'columns' | 'agenda';
type BrainFilter = { q: string; tag: string; state: string };
type BrainGroup = { id: string; title: string; days: { date?: string; tasks: BrainTask[] }[] };
type BrainRow = { key: string; task: BrainTask };
const BRAIN_KEYWORDS = ['TODO', 'NEXT', 'WAITING', 'HOLD', 'SOMEDAY', 'DONE', 'CANCELLED'];
const BRAIN_COLUMN: Record<string, string> = { TODO: 'TODO', SOMEDAY: 'TODO', LATER: 'TODO', NEXT: 'NEXT', DOING: 'NEXT', NOW: 'NEXT', WAITING: 'WAITING', HOLD: 'WAITING', DONE: 'DONE', CANCELLED: 'DONE' };
const BRAIN_GROUPS = { TODO: 'To do', NEXT: 'Next', WAITING: 'Waiting', DONE: 'Done' };
const BRAIN_STEP = Object.keys(BRAIN_GROUPS).map(k => k.toLowerCase());
const brainEmptyFilter = (): BrainFilter => ({ q: '', tag: '', state: '' });
const brainToday = () => new Date().toISOString().slice(0, 10);
const BT = {
  arrangement: 'columns' as BrainArrangement,
  availability: 'checking' as 'checking' | 'online' | 'offline' | 'unconfigured',
  error: '', truncated: false, filter: brainEmptyFilter(), today: brainToday(), groups: [] as BrainGroup[],
  selected: null as BrainRow | null, rows: [] as BrainRow[], detail: null as string | null,
  editing: null as BrainTask | null, feedback: new Map<string, string>(), message: '', writing: false,
  feed: null as EventSource | null, feedDown: false, timer: 0,
  refreshing: null as Promise<void> | null, queued: null as Promise<void> | null,
};
const brainPane = $('#tk-brain')!, brainQuick = $<HTMLInputElement>('#tk-brain-quick')!;
const brainDetail = $<HTMLDialogElement>('#tk-brain-detail')!, brainEditor = $<HTMLDialogElement>('#tk-brain-editor')!, brainFilter = $<HTMLDialogElement>('#tk-brain-filter')!;
const brainEditorForm = $<HTMLFormElement>('form', brainEditor)!, brainFilterForm = $<HTMLFormElement>('form', brainFilter)!;
const brainField = (f: HTMLFormElement, name: string) => f.elements.namedItem(name) as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;
const brainPriority = $<HTMLSelectElement>('[name="priority"]', brainEditorForm)!;
class BrainHttpError extends Error {
  code: string; status: number;
  constructor(message: string, code: string, status: number) { super(message); this.code = code; this.status = status; }
}
async function brainRequest<T>(path: string, method = 'GET', body?: BrainFields): Promise<T> {
  const r = await hFetch(null, '/api/brain/' + path, { method, ...(body && { body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } }) });
  const value = await r.json().catch(() => null);
  if (!r.ok || !value) throw new BrainHttpError(value?.error || 'brain is unavailable', value?.code || '', r.status);
  return value;
}
async function brainList({ q, tag, state }: BrainFilter) {
  const limit = 100, params = new URLSearchParams({ state: state || 'all', limit: String(limit) });
  if (q) params.set('q', q);
  if (tag) params.set('tag', tag);
  const tasks = new Map<string, BrainTask>();   // Offset pages can overlap if an external write changes the order mid-read.
  for (let offset = 0; ; offset += limit) {
    params.set('offset', String(offset));
    const page = (await brainRequest<{ tasks: BrainTask[] }>('tasks?' + params)).tasks;
    const previousSize = tasks.size;
    for (const task of page) tasks.set(task.id, task);
    const truncated = page.length > 0 && tasks.size === previousSize;
    if (truncated || page.length < limit) return { tasks: [...tasks.values()], truncated };
  }
}
async function brainGroups(arrangement: typeof BT.arrangement, filter: BrainFilter, today: string): Promise<{ groups: BrainGroup[]; truncated: boolean }> {
  if (arrangement === 'columns') {
    const { tasks, truncated } = await brainList(filter);
    const groups = Object.entries(BRAIN_GROUPS).map(([id, title]) => ({ id, title, days: [{ tasks: [] as BrainTask[] }] }));
    for (const task of tasks) {
      const col = BRAIN_COLUMN[task.props.state.toUpperCase()] || 'TODO';
      groups[BRAIN_STEP.indexOf(col.toLowerCase())].days[0].tasks.push(task);
    }
    return { groups, truncated };
  }
  const params = new URLSearchParams({ from: today, days: '7' });
  if (filter.tag) params.set('tag', filter.tag);
  // Agenda has a tag filter but no q or state parameter: intersect by id, keeping brain's agenda order and reasons.
  const [agenda, matches] = await Promise.all([
    brainRequest<BrainAgenda>('agenda?' + params),
    filter.q || filter.state ? brainList(filter) : null,
  ]);
  const ids = matches && new Set(matches.tasks.map(t => t.id));
  const keep = (tasks: BrainTask[] = []) => ids ? tasks.filter(t => ids.has(t.id)) : tasks;
  const coming = Object.keys(agenda.dated).sort().filter(date => date > today).map(date => ({ date, tasks: keep(agenda.dated[date]) })).filter(day => day.tasks.length);
  return { groups: [
    { id: 'overdue', title: 'Overdue', days: [{ tasks: keep(agenda.overdue) }] },
    { id: 'today', title: 'Today', days: [{ tasks: keep(agenda.dated[today]) }] },
    { id: 'coming', title: 'Coming days', days: coming },
    { id: 'next', title: 'Next actions', days: [{ tasks: keep(agenda.next) }] },
  ], truncated: matches?.truncated ?? false };
}
function brainTasksShowing() { return BT.availability === 'online'; }
function brainTasksChrome() {
  const show = brainTasksShowing();
  $('#tk-arrangements')!.hidden = !show; brainPane.hidden = !show; $('#tk-brain-tools')!.hidden = !show;
  $('#tk-retry')!.hidden = show || BT.availability === 'checking';
  $('#tk-brain-keys')!.hidden = !show;
  for (const b of $$<HTMLButtonElement>('[data-task-view]')) {
    b.setAttribute('aria-pressed', String(b.dataset.taskView === BT.arrangement));
  }
  $('#tk-status')!.textContent = BT.availability === 'checking' ? 'Checking brain…'
    : BT.availability === 'unconfigured' ? 'brain is not configured.'
    : BT.availability === 'offline' ? `brain is unavailable. ${BT.error}`.trim()
    : BT.error || (show && !BT.groups.length ? 'Loading brain tasks…' : [
      show && BT.truncated ? 'Task list cut short: brain returned a page with no new tasks.' : '',
      BT.feedDown ? 'brain change feed unavailable. Refreshing periodically.' : '',
    ].filter(Boolean).join(' '));
  $('#tk-brain-filters')!.textContent = [BT.filter.q, BT.filter.tag && `tag: ${BT.filter.tag}`, BT.filter.state && `state: ${BT.filter.state}`].filter(Boolean).join(' · ');
  const message = $('#tk-brain-message')!;
  message.textContent = BT.message; message.hidden = !BT.message;
}
function brainTasksArrange(arrangement: BrainArrangement) {
  if (BT.arrangement !== arrangement) { BT.arrangement = arrangement; BT.groups = []; }
  brainTasksChrome(); brainTasksRender(); void brainTasksRefresh();
}
export function brainTasksStart() {
  BT.availability = 'checking';
  brainTasksChrome();
  void brainTasksRefresh();
  // A task newly hidden from this token disappears without a feed event; also recheck the UTC agenda date.
  BT.timer = window.setInterval(() => void brainTasksRefresh(), 60000);
}
export function brainTasksStop() {
  BT.feed?.close(); BT.feed = null; clearInterval(BT.timer); BT.feedDown = false;
  BT.groups = []; BT.rows = []; BT.selected = null; brainPane.replaceChildren();
  for (const d of [brainDetail, brainEditor, brainFilter]) if (d.open) d.close();
}
function brainTasksFeed() {
  if (BT.availability === 'unconfigured') { BT.feed?.close(); BT.feed = null; return; }
  if (BT.feed && BT.feed.readyState !== EventSource.CLOSED) return;
  const feed = BT.feed = new EventSource('/api/brain/changes');
  const update = (up: boolean) => {
    if (BT.feed !== feed) return;
    const refresh = up || !BT.feedDown;
    BT.feedDown = !up; brainTasksChrome();
    if (refresh) void brainTasksRefresh();
  };
  feed.addEventListener('tasks', (e: MessageEvent<string>) => update(e.data === 'ready' || e.data === 'changed'));
  feed.onerror = () => update(false);
}
export function brainTasksRefresh(): Promise<void> | null {
  if (VIEW !== 'tasks') return null;
  if (!BT.refreshing) return BT.refreshing = brainTasksRead().finally(() => { BT.refreshing = null; });
  // One trailing snapshot if changes arrived during the current read.
  return BT.queued ??= BT.refreshing.then(async () => { BT.queued = null; await brainTasksRefresh(); });
}
async function brainTasksRead() {
  const { arrangement, filter } = BT, today = brainToday();
  let groups: BrainGroup[] = [], truncated = false, error = '', availability: typeof BT.availability = 'online';
  try { ({ groups, truncated } = await brainGroups(arrangement, filter, today)); }
  catch (e) {
    if (e instanceof BrainHttpError && e.code === 'brain_not_configured') availability = 'unconfigured';
    else if (e instanceof BrainHttpError && e.status === 400) error = e.message;
    else { availability = 'offline'; if (e instanceof BrainHttpError && e.code !== 'brain_unavailable') error = e.message; }
  }
  if (VIEW !== 'tasks' || arrangement !== BT.arrangement || filter !== BT.filter) return;
  Object.assign(BT, { groups, truncated, today, error, availability });
  brainTasksChrome();
  if (brainTasksShowing()) brainTasksRender();
  else {
    brainPane.replaceChildren(); BT.rows = []; BT.selected = null;
    if (brainDetail.open) brainDetail.close();
  }
  brainTasksFeed();
}
function brainTaskMeta(t: BrainTask): [string, string?][] {
  const { state, priority, scheduled, due } = t.props;
  const open = state !== 'done' && state !== 'cancelled';
  const overdue = (date: string) => open && date.slice(0, 10) < BT.today;
  const date = (label: string, value: string, over: boolean): [string, string?] => [label + ' ' + value + (over ? ' · overdue' : ''), over ? 'over' : ''];
  const parts: [string, string?][] = [[state.toUpperCase()]];
  if (priority) parts.push(['#' + priority, 'prio']);
  if (scheduled) parts.push(date('Scheduled', scheduled, !due && overdue(scheduled)));
  if (due) parts.push(date('Deadline', due, overdue(due)));
  if (t.why) parts.push([t.why === 'due+scheduled' ? 'Due and scheduled' : t.why === 'due' ? 'Due' : t.why === 'scheduled' ? 'Scheduled' : t.why]);
  if (t.tags.length) parts.push([t.tags.map(tag => '#' + tag).join(' ')]);
  parts.push(['For: ' + (t.owner_title || t.owner || 'not reported')], ['By: ' + (t.created_by_title || t.created_by || 'not reported')]);
  return parts;
}
function brainTasksRender() {
  const focus = document.activeElement?.closest<HTMLElement>('#tk-brain .tk-card')?.dataset.key;
  const rows: BrainRow[] = [];
  const cols = BT.groups.map(({ id, title, days }) => {
    const column = el('section', 'tk-col'); column.dataset.col = id;
    const h = el('h3', '', title), cards = el('div', 'tk-cards');
    h.append(el('span', 'tk-n', days.reduce((n, day) => n + day.tasks.length, 0)));
    column.append(h, cards);
    for (const { date, tasks } of days) {
      if (date) cards.append(el('h4', 'tk-agenda-day', date));
      for (const task of tasks) {
        const key = `${id}:${date || ''}:${task.id}:${task.why || ''}`, row = { key, task }; rows.push(row);
        const card = el('div', 'tk-card' + (BRAIN_COLUMN[task.props.state.toUpperCase()] === 'DONE' ? ' done' : ''));
        card.dataset.key = key; card.dataset.taskId = task.id; card.tabIndex = -1;
        const meta = el('div', 'tk-meta');
        meta.append(...brainTaskMeta(task).map(([text, cls]) => el('span', cls, text)));
        const open = el('button', 'tk-ref', `task:${task.number}`); open.type = 'button'; open.title = 'Open task (Enter)';
        open.onclick = () => brainTaskOpen(task);
        card.append(el('div', 'tk-t', task.title), meta, open);
        const feedback = BT.feedback.get(task.id);
        if (feedback) card.append(el('p', 'tk-feedback', feedback));
        card.onclick = () => brainTaskSelect(row);
        card.ondblclick = () => brainTaskOpen(task);
        cards.append(card);
      }
    }
    if (!cards.childElementCount) cards.append(el('p', 'muted small', 'Nothing here.'));
    return column;
  });
  BT.rows = rows;
  const selected = rows.find(r => r.key === BT.selected?.key) || rows.find(r => r.task.id === BT.selected?.task.id) || null;
  brainPane.replaceChildren(...cols);
  brainTaskSelect(selected);
  if (focus) ($$('.tk-card', brainPane).find(c => c.dataset.key === focus) || $('.tk-card.on', brainPane))?.focus({ preventScroll: true });
  if (brainDetail.open) {
    const task = rows.find(r => r.task.id === BT.detail)?.task;
    if (task) brainTaskDetail(task); else brainDetail.close();
  }
}
function brainTaskSelect(row: BrainRow | null) {
  BT.selected = row;
  for (const card of $$('.tk-card', brainPane)) card.classList.toggle('on', card.dataset.key === row?.key);
}
function brainTaskDetail(t: BrainTask) {
  $('#tk-brain-detail-title')!.textContent = t.title;
  $('.tk-detail-meta', brainDetail)!.textContent = [`task:${t.number}`, ...brainTaskMeta(t).map(([text]) => text)].join(' · ');
  $('.tk-body', brainDetail)!.textContent = t.body || '(No body)';
  $('#tk-brain-edit')!.hidden = BT.writing;
}
function brainTaskOpen(t: BrainTask) {
  BT.detail = t.id; brainTaskDetail(t); if (!brainDetail.open) brainDetail.showModal();
}
function brainFormMessage(message: string) {
  const p = $('.tk-form-message', brainEditor)!; p.textContent = message; p.hidden = !message;
}
function brainTaskEdit(t: BrainTask | null, title = '', hint = '') {
  if (BT.writing || !brainTasksShowing()) return;
  if (brainDetail.open) brainDetail.close();
  BT.editing = t;
  $('#tk-brain-editor-title')!.textContent = t ? `Edit task:${t.number}` : 'New brain task';
  const priority = t?.props.priority ?? '';
  brainPriority.querySelector('[data-stored-priority]')?.remove();
  if (![...brainPriority.options].some(option => option.value === priority)) {
    const option = new Option(priority, priority);
    option.dataset.storedPriority = '';
    brainPriority.add(option);
  }
  const values = { title: t?.title ?? title, body: t?.body || '', state: t?.props.state || 'todo', priority, scheduled: t?.props.scheduled || '', due: t?.props.due || '', add_tags: '', remove_tags: '' };
  for (const [key, value] of Object.entries(values)) brainField(brainEditorForm, key).value = value;
  $('#tk-edit-tags-label')!.textContent = t ? 'Add tags' : 'Tags';
  $('#tk-brain-remove-tags')!.hidden = !t;
  brainFormMessage(hint);
  brainEditor.showModal();
}
async function brainTaskWrite(t: BrainTask | null, fields: BrainFields): Promise<string | null> {
  if (BT.writing) return 'A brain save is already in progress.';
  if (!brainTasksShowing()) return 'brain is unavailable. Nothing was sent.';
  BT.writing = true; BT.message = '';
  if (t) BT.feedback.delete(t.id);
  let failure: string | null = null;
  try {
    const saved = t
      ? await brainRequest<BrainTask>(`tasks/${encodeURIComponent(t.id)}`, 'PATCH', { ...fields, expect_revision: t.revision })
      : await brainRequest<BrainTask>('tasks', 'POST', fields);
    const message = saved.warning || (saved.date_list_ended ? 'Date list ended.' : '');
    if (message) { BT.feedback.set(saved.id, message); BT.message = message; }
    if (!t) toast(`Added task:${saved.number}.`);
  } catch (e) {
    failure = e instanceof BrainHttpError ? e.message : 'Could not reach brain. Check the current task before trying again.';
    BT.message = failure;
    if (t) BT.feedback.set(t.id, failure);
  } finally {
    // Never move or rewrite a card from a draft. A repeat, refusal or ambiguous network failure can all differ from it.
    await brainTasksRefresh();
    BT.writing = false;
    if (VIEW === 'tasks') brainTasksChrome();
  }
  return failure;
}
function brainTaskCycle(t: BrainTask, back: boolean) {
  const i = BRAIN_STEP.indexOf((BRAIN_COLUMN[t.props.state.toUpperCase()] || 'TODO').toLowerCase());
  void brainTaskWrite(t, { state: BRAIN_STEP[(i + (back ? 3 : 1)) % 4] });
}
function brainOpenFilter() {
  for (const [key, value] of Object.entries(BT.filter)) brainField(brainFilterForm, key).value = value;
  brainFilter.showModal();
}
function brainApplyFilter(filter: BrainFilter) {
  BT.filter = filter; BT.groups = []; brainFilter.close(); brainTasksChrome(); brainTasksRender(); void brainTasksRefresh();
}
export function brainTasksKey(k: string): boolean {
  if (k === 'r') { void brainTasksRefresh(); return true; }
  if (!brainTasksShowing()) return false;
  if (k === 'a') { brainTasksArrange(BT.arrangement === 'columns' ? 'agenda' : 'columns'); return true; }
  if (k === 'j' || k === 'k' || k === 'ArrowDown' || k === 'ArrowUp') {
    const i = BT.rows.indexOf(BT.selected!), d = k === 'j' || k === 'ArrowDown' ? 1 : -1;
    brainTaskSelect(BT.rows[clamp(i < 0 ? 0 : i + d, 0, BT.rows.length - 1)] || null);
    const card = $('.tk-card.on', brainPane);
    card?.focus({ preventScroll: true }); card?.scrollIntoView({ block: 'nearest' }); return true;
  }
  if (k === '/') { brainOpenFilter(); return true; }
  if (k === 'n') { brainQuick.focus(); return true; }
  if (k === 'N') { brainTaskEdit(null); return true; }
  if (!['Enter', 'e', 't', 'T'].includes(k)) return false;
  const t = BT.selected?.task;
  if (!t) toast('Pick a task first (j / k or click).');
  else if (k === 'Enter') brainTaskOpen(t);
  else if (k === 'e') brainTaskEdit(t);
  else brainTaskCycle(t, k === 'T');
  return true;
}
function brainQuickFields(text: string): BrainFields | null {
  // The separator opts in to parsing, so prose containing # or a date is always a literal title.
  const i = text.lastIndexOf(' -- ');
  if (i < 0) return { title: text };
  const title = text.slice(0, i).trim(), tags: string[] = [], fields: BrainFields = { title };
  if (!title) return null;
  for (const token of text.slice(i + 4).trim().split(/\s+/)) {
    const tag = token.slice(1);
    if (token[0] === '#' && [...tag].length <= 64 && /^(?![+.-])[^\s"(),:\p{C}]+$/u.test(tag)) { tags.push(tag); continue; }
    const m = /^(due|scheduled):(\d{4}-\d{2}-\d{2})$/.exec(token);
    if (!m) return null;
    const field = m[1] as 'due' | 'scheduled', day = m[2], date = new Date(day);
    if (field in fields || day.startsWith('0000') || !Number.isFinite(+date) || date.toISOString().slice(0, 10) !== day) return null;
    fields[field] = day;
  }
  if (tags.length) fields.tags = tags;
  return fields;
}

export function toggleSide(open?: boolean | null) {
  open = open ?? !document.body.classList.contains('side-open');
  document.body.classList.toggle('side-open', open);
  if (S) { S.side = open; dirty(); }
  if (open) meshRender();
  if (VIEW === 'graph') setTimeout(graphDraw, 220);
}
export const PANE_W = 400, TREE_W = 240;
export function setTreeW(w: number, save?: boolean) {
  w = Math.round(Math.max(180, Math.min(w, 560, innerWidth * 0.5)));
  document.documentElement.style.setProperty('--tree-w', w + 'px');
  if (save && S) { S.treeW = w; dirty(); }
}
function wireGrip(g: HTMLElement, widthAt: (ev: PointerEvent) => number, set: (w: number, save: boolean) => void, reset: number) {
  g.addEventListener('pointerdown', e => {
    if (e.button !== 0) return; e.preventDefault(); g.setPointerCapture(e.pointerId);
    document.body.classList.add('pane-drag');
    const move = (ev: PointerEvent) => set(widthAt(ev), false);
    const up = (ev: PointerEvent) => { g.removeEventListener('pointermove', move); g.removeEventListener('pointerup', up); g.removeEventListener('pointercancel', up);
      document.body.classList.remove('pane-drag'); set(widthAt(ev), true); };
    g.addEventListener('pointermove', move); g.addEventListener('pointerup', up); g.addEventListener('pointercancel', up);
  });
  g.addEventListener('dblclick', () => set(reset, true));
}
// setPaneW keeps its graph redraw timer on itself (setPaneW.t).
type PaneWidthFn = typeof setPaneW & { t?: number };
export function setPaneW(w: number, save?: boolean) {
  w = Math.round(Math.max(280, Math.min(w, innerWidth * 0.85)));
  document.documentElement.style.setProperty('--pane-w', w + 'px');
  if (save && S) { S.paneW = w; dirty(); }
  if (VIEW === 'graph') { clearTimeout((setPaneW as PaneWidthFn).t); (setPaneW as PaneWidthFn).t = setTimeout(graphDraw, 60); }
}
export function setMeshW(w?: number, save = false): void {
  const box = $('#v-agents')!, width = box.getBoundingClientRect().width; if (width < 700) return;
  const max = Math.max(200, Math.floor(width - 366));
  w = Math.round(clamp(Number.isFinite(w) ? w! : Math.max(260, width * .34), 200, max));
  box.style.setProperty('--mesh-w', w + 'px');
  const grip = $('#mesh-grip')!;
  grip.setAttribute('aria-valuemin', '200'); grip.setAttribute('aria-valuemax', String(max)); grip.setAttribute('aria-valuenow', String(w));
  if (save) { S.meshW = w; dirty(); }
  meshViewer()?.fitNow?.();
}
export function wirePaneGrip() {
  wireGrip($('#side-grip')!, ev => innerWidth - ev.clientX, setPaneW, PANE_W);
  wireGrip($('#tree-grip')!, ev => ev.clientX - $('#tree-pane')!.getBoundingClientRect().left, setTreeW, TREE_W);
  const grip = $('#mesh-grip')!;
  wireGrip(grip, ev => ev.clientX - $('#v-agents')!.getBoundingClientRect().left, setMeshW, NaN);
  grip.addEventListener('keydown', e => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault(); e.stopPropagation();
    setMeshW($('.mesh-side')!.getBoundingClientRect().width + (e.key === 'ArrowLeft' ? -16 : 16), true);
  });
  new ResizeObserver(() => { if (!document.body.classList.contains('pane-drag')) setMeshW(S.meshW); }).observe($('#v-agents')!);
  $('#pick-chip [data-act=compact]')!.onclick = () => compact('selection');
  $('#pick-chip [data-act=clear]')!.onclick = () => pickClear();
  const wu = $('#ws-up'); if (wu) wu.onclick = () => wsLeave();
  $('#pick-chip [data-act=delete]')!.onclick = () => removeSelection();
  $('#pick-chip [data-act=sketch]')!.onclick = () => sketchFromSelection();
  $('#pick-chip [data-act=png]')!.onclick = () => sketchCopy('png');
  $('#pick-chip [data-act=svg]')!.onclick = () => sketchCopy('svg');
}

export function registerTasks(): void {
  for (const kw of BRAIN_KEYWORDS) {
    for (const f of [brainEditorForm, brainFilterForm]) {
      const opt = el('option', '', kw); opt.value = kw.toLowerCase(); brainField(f, 'state').append(opt);
    }
  }
  document.addEventListener('visibilitychange', () => {
    if (VIEW === 'tasks' && document.visibilityState === 'visible') void brainTasksRefresh();
  });
  $('#tk-retry')!.onclick = () => { void brainTasksRefresh(); };
  for (const b of $$<HTMLButtonElement>('[data-task-view]')) b.onclick = () => brainTasksArrange(b.dataset.taskView as BrainArrangement);
  $('#tk-brain-new')!.onclick = () => brainTaskEdit(null);
  $('#tk-brain-search')!.onclick = brainOpenFilter;
  $('#tk-brain-edit')!.onclick = () => brainTaskEdit(BT.rows.find(r => r.task.id === BT.detail)?.task ?? null);
  $('#tk-brain-clear-filter')!.onclick = () => brainApplyFilter(brainEmptyFilter());
  brainQuick.addEventListener('keydown', e => { if (e.key === 'Escape') brainQuick.blur(); });
  $('#tk-brain-capture')!.onsubmit = async e => {
    e.preventDefault();
    const value = brainQuick.value, text = value.trim();
    if (!text || BT.writing) return;
    const fields = brainQuickFields(text);
    if (!fields) { brainTaskEdit(null, text, 'Could not read the capture suffix. Use the date and tag fields.'); return; }
    if (await brainTaskWrite(null, fields) === null && brainQuick.value === value) brainQuick.value = '';
  };
  brainFilterForm.onsubmit = e => {
    if ((e.submitter as HTMLButtonElement | null)?.formMethod === 'dialog') return;
    e.preventDefault();
    brainApplyFilter({ q: brainField(brainFilterForm, 'q').value.trim(), tag: brainField(brainFilterForm, 'tag').value.trim(), state: brainField(brainFilterForm, 'state').value });
  };
  brainEditorForm.onsubmit = async e => {
    if ((e.submitter as HTMLButtonElement | null)?.formMethod === 'dialog') return;
    e.preventDefault();
    if (brainEditorForm.inert) return;
    const t = BT.editing, value = (key: string) => brainField(brainEditorForm, key).value;
    const fields: BrainFields = {}, title = value('title'), body = value('body'), state = value('state');
    if (!title.trim()) { brainFormMessage('Title is required.'); return; }
    if (!t || title !== t.title) fields.title = title.trim();
    if (t ? body !== (t.body || '').replace(/\r\n?/g, '\n') : body) fields.body = body;
    if (!t || state !== t.props.state) fields.state = state;
    const priority = brainPriority.value;
    if (priority !== (t?.props.priority ?? '')) fields.priority = priority || null;
    for (const key of ['due', 'scheduled'] as const) {
      const v = value(key).trim() || null;
      if (t ? v !== (t.props[key] || null) : v) fields[key] = v;
    }
    const tags = (key: string) => value(key).split(/[\s,]+/).filter(Boolean);
    const add = tags('add_tags'), remove = tags('remove_tags');
    if (add.length) fields[t ? 'add_tags' : 'tags'] = add;
    if (t && remove.length) fields.remove_tags = remove;
    if (t && !Object.keys(fields).length) { brainEditor.close(); return; }
    const focused = document.activeElement as HTMLElement | null;
    brainEditorForm.inert = true;
    try {
      const failure = await brainTaskWrite(t, fields);
      if (!brainEditor.open) return;
      if (failure !== null) brainFormMessage(failure);
      else { brainEditor.close(); if (!t) brainQuick.value = ''; }
    } finally {
      brainEditorForm.inert = false;
      if (brainEditor.open) focused?.focus();
    }
  };
  $('#side-close')!.onclick = () => toggleSide(false);
  AGENT_TOOLS.push({
    name: 'read_pdf', description: 'Read the text of a PDF card, with "--- name p. N ---" page markers. from and to are page numbers (from 1; default: the page the reader is on and the nine after it). Scanned pages have no text.',
    inputSchema: { type: 'object', properties: { path: { type: 'string', description: 'the PDF card, as read_node takes it' }, from: { type: 'number' }, to: { type: 'number' } }, required: ['path'] },
    run: async ({ path, from, to }: { path: string; from?: number; to?: number }) => {
      const n = findNode(path); if (!n || n.kind !== 'pdf') throw new Error('no PDF card at ' + path);
      if (!live[n.id]?.pdf) throw new Error(n.name + ' is not open in this tab');
      const a = Number(from) || n.pos?.page || 1; return pdfText(n, a, Number(to) || a + 9);
    },
  }, {
    name: 'open_pdf', description: 'Open a PDF file on this host as a PDF card on the canvas (a path; ~ is the home directory). Answers the card\'s path for read_pdf.',
    inputSchema: { type: 'object', properties: { file: { type: 'string' } }, required: ['file'] },
    run: ({ file }: { file: string }) => {
      if (!/\.pdf$/i.test(str(file))) throw new Error('not a .pdf file: ' + file);
      return pathOf(pdfFromPath(str(file)).id);
    },
  }, {
    name: 'open_file', description: 'Open a file on this host in an Edwin frame, or focus its existing frame. Use an absolute path or ~/ for the home directory. An optional line moves point to that line (from 1). Answers the file and line.',
    inputSchema: { type: 'object', properties: { file: { type: 'string' }, line: { type: 'integer', minimum: 1 } }, required: ['file'] },
    run: async ({ file, line }: { file: string; line?: number }) => {
      if (typeof file !== 'string' || !/^(\/|~(?:\/|$))/.test(file)) throw new Error('file must be an absolute path or start with ~/');
      if (line !== undefined && (!Number.isInteger(line) || line < 1)) throw new Error('line must be a positive integer');
      const c = viewCenterWorld();
      const n = await frFileOpen(file, freeSpot(c.x - 210, c.y - 150, 420, 300), line, message => { throw new Error(message); });
      if (!n || !(await frWhenWritable(n))) throw new Error(frDown() ? 'edwind is not running' : `Could not open ${file} in Edwin`);
      const doc = pageState(n)!.doc;
      return { file, line: line === undefined ? doc.lineAt(pagePoint(n)).number : Math.min(line, doc.lines) };
    },
  });
  AGENT_TOOLS.push({
    name: 'open_view', description: 'Switch the main area to a view: canvas, ranger, graph, editor, outline, tasks, review or agents. With editor, page opens that page (created if missing). With canvas, target is anything move_view accepts. With graph, target selects that node.',
    inputSchema: { type: 'object', properties: { view: { type: 'string', enum: viewIds() }, page: { type: 'string' }, target: { type: 'string' } }, required: ['view'] },
    run: ({ view, page, target }: { view: ViewName; page?: string; target?: string }) => {
      if (!viewById(view)) throw new Error('unknown view ' + view);
      if (view === 'editor' && (page || target)) {
        const nm = str(page || target), n = findNode(nm) || openPage(nm, null, true);
        if (n.kind !== 'buffer') throw new Error(nm + ' is not a page');
        edOpen(n); return 'editor showing ' + n.name;
      }
      setView(view);
      if (view === 'canvas' && target) { const r = palSearch(str(target))[0]; if (r) r.run(); }
      if (view === 'graph' && target) { const n = findNode(target); if (n && G.N.has(n.id)) { graphSelect(n.id); graphCenter(n.id); } }
      return 'showing ' + view;
    },
  });
}
