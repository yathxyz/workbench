import { dirty } from '../board/persistence';
import { AGENT_TOOLS, findNode, str } from '../board/tools';
import { viewCenterWorld } from '../canvas/nodes';
import { pdfFromPath, pdfText } from '../cards/pdf';
import { $, $$, clamp, el } from '../core/dom';
import { live, pathOf, S } from '../core/state';
import { frDown, frFileOpen, frWhenWritable } from '../pages/edwin';
import { freeSpot } from '../pages/links';
import { pagePoint, pageState } from '../pages/text-doc';
import { brainClient, BrainHttpError, type BrainTask, type BrainFields, type BrainFilter } from './brain';
import type { ViewContext } from './registry';
export { brainClient };
import { wsLeave } from '../places/workspace';
import { toast } from '../shell/chrome';
import { runCommand, viewCommands } from '../shell/view-commands';
import { meshRender, meshViewer } from './agents';
import { graphDraw } from './graph';
import { VIEW } from './switch';

// ------------------------------------------------------------------ brain tasks: server snapshots, never a browser-side writer or cache
let brain: ViewContext['brain'];
let brainMount: AbortSignal;
let taskOpenSequence = 0;
type BrainArrangement = 'columns' | 'agenda';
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
async function brainGroups(arrangement: typeof BT.arrangement, filter: BrainFilter, today: string): Promise<{ groups: BrainGroup[]; truncated: boolean }> {
  if (arrangement === 'columns') {
    const { tasks, truncated } = await brain.tasks(filter);
    const groups = Object.entries(BRAIN_GROUPS).map(([id, title]) => ({ id, title, days: [{ tasks: [] as BrainTask[] }] }));
    for (const task of tasks) {
      const col = BRAIN_COLUMN[task.props.state.toUpperCase()] || 'TODO';
      groups[BRAIN_STEP.indexOf(col.toLowerCase())].days[0].tasks.push(task);
    }
    return { groups, truncated };
  }
  // Agenda has a tag filter but no q or state parameter: intersect by id, keeping brain's agenda order and reasons.
  const [agenda, matches] = await Promise.all([
    brain.agenda(today, 7, filter.tag),
    filter.q || filter.state ? brain.tasks(filter) : null,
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
  ++taskOpenSequence;
  BT.feed?.close(); BT.feed = null; clearInterval(BT.timer); BT.feedDown = false;
  BT.groups = []; BT.rows = []; BT.selected = null; brainPane.replaceChildren();
  for (const d of [brainDetail, brainEditor, brainFilter]) if (d.open) d.close();
}
function brainTasksFeed() {
  if (BT.availability === 'unconfigured') { BT.feed?.close(); BT.feed = null; return; }
  if (BT.feed && BT.feed.readyState !== EventSource.CLOSED) return;
  const feed = BT.feed = brain.onTasksChanged(up => {
    if (BT.feed !== feed) return;
    const refresh = up || !BT.feedDown;
    BT.feedDown = !up; brainTasksChrome();
    if (refresh) void brainTasksRefresh();
  });
}
export function brainTasksRefresh(): Promise<void> | null {
  if (VIEW !== 'tasks' || brainMount.aborted) return null;
  if (!BT.refreshing) return BT.refreshing = brainTasksRead().finally(() => { BT.refreshing = null; });
  // One trailing snapshot if changes arrived during the current read.
  return BT.queued ??= BT.refreshing.then(async () => { BT.queued = null; await brainTasksRefresh(); });
}
async function brainTasksRead() {
  const mount = brainMount, { arrangement, filter } = BT, today = brainToday();
  let groups: BrainGroup[] = [], truncated = false, error = '', availability: typeof BT.availability = 'online';
  try { ({ groups, truncated } = await brainGroups(arrangement, filter, today)); }
  catch (e) {
    if (e instanceof BrainHttpError && e.code === 'brain_not_configured') availability = 'unconfigured';
    else if (e instanceof BrainHttpError && e.status === 400) error = e.message;
    else { availability = 'offline'; if (e instanceof BrainHttpError && e.code !== 'brain_unavailable') error = e.message; }
  }
  if (mount.aborted || VIEW !== 'tasks' || arrangement !== BT.arrangement || filter !== BT.filter) return;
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
        const open = el('button', 'tk-ref', `task:${task.number}`); open.type = 'button'; open.title = 'Open task';
        open.onclick = () => runCommand('wb-tasks-open', task.id);
        card.append(el('div', 'tk-t', task.title), meta, open);
        const feedback = BT.feedback.get(task.id);
        if (feedback) card.append(el('p', 'tk-feedback', feedback));
        card.onclick = () => brainTaskSelect(row);
        card.ondblclick = () => runCommand('wb-tasks-open', task.id);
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
// Tasks has no single-record GET: use the same authoritative, paged list as
// the board. A filter or an agenda must not hide an explicitly requested task.
export async function openTaskTarget(t: JsonObject): Promise<void> {
  const sequence = ++taskOpenSequence;
  if (brainEditor.open) throw new Error('Save or close the task editor first.');
  // An entry into Tasks already started a snapshot. Reuse it, and only
  // broaden the arrangement if the fresh snapshot doesn't contain the id.
  await (BT.queued || BT.refreshing || brainTasksRefresh());
  if (sequence !== taskOpenSequence || VIEW !== 'tasks') return;
  if (brainTasksShowing() && !BT.rows.some(row => row.task.id === t.id)
    && (BT.arrangement !== 'columns' || BT.filter.q || BT.filter.tag || BT.filter.state)) {
    BT.arrangement = 'columns'; BT.filter = brainEmptyFilter();
    await brainTasksRefresh();
  }
  if (sequence !== taskOpenSequence || VIEW !== 'tasks') return;
  if (!brainTasksShowing()) throw new Error($('#tk-status')!.textContent || 'Brain is unavailable.');
  const row = BT.rows.find(row => row.task.id === t.id);
  if (!row) throw new Error(BT.truncated ? 'Task not found in the partial Brain list.' : 'No visible Brain task with id ' + t.id);
  if (brainFilter.open) brainFilter.close();
  brainTaskSelect(row);
  $('.tk-card.on', brainPane)?.scrollIntoView({ block: 'nearest' });
  brainTaskOpen(row.task);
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
    const saved = await brain.saveTask(fields, t ?? undefined);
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
    if (VIEW === 'tasks' && !brainMount.aborted) brainTasksChrome();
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
function brainMove(delta: number) {
  const i = BT.selected ? BT.rows.indexOf(BT.selected) : -1;
  brainTaskSelect(BT.rows[clamp(i < 0 ? 0 : i + delta, 0, BT.rows.length - 1)] || null);
  const card = $('.tk-card.on', brainPane);
  card?.focus({ preventScroll: true }); card?.scrollIntoView({ block: 'nearest' });
}
function brainSelected(action: (task: BrainTask) => void, id?: string) {
  const task = id === undefined ? BT.selected?.task : BT.rows.find(row => row.task.id === id)?.task;
  if (task) action(task); else toast('Pick a task first.');
}
function registerBrainCommands({ commands }: ViewContext) {
  const available = brainTasksShowing;
  const command = (id: string, doc: string, fn: () => void | Promise<void>, ...keys: string[]) => {
    const name = `wb-tasks-${id}` as const;
    commands.register(name, doc, () => { if (available()) return fn(); }, undefined, available, 'tasks');
    for (const key of keys) commands.bind('tasks', key, name);
  };
  commands.register('wb-tasks-refresh', 'Tasks: refresh Brain tasks', () => { void brainTasksRefresh(); }, undefined, undefined, 'tasks');
  commands.bind('tasks', 'r', 'wb-tasks-refresh');
  command('arrange', 'Tasks: switch between Columns and Agenda', () => brainTasksArrange(BT.arrangement === 'columns' ? 'agenda' : 'columns'), 'a');
  command('columns', 'Tasks: show Columns', () => brainTasksArrange('columns'));
  command('agenda', 'Tasks: show Agenda', () => brainTasksArrange('agenda'));
  command('next', 'Tasks: select the next task', () => brainMove(1), 'j', '<down>');
  command('previous', 'Tasks: select the previous task', () => brainMove(-1), 'k', '<up>');
  commands.register('wb-tasks-open', 'Tasks: open the selected task', id => {
    if (available()) brainSelected(brainTaskOpen, id);
  }, { optional: 'string' }, available, 'tasks');
  commands.bind('tasks', 'RET', 'wb-tasks-open');
  command('edit', 'Tasks: edit the selected task or open detail', () => brainSelected(brainTaskEdit, brainDetail.open ? BT.detail ?? undefined : undefined), 'e');
  command('advance-state', 'Tasks: move the selected task to the next state', () => brainSelected(t => brainTaskCycle(t, false)), 't');
  command('retreat-state', 'Tasks: move the selected task to the previous state', () => brainSelected(t => brainTaskCycle(t, true)), 'T');
  command('filter', 'Tasks: open the filter form', brainOpenFilter, '/');
  commands.register('wb-tasks-filter-apply', 'Tasks: apply the filter form', () => {
    if (brainFilter.open) brainApplyFilter({ q: brainField(brainFilterForm, 'q').value.trim(), tag: brainField(brainFilterForm, 'tag').value.trim(), state: brainField(brainFilterForm, 'state').value });
  }, undefined, () => brainFilter.open, 'tasks');
  commands.register('wb-tasks-filter-clear', 'Tasks: clear the filters', () => brainApplyFilter(brainEmptyFilter()), undefined, undefined, 'tasks');
  command('quick', 'Tasks: focus quick capture', () => brainQuick.focus(), 'n');
  command('new', 'Tasks: open the new task form', () => brainTaskEdit(null), 'N');
  command('capture', 'Tasks: submit quick capture', brainSubmitQuick);
  // An open draft still owns its submit action when Brain goes offline. The
  // save routine reports that nothing was sent, rather than swallowing Save.
  commands.register('wb-tasks-save', 'Tasks: save the task form', brainSubmitEditor, undefined, () => brainEditor.open, 'tasks');
  commands.register('wb-tasks-quick-exit', 'Tasks: leave quick capture', () => brainQuick.blur(), undefined, () => document.activeElement === brainQuick, 'tasks');
  commands.bind('tasks-quick', 'ESC', 'wb-tasks-quick-exit');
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
function wireGrip(g: HTMLElement, widthAt: (ev: PointerEvent) => number, set: (w: number, save: boolean) => void, reset: `wb-${string}`, scope?: ViewContext) {
  const signal = scope?.signal;
  let endDrag: (() => void) | undefined;
  scope?.onDispose(() => endDrag?.());
  g.addEventListener('pointerdown', e => {
    if (e.button !== 0 || endDrag) return;
    e.preventDefault(); g.setPointerCapture(e.pointerId);
    document.body.classList.add('pane-drag');
    const move = (ev: PointerEvent) => { if (ev.pointerId === e.pointerId) set(widthAt(ev), false); };
    const end = endDrag = () => {
      g.removeEventListener('pointermove', move); g.removeEventListener('pointerup', up);
      g.removeEventListener('pointercancel', up); g.removeEventListener('lostpointercapture', end);
      endDrag = undefined; document.body.classList.remove('pane-drag');
      if (g.hasPointerCapture(e.pointerId)) g.releasePointerCapture(e.pointerId);
    };
    const up = (ev: PointerEvent) => { if (ev.pointerId === e.pointerId) { end(); set(widthAt(ev), true); } };
    g.addEventListener('pointermove', move); g.addEventListener('pointerup', up);
    g.addEventListener('pointercancel', up); g.addEventListener('lostpointercapture', end);
  }, { signal });
  g.addEventListener('dblclick', () => runCommand(reset), { signal });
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
export function wireMeshGrip(context: ViewContext): void {
  const pane = $('#v-agents')!;
  wireGrip($('#mesh-grip')!, ev => ev.clientX - pane.getBoundingClientRect().left, setMeshW, 'wb-mesh-reset-width', context);
  const observer = new ResizeObserver(() => { if (!document.body.classList.contains('pane-drag')) setMeshW(S?.meshW); });
  observer.observe(pane);
  context.onDispose(() => observer.disconnect());
}
export function wirePaneGrip() {
  wireGrip($('#side-grip')!, ev => innerWidth - ev.clientX, setPaneW, 'wb-pane-reset');
  wireGrip($('#tree-grip')!, ev => ev.clientX - $('#tree-pane')!.getBoundingClientRect().left, setTreeW, 'wb-tree-reset-width');
  for (const [action, name] of [
    ['compact', 'wb-compact'], ['clear', 'wb-selection-clear'], ['delete', 'wb-selection-remove'],
    ['sketch', 'wb-selection-sketch'], ['png', 'wb-ink-copy-png'], ['svg', 'wb-ink-copy-svg'],
  ] as const) $('#pick-chip [data-act=' + action + ']')!.onclick = () => runCommand(name);
  const wu = $('#ws-up'); if (wu) wu.onclick = () => runCommand('wb-workspace-leave');
}

export function mountTasks(context: ViewContext): void {
  brain = context.brain;
  const { signal } = context;
  brainMount = signal;
  registerBrainCommands(context);
  const options: HTMLOptionElement[] = [];
  for (const kw of BRAIN_KEYWORDS) {
    for (const f of [brainEditorForm, brainFilterForm]) {
      const opt = el('option', '', kw); opt.value = kw.toLowerCase(); brainField(f, 'state').append(opt);
      options.push(opt);
    }
  }
  context.onDispose(() => { for (const option of options) option.remove(); });
  document.addEventListener('visibilitychange', () => {
    if (VIEW === 'tasks' && document.visibilityState === 'visible') void brainTasksRefresh();
  }, { signal });
  $('#tk-retry')!.addEventListener('click', () => runCommand('wb-tasks-refresh'), { signal });
  for (const arrangement of ['columns', 'agenda'] as const) {
    $(`[data-task-view="${arrangement}"]`)!.addEventListener('click', () => runCommand(`wb-tasks-${arrangement}`), { signal });
  }
  for (const [id, command] of [
    ['new', 'new'], ['search', 'filter'], ['edit', 'edit'], ['clear-filter', 'filter-clear'],
  ] as const) $('#tk-brain-' + id)!.addEventListener('click', () => runCommand(`wb-tasks-${command}`), { signal });
  $<HTMLFormElement>('#tk-brain-capture')!.addEventListener('submit', e => { e.preventDefault(); runCommand('wb-tasks-capture'); }, { signal });
  for (const [form, command] of [[brainFilterForm, 'wb-tasks-filter-apply'], [brainEditorForm, 'wb-tasks-save']] as const) {
    form.addEventListener('submit', e => {
      if ((e.submitter as HTMLButtonElement | null)?.formMethod === 'dialog') return;
      e.preventDefault(); runCommand(command);
    }, { signal });
  }
}

async function brainSubmitQuick() {
  const value = brainQuick.value, text = value.trim();
  if (!text || BT.writing) return;
  const fields = brainQuickFields(text);
  if (!fields) { brainTaskEdit(null, text, 'Could not read the capture suffix. Use the date and tag fields.'); return; }
  if (await brainTaskWrite(null, fields) === null && brainQuick.value === value) brainQuick.value = '';
}

async function brainSubmitEditor() {
  if (!brainEditor.open || brainEditorForm.inert) return;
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
}

export function registerTasks(): void {
  viewCommands.register('wb-side-close', 'Close the sidebar', () => toggleSide(false));
  viewCommands.register('wb-pane-reset', 'Side pane: reset width', () => setPaneW(PANE_W, true));
  viewCommands.register('wb-tree-reset-width', 'Folder tree: reset width', () => setTreeW(TREE_W, true));
  viewCommands.register('wb-workspace-leave', 'Workspace: step out', wsLeave);
  $('#side-close')!.onclick = () => runCommand('wb-side-close');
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
    name: 'open_file', description: 'Open a file on this host as an Edwin page card on the canvas, or focus its existing card. Use an absolute path or ~/ for the home directory. An optional line moves point to that line (from 1). Answers the file and line.',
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
}
