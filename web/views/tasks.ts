import { boardScope, dirty } from '../board/persistence';
import { AGENT_TOOLS, findNode, str } from '../board/tools';
import { viewCenterWorld } from '../canvas/nodes';
import { pdfFromPath, pdfText } from '../cards/pdf';
import { $, $$, clamp, el, randomId } from '../core/dom';
import { live, pathOf, S } from '../core/state';
import { toast } from '../core/toast';
import { frDown, frFileOpen, frWhenWritable } from '../pages/edwin';
import { freeSpot } from '../pages/links';
import { pagePoint, pageState } from '../pages/text-doc';
import { brainClient, BrainHttpError, closed as brainTaskClosed, list, stateOf, word, type Filter as BrainFilter, type Row } from './brain';
import type { ViewContext } from './registry';
import { runCommand, viewCommands } from '../shell/view-commands';
import { meshRender, meshViewer } from './agents';
import { graphDraw } from './graph';
import { VIEW } from './visit';
import { validAgendaDate, validAgendaRange, validBrainTag, validTaskSource } from './targets';

// ------------------------------------------------------------------ brain tasks: server snapshots, never a browser-side writer or cache
let brain: ViewContext['brain'];
let brainMount: AbortSignal;
let brainDevice: ViewContext['state'];
let brainScope: string | null = null;
let taskOpenSequence = 0;
type BrainArrangement = 'columns' | 'week' | 'open-tasks-by-state';
type BrainLocation = { arrangement: BrainArrangement; from: string | null; days: number };
type BrainGroup = { id: string; title: string; days: { date?: string; tasks: BrainTask[] }[] };
type BrainTask = Row & { why?: string };
/* What the form or a key changes: fields of the record, and tags that come or go. */
type BrainFields = { title?: string; text?: string; state?: string; priority?: string | null; due?: string | null; scheduled?: string | null; add?: string[]; remove?: string[] };
type BrainRow = { key: string; group: string; date?: string; task: BrainTask; card: HTMLElement };
type BrainSource = ({ path: string; pos: number } | { page: string; pos: number }) & { board: string };
type BrainDraft = { board: string; parked: boolean; base: BrainTask | null; source: BrainSource | null; body: string; initialBody: string; start: string; quick: string };
const BRAIN_SOURCE_FOOTER = '\n\nWorkbench source: ';
let brainDraft: BrainDraft | null = null;
/* The new task that was sent last and not known to be there: the same one again goes with the same ID, so it is made once. */
let brainSent: { id: string; body: string } | null = null;
let brainDetailSource: BrainSource | null = null;
const BRAIN_KEYWORDS = ['TODO', 'NEXT', 'WAITING', 'HOLD', 'SOMEDAY', 'DONE', 'CANCELLED'];
const BRAIN_COLUMN: Record<string, string> = { TODO: 'TODO', SOMEDAY: 'TODO', LATER: 'TODO', NEXT: 'NEXT', DOING: 'NEXT', NOW: 'NEXT', WAITING: 'WAITING', HOLD: 'WAITING', DONE: 'DONE', CANCELLED: 'DONE' };
const BRAIN_GROUPS = { TODO: 'To do', NEXT: 'Next', WAITING: 'Waiting', DONE: 'Done' };
const BRAIN_STEP = Object.keys(BRAIN_GROUPS).map(k => k.toLowerCase());
const BRAIN_DEFAULT_DAYS = 7;
const BRAIN_ARRANGEMENTS = { columns: 'columns', week: 'agenda', 'open-tasks-by-state': 'open-tasks-by-state' } as const;
const brainEmptyFilter = (): BrainFilter => ({ q: '', tag: '', state: '' });
const brainToday = () => new Date().toISOString().slice(0, 10);
const agendaDate = (from: string, offset: number) => new Date(Date.parse(from) + offset * 86400000).toISOString().slice(0, 10);
const brainState = (task: BrainTask) => stateOf(task).toUpperCase();
const brainColumn = (task: BrainTask) => brainTaskClosed(task) ? 'DONE' : BRAIN_COLUMN[brainState(task)] || 'TODO';
/* A reference that the brain command takes too: the number an older issue has, or the end of its ID. */
const brainRef = (task: BrainTask) => list(task.body.names).find(name => name.startsWith('task:')) ?? task.id.slice(-8);
const BT = {
  location: { arrangement: 'columns', from: null, days: BRAIN_DEFAULT_DAYS } as BrainLocation,
  get arrangement() { return this.location.arrangement; },
  day: null as string | null, rowKey: null as string | null, taskId: null as string | null,
  revealPosition: false,
  availability: 'checking' as 'checking' | 'online' | 'offline' | 'unconfigured',
  error: '', filter: brainEmptyFilter(), today: brainToday(), groups: [] as BrainGroup[],
  selected: null as BrainRow | null, rows: [] as BrainRow[], detail: null as string | null,
  feedback: new Map<string, string>(), message: '', writing: false,
  feed: null as EventSource | null, feedDown: false, timer: 0,
  readGeneration: 0,
  refreshing: null as Promise<void> | null, queued: null as Promise<void> | null,
};
const brainPane = $('#tk-brain')!, brainQuick = $<HTMLInputElement>('#tk-brain-quick')!;
const brainDetail = $<HTMLDialogElement>('#tk-brain-detail')!, brainEditor = $<HTMLDialogElement>('#tk-brain-editor')!, brainFilter = $<HTMLDialogElement>('#tk-brain-filter')!;
const brainEditorForm = $<HTMLFormElement>('form', brainEditor)!, brainFilterForm = $<HTMLFormElement>('form', brainFilter)!;
const brainField = (f: HTMLFormElement, name: string) => f.elements.namedItem(name) as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;
const brainPriority = $<HTMLSelectElement>('[name="priority"]', brainEditorForm)!;
const brainAgendaNav = $('#tk-agenda-nav')!, brainAgendaTitle = $('#tk-agenda-title')!;
const brainAgendaFrom = () => BT.location.from ?? BT.today;

function brainSavePosition() {
  const { location, day, rowKey, taskId } = BT;
  brainDevice.write({ ...location, day, rowKey, taskId });
}

function brainRestorePosition() {
  if (brainScope === boardScope) return;
  brainScope = boardScope;
  const saved = brainDevice.read();
  const arrangement = saved?.arrangement === 'week' || saved?.arrangement === 'open-tasks-by-state' ? saved.arrangement : 'columns';
  let from = validAgendaDate(saved?.from) ? saved.from : null;
  const start = from ?? brainToday();
  const days = typeof saved?.days === 'number' && validAgendaRange(start, saved.days) ? saved.days : BRAIN_DEFAULT_DAYS;
  if (!validAgendaRange(start, days)) from = null;
  BT.location = { arrangement, from, days };
  BT.day = validAgendaDate(saved?.day) ? saved.day : null;
  BT.taskId = typeof saved?.taskId === 'string' ? saved.taskId : null;
  BT.rowKey = typeof saved?.rowKey === 'string' ? saved.rowKey : null;
  BT.filter = brainEmptyFilter();
}
function brainColumns(tasks: BrainTask[]): BrainGroup[] {
  const groups = Object.entries(BRAIN_GROUPS).map(([id, title]) => ({ id, title, days: [{ tasks: [] as BrainTask[] }] }));
  for (const task of tasks) {
    groups[BRAIN_STEP.indexOf(brainColumn(task).toLowerCase())].days[0].tasks.push(task);
  }
  return groups;
}

async function brainGroups({ arrangement, from, days }: BrainLocation, filter: BrainFilter, today: string): Promise<BrainGroup[]> {
  if (arrangement === 'columns') return brainColumns(await brain.issues(filter));
  if (arrangement === 'open-tasks-by-state') {
    const states = new Map<string, BrainTask[]>();
    for (const task of await brain.issues(filter)) {
      if (brainTaskClosed(task)) continue;
      const state = brainState(task);
      const group = states.get(state);
      if (group) group.push(task); else states.set(state, [task]);
    }
    const order = (state: string) => {
      const index = BRAIN_KEYWORDS.indexOf(state);
      return index < 0 ? BRAIN_KEYWORDS.length : index;
    };
    const groups = [...states].sort(([a], [b]) => order(a) - order(b) || a.localeCompare(b))
      .map(([id, tasks]) => ({ id, title: id, days: [{ tasks }] }));
    return groups.length ? groups : [{ id: 'open', title: 'Open tasks', days: [] }];
  }
  const start = from ?? today, agenda = await brain.agenda(start, days, filter);
  const coming = Array.from({ length: days - 1 }, (_, index) => {
    const date = agendaDate(start, index + 1);
    return { date, tasks: agenda.dated[date] ?? [] };
  });
  return [
    { id: 'overdue', title: 'Overdue', days: [{ tasks: agenda.overdue }] },
    { id: 'today', title: start === today ? 'Today' : 'Start day', days: [{ date: start, tasks: agenda.dated[start] ?? [] }] },
    { id: 'coming', title: 'Coming days', days: coming },
    { id: 'next', title: 'Next actions', days: [{ tasks: agenda.next }] },
  ];
}
function brainTasksShowing() { return BT.availability === 'online'; }
function brainTasksChrome() {
  const show = brainTasksShowing();
  brainPane.setAttribute('aria-busy', String(BT.writing));
  $('#tk-arrangements')!.hidden = !show; brainPane.hidden = !show; $('#tk-brain-tools')!.hidden = !show;
  $('#tk-retry')!.hidden = show || BT.availability === 'checking';
  $('#tk-brain-keys')!.hidden = !show;
  for (const b of $$<HTMLButtonElement>('[data-task-view]')) {
    b.setAttribute('aria-pressed', String(b.dataset.taskView === BRAIN_ARRANGEMENTS[BT.arrangement]));
  }
  const week = show && BT.arrangement === 'week';
  brainAgendaNav.hidden = !week;
  if (week) {
    const from = brainAgendaFrom();
    brainAgendaTitle.textContent = `Agenda for ${BT.location.days} ${BT.location.days === 1 ? 'day' : 'days'} from ${from}`;
  }
  $('#tk-status')!.textContent = BT.availability === 'checking' ? 'Checking second-brain…'
    : BT.availability === 'unconfigured' ? 'second-brain is not configured.'
    : BT.availability === 'offline' ? `second-brain is unavailable. ${BT.error}`.trim()
    : BT.writing ? 'Saving task…'
    : BT.error || (show && !BT.groups.length ? 'Loading second-brain tasks…' : [
      BT.feedDown ? 'second-brain change feed unavailable. Refreshing periodically.' : '',
    ].filter(Boolean).join(' '));
  $('#tk-brain-filters')!.textContent = [BT.filter.q, BT.filter.tag && `tag: ${BT.filter.tag}`, BT.filter.state && `state: ${BT.filter.state}`].filter(Boolean).join(' · ');
  const message = $('#tk-brain-message')!;
  message.textContent = BT.message; message.hidden = !BT.message;
}
function brainClearSnapshot() {
  // Neither an old answer nor its queued refresh belongs to the new snapshot.
  ++BT.readGeneration;
  BT.refreshing = BT.queued = null;
  BT.groups = []; BT.rows = []; BT.selected = null;
  const hadFocus = brainPane.contains(document.activeElement);
  brainPane.replaceChildren();
  if (brainDetail.open) brainDetail.close();
  if (hadFocus && VIEW === 'tasks') $('#v-tasks')!.focus({ preventScroll: true });
}

async function brainTasksArrange(arrangement: BrainArrangement, snapshot?: BrainTask[], from = BT.location.from, days = BT.location.days) {
  const old = BT.location;
  if (!snapshot && old.arrangement === arrangement && old.from === from && old.days === days) {
    await (BT.queued || BT.refreshing || brainTasksRefresh());
    return;
  }
  if (old.from !== from || old.days !== days) BT.day = BT.rowKey = BT.taskId = null;
  BT.location = { arrangement, from, days };
  BT.today = brainToday();
  if (arrangement === 'week') brainResolveDay();
  brainSavePosition();
  brainClearSnapshot();
  BT.error = '';
  if (snapshot) {
    BT.filter = brainEmptyFilter();
    brainApplySnapshot(brainColumns(snapshot), BT.today, '', 'online');
    return;
  }
  brainTasksChrome();
  await brainTasksRefresh();
}

async function openTaskAgenda(t: JsonObject): Promise<void> {
  const sequence = taskOpenSequence;
  if (brainFilter.open) brainFilter.close();
  await brainTasksArrange(t.arrangement as BrainArrangement, undefined, (t.from as string | undefined) ?? null, (t.days as number | undefined) ?? BRAIN_DEFAULT_DAYS);
  if (sequence !== taskOpenSequence || VIEW !== 'tasks') return;
  if (!brainTasksShowing() || BT.error) throw new Error($('#tk-status')!.textContent || 'second-brain is unavailable.');
}
export function brainTasksStart(targeted = false) {
  brainRestorePosition();
  BT.revealPosition = !targeted && !!(BT.rowKey || BT.day);
  BT.today = brainToday(); BT.error = '';
  BT.availability = 'checking';
  brainTasksChrome();
  if (!targeted) void brainTasksRefresh();
  // A task newly hidden from this key disappears without a feed event; also recheck the UTC agenda date.
  BT.timer = window.setInterval(() => void brainTasksRefresh(), 60000);
  if (!hasTaskDraft()) brainDraft = null;
  else if (brainDraft?.parked) {
    brainDraft.parked = false;
    brainEditor.showModal();
  }
}
export function brainTasksStop() {
  ++taskOpenSequence;
  BT.feed?.close(); BT.feed = null; clearInterval(BT.timer); BT.feedDown = false;
  brainClearSnapshot();
  if (brainDraft && brainEditor.open && taskFormUnsaved()) brainDraft.parked = true;
  for (const d of [brainDetail, brainEditor, brainFilter]) if (d.open) d.close();
  if (!brainDraft?.parked) { brainDraft = null; brainEditorForm.inert = false; }
}
function brainTasksFeed() {
  if (BT.availability === 'unconfigured') { BT.feed?.close(); BT.feed = null; return; }
  if (BT.feed && BT.feed.readyState !== EventSource.CLOSED) return;
  const feed = BT.feed = brain.follow((up, change) => {
    // A task that lost its tag is known by its ID.
    if (BT.feed !== feed || change && !change.tags.includes('issue') && !BT.rows.some(row => change.ids.includes(row.task.id))) return;
    const refresh = up || !BT.feedDown;
    BT.feedDown = !up; brainTasksChrome();
    if (refresh) void brainTasksRefresh();
  });
}
export function brainTasksRefresh(): Promise<void> | null {
  if (VIEW !== 'tasks' || brainMount.aborted) return null;
  const generation = BT.readGeneration;
  if (!BT.refreshing) return BT.refreshing = brainTasksRead(generation).finally(() => {
    if (generation === BT.readGeneration) BT.refreshing = null;
  });
  // One trailing snapshot if changes arrived during the current read.
  return BT.queued ??= BT.refreshing.then(async () => {
    if (generation !== BT.readGeneration) return;
    BT.queued = null; await brainTasksRefresh();
  });
}
async function brainTasksRead(generation: number) {
  const mount = brainMount, { location, filter } = BT, today = brainToday();
  let groups: BrainGroup[] = [], error = '', availability: typeof BT.availability = 'online';
  try { groups = await brainGroups(location, filter, today); }
  catch (e) {
    if (e instanceof BrainHttpError && e.code === 'brain_not_configured') availability = 'unconfigured';
    else if (e instanceof BrainHttpError && e.status === 400) error = e.message;
    else { availability = 'offline'; if (e instanceof BrainHttpError && e.code !== 'brain_unavailable') error = e.message; }
  }
  if (mount.aborted || VIEW !== 'tasks' || generation !== BT.readGeneration) return;
  brainApplySnapshot(groups, today, error, availability);
}

function brainApplySnapshot(groups: BrainGroup[], today: string, error: string, availability: typeof BT.availability) {
  Object.assign(BT, { groups, today, error, availability });
  brainTasksChrome();
  if (brainTasksShowing()) brainTasksRender();
  else {
    brainPane.replaceChildren(); BT.rows = []; BT.selected = null;
    if (brainDetail.open) brainDetail.close();
  }
  brainTasksFeed();
}
function brainTaskMeta(t: BrainTask, isOverdue = false): [string, string?][] {
  const [priority, scheduled, due] = ['priority', 'scheduled', 'due'].map(field => word(t.body[field]));
  const before = BT.arrangement === 'week' ? brainAgendaFrom() : BT.today;
  const overdue = (date: string) => !brainTaskClosed(t) && date.slice(0, 10) < before;
  const date = (label: string, value: string, over: boolean): [string, string?] => [label + ' ' + value + (over ? ' · overdue' : ''), over ? 'over' : ''];
  const parts: [string, string?][] = [[brainState(t)]];
  if (priority) parts.push(['#' + priority, 'prio']);
  if (scheduled) parts.push(date('Scheduled', scheduled, !due && overdue(scheduled)));
  if (due) parts.push(date('Deadline', due, overdue(due)));
  if (isOverdue) {
    const reason = t.why === 'due+scheduled' ? 'due and scheduled' : t.why ?? (due ? 'due' : scheduled ? 'scheduled' : '');
    parts.push([reason ? `Overdue: ${reason}` : 'Overdue', 'over']);
  } else if (t.why) parts.push([t.why === 'due+scheduled' ? 'Due and scheduled' : t.why === 'due' ? 'Due' : t.why === 'scheduled' ? 'Scheduled' : t.why]);
  const tags = t.tags.filter(tag => tag !== 'issue'), waits = word(t.body.waiting_on);
  if (tags.length) parts.push([tags.map(tag => '#' + tag).join(' ')]);
  if (waits) parts.push(['Waits for: ' + waits]);
  parts.push(['By: ' + (t.made_by || 'not reported')]);
  return parts;
}
function brainResolveDay() {
  const start = brainAgendaFrom();
  if (!BT.day || BT.day < start || BT.day > agendaDate(start, BT.location.days - 1)) BT.day = start;
}

function brainDayButton(date: string | null) {
  return date === null ? null : $<HTMLButtonElement>(`.tk-agenda-day button[data-date="${CSS.escape(date)}"]`, brainPane);
}

function brainTasksRender() {
  const active = document.activeElement;
  const focus = active?.closest<HTMLElement>('#tk-brain .tk-card')?.dataset.key;
  const dayFocus = active?.closest<HTMLElement>('#tk-brain .tk-agenda-day button')?.dataset.date;
  if (BT.arrangement === 'week') brainResolveDay();
  const rows: BrainRow[] = [];
  const cols = BT.groups.map(({ id, title, days }) => {
    const column = el('section', 'tk-col'); column.dataset.col = id;
    const h = el('h3', '', title), cards = el('div', 'tk-cards');
    h.append(el('span', 'tk-n', days.reduce((n, day) => n + day.tasks.length, 0)));
    column.append(h, cards);
    for (const { date, tasks } of days) {
      if (date) {
        const day = el('h4', 'tk-agenda-day'), button = el('button');
        const label = el('time', null, date);
        label.dateTime = date; button.type = 'button'; button.dataset.date = date;
        if (date === BT.today) button.setAttribute('aria-current', 'date');
        button.onclick = () => runCommand('wb-tasks-select-day', date);
        button.append(label); day.append(button); cards.append(day);
        if (!tasks.length) cards.append(el('p', 'tk-agenda-empty muted small', 'No tasks.'));
      }
      for (const task of tasks) {
        const key = `${id}:${date || ''}:${task.id}`;
        const card = el('div', 'tk-card' + (brainTaskClosed(task) ? ' done' : ''));
        const row = { key, group: id, date, task, card }; rows.push(row);
        card.dataset.key = key; card.dataset.taskId = task.id; card.tabIndex = -1;
        const meta = el('div', 'tk-meta');
        meta.append(...brainTaskMeta(task, id === 'overdue').map(([text, cls]) => el('span', cls, text)));
        const open = el('button', 'tk-ref', brainRef(task)); open.type = 'button'; open.title = 'Open task';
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
  const selected = rows.find(row => row.key === BT.rowKey) ||
    (BT.taskId ? rows.find(row => row.task.id === BT.taskId && row.date === BT.day) || rows.find(row => row.task.id === BT.taskId) : undefined);
  BT.selected = selected ?? null;
  if (selected?.date) BT.day = selected.date;
  brainPane.replaceChildren(...cols);
  brainMarkSelection();
  if (BT.revealPosition) {
    BT.revealPosition = false;
    if (!brainEditor.open) (selected?.card ?? brainDayButton(BT.day))?.scrollIntoView({ block: 'nearest' });
  }
  if (focus || dayFocus) {
    const target = rows.find(row => row.key === focus)?.card ??
      (dayFocus ? brainDayButton(dayFocus) : selected?.card) ?? brainDayButton(BT.day) ?? $('#v-tasks')!;
    target.focus({ preventScroll: true });
  }
  if (brainDetail.open) {
    const row = BT.selected?.task.id === BT.detail ? BT.selected : rows.find(r => r.task.id === BT.detail);
    if (row) brainTaskDetail(row.task, row.group === 'overdue'); else brainDetail.close();
  }
}
function brainMarkSelection() {
  BT.selected?.card.classList.add('on');
  for (const button of brainPane.querySelectorAll<HTMLButtonElement>('.tk-agenda-day button')) {
    button.setAttribute('aria-pressed', String(button.dataset.date === BT.day));
  }
}

function brainTaskSelect(row: BrainRow | null, day = row?.date ?? BT.day) {
  const key = row?.key ?? null, id = row?.task.id ?? null;
  const changed = BT.rowKey !== key || BT.taskId !== id || BT.day !== day;
  BT.selected?.card.classList.remove('on');
  BT.selected = row; BT.rowKey = key; BT.taskId = id; BT.day = day;
  brainMarkSelection();
  if (changed) brainSavePosition();
}
function brainSource(t: JsonObject, board: string): BrainSource {
  const pos = t.pos as number;
  return typeof t.path === 'string' ? { path: t.path, pos, board } : { page: t.page as string, pos, board };
}
function brainTaskBody(body: string): { body: string; source: BrainSource | null } {
  const footer = body.lastIndexOf(BRAIN_SOURCE_FOOTER);
  if (footer !== -1) {
    const text = body.slice(footer + BRAIN_SOURCE_FOOTER.length);
    if (!/[\r\n]/.test(text)) {
      let data: JsonObject | null = null;
      try { data = JSON.parse(text); } catch { /* A non-source footer is ordinary prose. */ }
      if (data && typeof data === 'object' && !Array.isArray(data) && Object.keys(data).length === 3 &&
          typeof data.board === 'string' && data.board && validTaskSource(data)) {
        return { body: body.slice(0, footer), source: brainSource(data, data.board) };
      }
    }
  }
  return { body, source: null };
}
function brainShowSource(dialog: HTMLDialogElement, source: BrainSource | null) {
  const row = $('.tk-source', dialog)!;
  row.hidden = !source;
  if (!source) return;
  const button = $('button', row)!, unavailable = $('.tk-source-unavailable', row)!;
  const here = source.board === boardScope;
  button.hidden = !here;
  unavailable.hidden = here;
  const caption = `${'path' in source ? 'File ' + source.path : 'Board page ' + source.page} · position ${source.pos}`;
  $('bdi', here ? button : unavailable)!.textContent = caption;
  if (here) button.setAttribute('aria-label', 'Open source: ' + caption);
}
function brainActiveSource() {
  const source = brainEditor.open ? (brainEditorForm.inert ? null : brainDraft?.source) : (brainDetail.open ? brainDetailSource : null);
  return source?.board === boardScope ? source : null;
}
function brainReturnToSource(open: ViewContext['open']) {
  const source = brainActiveSource();
  if (!source) return;
  const target: JsonObject = 'path' in source ? { kind: 'file', path: source.path, pos: source.pos } : { kind: 'page', id: source.page, pos: source.pos };
  // The view switch and its leave hook run before the destination resolves.
  const draft = brainEditor.open && brainDraft;
  if (draft) draft.parked = true;
  const visit = open('editor-layout', target);
  if (draft && brainEditor.open) draft.parked = false;
  return visit.catch(() => {}); // The navigator already reports an unavailable destination.
}
function brainTaskDetail(t: BrainTask, overdue = BT.selected?.task.id === t.id && BT.selected.group === 'overdue') {
  $('#tk-brain-detail-title')!.textContent = t.title;
  $('.tk-detail-meta', brainDetail)!.textContent = [brainRef(t), ...brainTaskMeta(t, overdue).map(([text]) => text)].join(' · ');
  const { body, source } = brainTaskBody(word(t.body.text));
  $('.tk-body', brainDetail)!.textContent = body || '(No body)';
  brainDetailSource = source;
  brainShowSource(brainDetail, source);
  $('#tk-brain-edit')!.hidden = BT.writing;
}
function brainTaskOpen(t: BrainTask) {
  BT.detail = t.id; brainTaskDetail(t); if (!brainDetail.open) brainDetail.showModal();
}
const brainFormText = () => JSON.stringify([...new FormData(brainEditorForm)]);
/* The form holds something that is saved nowhere, or a save of it is under way. */
export const taskFormUnsaved = () => !!brainDraft && (brainEditor.open || brainDraft.parked)
  && (brainEditorForm.inert || brainFormText() !== brainDraft.start);
function hasTaskDraft(): boolean {
  return brainEditor.open || (brainDraft?.parked === true && brainDraft.board === boardScope);
}

function requireFreeTaskEditor() {
  if (hasTaskDraft() || BT.writing) throw new Error('Save or close the task editor first.');
}

// Resolve the full ID against all tasks, which are shown with it, before changing view, filter, selection, focus or open detail.
export function prepareTaskTarget(t: JsonObject, signal: AbortSignal) {
  requireFreeTaskEditor();
  if (t.kind !== 'brain') return;
  return resolveTaskId((t.id as string).toLowerCase(), signal);
}

async function resolveTaskId(id: string, signal: AbortSignal) {
  let snapshot: BrainTask[];
  try { snapshot = await brain.issues(brainEmptyFilter(), signal); }
  catch (e) {
    if (e instanceof BrainHttpError && e.code === 'brain_not_configured') throw new Error('second-brain is not configured.');
    throw new Error('second-brain is unavailable.' + (e instanceof BrainHttpError ? ' ' + e.message : ''));
  }
  const task = snapshot.find(t => t.id === id);
  if (!task) throw new Error('No visible second-brain task with id ' + id);
  requireFreeTaskEditor(); // A draft may have opened during the lookup.
  return async () => {
    requireFreeTaskEditor();
    const sequence = ++taskOpenSequence;
    let row = BT.rows.find(r => r.task.id === task.id && r.task.base === task.base);
    if (!row || !brainTasksShowing()) {
      // Present the verified snapshot even if a filter or date range hid the task.
      await brainTasksArrange('columns', snapshot);
      if (sequence !== taskOpenSequence || VIEW !== 'tasks') return;
      row = BT.rows.find(r => r.task.id === task.id);
    }
    if (!row) throw new Error('No visible second-brain task with id ' + id);
    if (brainFilter.open) brainFilter.close();
    brainTaskSelect(row);
    $('.tk-card.on', brainPane)?.scrollIntoView({ block: 'nearest' });
    brainTaskOpen(task);
  };
}

export async function openTaskTarget(t: JsonObject): Promise<void> {
  requireFreeTaskEditor();
  const sequence = ++taskOpenSequence;
  if (t.kind === 'agenda') return openTaskAgenda(t);
  if (t.kind !== 'task-capture') throw new Error('Expected a task capture or agenda target');
  if (!boardScope) throw new Error('This board has no source identity.');
  // Snapshot validated data, not a caller-owned list, across the availability read.
  const capture = { body: t.text as string, source: brainSource(t, boardScope), tags: (t.tags as string[] | undefined)?.join(' ') ?? '' };
  await (BT.queued || BT.refreshing || brainTasksRefresh());
  if (sequence !== taskOpenSequence || VIEW !== 'tasks') return;
  requireFreeTaskEditor();
  if (!brainTasksShowing()) throw new Error($('#tk-status')!.textContent || 'second-brain is unavailable.');
  brainTaskEdit(null, '', '', capture);
}
function brainFormMessage(message: string) {
  const p = $('.tk-form-message', brainEditor)!; p.textContent = message; p.hidden = !message;
}
function brainTaskEdit(t: BrainTask | null, quick = '', hint = '', capture?: { body: string; source: BrainSource; tags: string }) {
  if (brainEditor.open || !brainTasksShowing()) return;
  if (brainFilter.open) brainFilter.close();
  if (brainDetail.open) brainDetail.close();
  $('#tk-brain-editor-title')!.textContent = t ? `Edit ${brainRef(t)}` : 'New second-brain task';
  const priority = word(t?.body.priority);
  const state = t ? stateOf(t) : 'todo';
  for (const [select, value] of [[brainPriority, priority], [brainField(brainEditorForm, 'state') as HTMLSelectElement, state]] as const) {
    select.querySelector('[data-stored]')?.remove();
    if ([...select.options].some(option => option.value === value)) continue;
    const option = new Option(value, value);
    option.dataset.stored = '';
    select.add(option);
  }
  const { body, source } = capture ?? brainTaskBody(word(t?.body.text));
  const values = { title: t?.title ?? quick.trim(), body, state, priority, scheduled: word(t?.body.scheduled), due: word(t?.body.due), add_tags: capture?.tags ?? '', remove_tags: '' };
  for (const [key, value] of Object.entries(values)) brainField(brainEditorForm, key).value = value;
  // Text that came with the form, from quick capture or a selection, is as unsaved as typed text.
  brainDraft = { board: boardScope, parked: false, base: t, source, body, initialBody: brainField(brainEditorForm, 'body').value, start: capture || quick ? '' : brainFormText(), quick };
  brainEditorForm.inert = false;
  brainShowSource(brainEditor, source);
  $('#tk-edit-tags-label')!.textContent = t ? 'Add tags' : 'Tags';
  $('#tk-brain-remove-tags')!.hidden = !t;
  brainFormMessage(hint);
  brainEditor.showModal();
}
async function brainTaskWrite(t: BrainTask | null, fields: BrainFields): Promise<string | null> {
  if (BT.writing) return 'A second-brain save is already in progress.';
  if (!brainTasksShowing()) return 'second-brain is unavailable. Nothing was sent.';
  BT.writing = true; BT.message = '';
  if (t) BT.feedback.delete(t.id);
  brainTasksChrome();
  let failure: string | null = null;
  try {
    const { add = [], remove = [], ...set } = fields, body: JsonObject = set;
    const ends = ['done', 'cancelled'].includes(fields.state!);
    if (fields.state && ends !== !!t?.body.resolved) body.resolved = ends ? new Date().toISOString() : null;
    if (add.length || remove.length || !t) body.tags = [...new Set([...(t ? list(t.body.tags) : ['issue']), ...add])].filter(tag => !remove.includes(tag));
    if (t) await brain.save({ ref: t.id, base: t.base, set: body });
    else {
      const said = JSON.stringify(body);
      if (brainSent?.body !== said) brainSent = { id: randomId().replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-'), body: said };
      const { id } = await brain.save({ id: brainSent.id, body });
      brainSent = null;
      toast(`Added ${id.slice(-8)}.`);
    }
  } catch (e) {
    failure = e instanceof BrainHttpError ? e.message : 'Could not reach second-brain. Check the current task before trying again.';
    BT.message = failure;
    if (t) BT.feedback.set(t.id, failure);
  } finally {
    // Never move or rewrite a card from a draft. A refusal or ambiguous network failure can all differ from it.
    await brainTasksRefresh();
    BT.writing = false;
    if (VIEW === 'tasks' && !brainMount.aborted) brainTasksChrome();
  }
  return failure;
}
function brainTaskCycle(t: BrainTask, back: boolean) {
  const i = BRAIN_STEP.indexOf(brainColumn(t).toLowerCase());
  void brainTaskWrite(t, { state: BRAIN_STEP[(i + (back ? 3 : 1)) % 4] });
}
function brainOpenFilter() {
  for (const [key, value] of Object.entries(BT.filter)) brainField(brainFilterForm, key).value = value;
  brainFilter.showModal();
}
function brainApplyFilter(filter: BrainFilter) {
  ++taskOpenSequence;
  BT.filter = filter; BT.error = ''; brainFilter.close(); brainClearSnapshot(); brainTasksChrome(); void brainTasksRefresh();
}
function brainMove(delta: number) {
  const { selected, rows, day } = BT;
  let row: BrainRow | undefined;
  if (selected) row = rows[clamp(rows.indexOf(selected) + delta, 0, rows.length - 1)];
  else if (BT.arrangement === 'week' && day) {
    row = delta > 0
      ? rows.find(row => row.date ? row.date >= day : row.group === 'next')
      : rows.findLast(row => row.date ? row.date <= day : row.group === 'overdue');
  } else row = rows[0];
  if (!row) return;
  brainTaskSelect(row);
  row.card.focus({ preventScroll: true }); row.card.scrollIntoView({ block: 'nearest' });
}

function brainSelectDay(date: string) {
  const button = brainDayButton(date);
  if (!button) return;
  brainTaskSelect(null, date);
  button.focus({ preventScroll: true }); button.scrollIntoView({ block: 'nearest' });
}

function brainMoveDay(delta: number) {
  if (BT.arrangement !== 'week' || !BT.day) return;
  const start = brainAgendaFrom(), offset = (Date.parse(BT.day) - Date.parse(start)) / 86400000;
  const next = clamp(offset + delta, 0, BT.location.days - 1);
  if (next !== offset) brainSelectDay(agendaDate(start, next));
}
function brainSelected(action: (task: BrainTask) => void, id?: string) {
  const task = id === undefined ? BT.selected?.task : BT.rows.find(row => row.task.id === id)?.task;
  if (task) action(task); else toast('Pick a task first.');
}
function registerBrainCommands({ commands, open }: ViewContext) {
  const available = brainTasksShowing;
  const command = (id: string, doc: string, fn: () => void | Promise<void>, ...keys: string[]) => {
    const name = `wb-tasks-${id}` as const;
    commands.register(name, doc, () => { if (available()) return fn(); }, undefined, available, 'tasks');
    for (const key of keys) commands.bind('tasks', key, name);
  };
  commands.register('wb-tasks-refresh', 'Tasks: refresh second-brain tasks', () => { void brainTasksRefresh(); }, undefined, undefined, 'tasks');
  commands.bind('tasks', 'r', 'wb-tasks-refresh');
  const arrange = (arrangement: BrainArrangement) => { ++taskOpenSequence; return brainTasksArrange(arrangement); };
  command('arrange', 'Tasks: switch between Columns and Agenda', () => arrange(BT.arrangement === 'columns' ? 'week' : 'columns'), 'a');
  command('columns', 'Tasks: show Columns', () => arrange('columns'));
  command('agenda', 'Tasks: show Agenda', () => arrange('week'));
  command('open-tasks-by-state', 'Tasks: show Open tasks by state', () => arrange('open-tasks-by-state'), 'o');
  command('next', 'Tasks: select the next task', () => brainMove(1), 'j', '<down>');
  command('previous', 'Tasks: select the previous task', () => brainMove(-1), 'k', '<up>');
  command('next-day', 'Tasks: select the next agenda day', () => brainMoveDay(1), '<right>');
  command('previous-day', 'Tasks: select the previous agenda day', () => brainMoveDay(-1), '<left>');
  command('agenda-today', 'Tasks: return the agenda to today', () => {
    if (BT.arrangement !== 'week') return;
    ++taskOpenSequence;
    if (BT.location.from === null) brainSelectDay(brainAgendaFrom());
    else return brainTasksArrange('week', undefined, null);
  }, '.');
  commands.register('wb-tasks-select-day', 'Tasks: select an agenda day by date', brainSelectDay, { string: 'Agenda date (YYYY-MM-DD): ' }, () => available() && BT.arrangement === 'week', 'tasks');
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
  // An open draft still owns its submit action when second-brain goes offline. The
  // save routine reports that nothing was sent, rather than swallowing Save.
  commands.register('wb-tasks-save', 'Tasks: save the task form', brainSubmitEditor, undefined, () => brainEditor.open, 'tasks');
  commands.register('wb-tasks-open-source', 'Tasks: open the task’s source in Editor layout', () => brainReturnToSource(open), undefined, brainActiveSource, 'tasks');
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
    if (token[0] === '#' && validBrainTag(tag)) { tags.push(tag); continue; }
    const m = /^(due|scheduled):(\d{4}-\d{2}-\d{2})$/.exec(token);
    if (!m) return null;
    const field = m[1] as 'due' | 'scheduled', day = m[2], date = new Date(day);
    if (field in fields || day.startsWith('0000') || !Number.isFinite(+date) || date.toISOString().slice(0, 10) !== day) return null;
    fields[field] = day;
  }
  if (tags.length) fields.add = tags;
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
}

export function mountTasks(context: ViewContext): void {
  brain = context.brain;
  const { signal } = context;
  brainMount = signal;
  brainDevice = context.state;
  brainScope = null;
  registerBrainCommands(context);
  for (const button of $$('#v-tasks .tk-source button')) button.addEventListener('click', () => runCommand('wb-tasks-open-source'), { signal });
  brainEditor.addEventListener('close', () => {
    if (VIEW !== 'tasks' || brainEditor.open) return;
    brainDraft = null;
    brainEditorForm.inert = false;
  }, { signal });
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
  for (const arrangement of Object.values(BRAIN_ARRANGEMENTS)) {
    $(`[data-task-view="${arrangement}"]`)!.addEventListener('click', () => runCommand(`wb-tasks-${arrangement}`), { signal });
  }
  $('#tk-agenda-today')!.addEventListener('click', () => runCommand('wb-tasks-agenda-today'), { signal });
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
  if (!text) return;
  if (BT.writing) { toast('The save before this one is still under way. Try again in a moment.'); return; }
  const fields = brainQuickFields(text);
  if (!fields) { brainTaskEdit(null, value, 'Could not read the capture suffix. Use the date and tag fields.'); return; }
  if (await brainTaskWrite(null, fields) === null && brainQuick.value === value) brainQuick.value = '';
}

async function brainSubmitEditor() {
  const draft = brainDraft;
  if (!draft || !brainEditor.open || brainEditorForm.inert) return;
  const t = draft.base, value = (key: string) => brainField(brainEditorForm, key).value;
  const fields: BrainFields = {}, title = value('title'), body = value('body'), state = value('state');
  if (!title.trim()) { brainFormMessage('Title is required.'); return; }
  if (!t || title !== t.title) fields.title = title.trim();
  if (!t || body !== draft.initialBody) {
    const text = body === draft.initialBody ? draft.body : body;
    if (draft.source) fields.text = text + BRAIN_SOURCE_FOOTER + JSON.stringify(draft.source);
    else if (t || text) fields.text = text;
  }
  if (!t || state !== stateOf(t)) fields.state = state;
  const priority = brainPriority.value;
  if (priority !== word(t?.body.priority)) fields.priority = priority || null;
  for (const key of ['due', 'scheduled'] as const) {
    const v = value(key).trim() || null;
    if (v === (word(t?.body[key]) || null)) continue;
    // The service takes any words, and no day of the agenda would show them.
    if (v && !(validAgendaDate(v.slice(0, 10)) && /^(T([01]\d|2[0-3]):[0-5]\d)?$/.test(v.slice(10)))) { brainFormMessage(v + ' is not a date. Write YYYY-MM-DD or YYYY-MM-DDTHH:MM.'); return; }
    fields[key] = v;
  }
  const tags = (key: string) => value(key).split(/[\s,]+/).filter(Boolean);
  const add = tags('add_tags'), remove = tags('remove_tags');
  if (add.length) fields.add = add;
  if (t && remove.length) fields.remove = remove;
  if (t && !Object.keys(fields).length) { brainEditor.close(); return; }
  const focused = document.activeElement as HTMLElement | null;
  brainEditorForm.inert = true;
  try {
    const failure = await brainTaskWrite(t, fields);
    if (brainDraft !== draft) return;
    if (failure !== null) brainFormMessage(failure);
    else {
      brainDraft = null;
      if (brainEditor.open) brainEditor.close();
      if (draft.quick && brainQuick.value === draft.quick) brainQuick.value = '';
    }
  } finally {
    if (brainDraft === draft) {
      brainEditorForm.inert = false;
      if (brainEditor.open) focused?.focus();
    }
  }
}

export function registerTasks(): void {
  viewCommands.register('wb-side-close', 'Close the sidebar', () => toggleSide(false));
  viewCommands.register('wb-pane-reset', 'Side pane: reset width', () => setPaneW(PANE_W, true));
  viewCommands.register('wb-tree-reset-width', 'Folder tree: reset width', () => setTreeW(TREE_W, true));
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
