import { boardScope } from '../board/persistence';
import { el } from '../core/dom';
import { runCommand, type CommandName } from '../shell/view-commands';
import { webUrlOk } from '../cards/create';
import { BrainHttpError, confirmed, editable, readable, titleOf, word, type BrainRecord, type Found, type Row } from './brain';
import { createHeldNoteEditor } from './held-note';
import type { BoardView, ViewContext } from './registry';
import { advanceViewNavigation, viewNavigation } from './visit';
import { recordTargets, validBrainId, validBrainQuery } from './targets';

const HISTORY_LIMIT = 64;
type Place = { mode: 'search' | 'held'; q: string; selected: string | null; id: string | null };
/* gone says why the record that was open is not there any more. */
type Snapshot = { place: Place; list: Found; record: BrainRecord | null; gone: string; single: boolean; listError?: string };
type Step = 'visit' | 'refresh' | 'back' | 'forward';
type RecordsSurface = Pick<BoardView, 'hide' | 'dispose'> & {
  unsaved(): boolean;
  show(targeted: boolean): void;
  prepare(target: JsonObject, request: AbortSignal): Promise<() => void>;
};
const emptyPlace = (): Place => ({ mode: 'search', q: '', selected: null, id: null });
const uuid = (id: unknown) => validBrainId(id) ? id.toLowerCase() : null;
const sameList = (a: Place, b: Place) => a.mode === b.mode && (a.mode === 'held' || a.q === b.q);
const samePlace = (a: Place, b: Place) => sameList(a, b) && a.id === b.id;
/* What a record has beside its title, text, tags and links. */
const BESIDE = ['title', 'text', 'tags', 'format'];
const when = (at?: string) => at ? new Date(at).toLocaleString() : 'unknown';
/* A draft whose note is not in the list says so. */
type Listed = Row & { note?: string };
type Name = { scheme: 'org-id' | 'markdown-id'; value: string };
const widget = <K extends keyof HTMLElementTagNameMap>(tag: K, id: string, text?: string) => {
  const node = el(tag, null, text); node.id = `records-${id}`; return node;
};

function mountRecords(pane: HTMLElement, ctx: ViewContext): RecordsSurface {
  const { brain, commands, signal } = ctx;
  const button = (text: string, action: CommandName, value?: string) => {
    const node = el('button', 'mini', text); node.type = 'button';
    node.onclick = () => runCommand(action, value);
    return node;
  };
  const tool = (id: string, text: string, action: CommandName) => {
    const node = button(text, action); node.id = `records-${id}`; return node;
  };
  const query = widget('input', 'query');
  query.type = 'search'; query.autocomplete = 'off';
  query.placeholder = 'Words, tag:…, -tag:…';
  const label = el('label', null, 'Brain query'); label.htmlFor = query.id;
  const search = widget('button', 'search', 'Search'); search.type = 'submit'; search.className = 'mini';
  const form = el('form', 'records-query-form'); form.setAttribute('role', 'search'); form.append(label, query, search);
  form.onsubmit = event => { event.preventDefault(); runCommand('wb-records-search'); };
  const held = tool('held-notes', 'Held notes', 'wb-records-held-notes');
  const refresh = tool('refresh', 'Refresh', 'wb-records-refresh');
  const back = tool('back', 'Back', 'wb-records-back');
  const forward = tool('forward', 'Forward', 'wb-records-forward');
  const toolbar = el('div', 'records-toolbar'); toolbar.append(form, held, refresh, back, forward);
  const status = widget('p', 'status'); status.setAttribute('role', 'status');
  const list = widget('ul', 'list');
  const listTitle = el('h2'); listTitle.id = 'records-list-title'; list.setAttribute('aria-labelledby', listTitle.id);
  const results = el('section', 'records-results'); results.append(listTitle, list);
  const detail = widget('article', 'detail'); detail.hidden = true;
  const readout = el('div', 'records-readout');
  const editHost = el('div'); editHost.hidden = true;
  const related = el('div', 'records-related');
  detail.append(readout, editHost, related);
  const split = el('div', 'records-split'); split.append(results, detail);
  pane.replaceChildren(toolbar, status, split);

  let scope: string | undefined, shown = false;
  let place = emptyPlace(), visited = false;
  const past: Place[] = [], future: Place[] = [];
  let snapshot: Snapshot | null = null, pending: AbortController | undefined;
  let noteOpen: string | null = null;
  const editor = createHeldNoteEditor(editHost, ctx, savedNote, draftsChanged);

  /* The rows of a list: what Brain gave, and in the held notes a row for each draft whose note is not among them. */
  function rowsOf(from: Pick<Snapshot, 'place' | 'list' | 'single'> | null): Listed[] {
    const rows = from?.list.records ?? [];
    if (!from || from.single || from.place.mode !== 'held') return rows;
    return [...rows, ...editor.drafts().filter(note => !rows.some(row => row.id === note.id)).map(note =>
      ({ ...note, note: 'Unsaved draft. The list from Brain does not have this note.' }))];
  }

  function draftsChanged() {
    const ids = rowsOf(snapshot).map(row => row.id), focused = list.contains(document.activeElement);
    if (ids.join() === [...list.querySelectorAll('button')].map(row => row.dataset.recordId).join()) return;
    if (!place.selected || !ids.includes(place.selected)) { place = { ...place, selected: ids[0] ?? null }; ctx.state.write(place); }
    drawList(); drawChrome();
    if (focused) markSelection(true);
  }

  function savedNote(note: BrainRecord) {
    if (!shown || scope !== boardScope || !snapshot?.record || noteOpen !== uuid(note.id) ||
        snapshot.record.base > note.base) return;
    snapshot.record = note;
    drawDetail(note, false);
  }

  function restore(): Place {
    const state = ctx.state.read();
    if (!state || !validBrainQuery(state.q)) return emptyPlace();
    return { mode: state.mode === 'held' ? 'held' : 'search', q: state.q, selected: uuid(state.selected), id: uuid(state.id) };
  }

  function closeEditor() {
    if (noteOpen) editor.hide();
    noteOpen = null; editHost.hidden = true;
  }

  function stopReading() {
    pending?.abort(); pending = undefined;
    split.removeAttribute('aria-busy');
  }

  function useBoard() {
    if (scope === boardScope) return;
    stopReading(); closeEditor(); editor.reset();
    scope = boardScope; snapshot = null; place = restore(); visited = false;
    past.length = future.length = 0;
    query.value = place.q;
    drawList(); drawDetail(null); drawChrome();
  }

  function drawChrome(error = '') {
    held.setAttribute('aria-pressed', String(place.mode === 'held'));
    back.disabled = past.length === 0;
    forward.disabled = future.length === 0;
    listTitle.textContent = place.mode === 'held' ? 'Held notes' : 'Search results';
    const count = snapshot ? rowsOf(snapshot).length : undefined;
    const summary = count === undefined ? '' : snapshot!.single ? 'Showing just this record.' : count === 0
      ? (place.mode === 'held' ? 'No held notes found.' : 'No records match this query.')
      : `${count} ${count === 1 ? 'result' : 'results'}`;
    status.textContent = error || summary + (snapshot?.list.more ? ' · Limited results' : '') +
      (snapshot?.listError ? ` · List unavailable: ${snapshot.listError}` : '');
    status.classList.toggle('records-error', !!error);
  }

  function meta(record: Row) {
    const data = el('span', 'records-meta');
    if (confirmed(record)) data.append(el('span', 'records-trust', 'Owner-confirmed'));
    for (const tag of record.tags) data.append(el('span', 'records-tag', tag));
    return data;
  }

  function markSelection(focus = false) {
    for (const row of list.querySelectorAll('button')) {
      const selected = row.dataset.recordId === place.selected;
      row.setAttribute('aria-pressed', String(selected));
      if (selected && focus) row.focus();
    }
  }

  function drawList() {
    list.replaceChildren();
    for (const record of rowsOf(snapshot)) {
      const row = el('li');
      const node = button(titleOf(record), 'wb-records-open', record.id); node.className = 'records-row'; node.dataset.recordId = record.id;
      node.append(meta(record));
      const snippet = record.note ?? readable(record).trim();
      if (snippet) node.append(el('span', 'records-snippet', snippet));
      row.append(node); list.append(row);
    }
    markSelection();
  }

  function section(id: string, heading: string, tag: 'ul' | 'ol', items: HTMLElement[], none = 'None') {
    const node = widget('section', id), rows = el(tag); rows.append(...items);
    node.append(el('h3', null, heading), items.length ? rows : el('p', 'records-muted', none));
    return node;
  }

  function linkRow(direction: 'outbound' | 'inbound', id: string | undefined, name: string, field: string, tags: string[] = []) {
    const row = el('li'), to = id && button(name, `wb-records-follow-${direction}`, id);
    if (to) to.dataset.recordId = id;
    row.append(to || el('span', null, name + ' '), el('span', 'records-link-meta', [field || 'text', ...tags].join(' · ')));
    return row;
  }
  const outbound = (record: BrainRecord) => section('outbound', 'Outbound links', 'ul', record.links.flatMap(({ field, written, to, is, title, tags }) =>
    is.length ? is.map(id => linkRow('outbound', id, title || written || id, field, tags)) : [linkRow('outbound', undefined, written || to, field)]));
  const inbound = (record: BrainRecord) => section('inbound', 'Inbound links', 'ul', record.linked_by.map(({ id, title, field, tags }) => linkRow('inbound', id, title || id, field, tags)));

  /* The answers under it, as they came. */
  function thread(record: BrainRecord) {
    const node = section('thread', 'Answers', 'ul', record.thread.map(answer => {
      const row = el('li'), text = el('pre', 'records-answer', readable(answer) + (answer.cut ? '…' : ''));
      const open = button(titleOf(answer), 'wb-records-visit', answer.id); open.dataset.recordId = answer.id;
      row.append(open, el('span', 'records-link-meta', `${answer.made_by || 'unknown'} · ${when(answer.made_at)}`), text);
      return row;
    }));
    if (record.more_in_thread) node.append(el('p', 'records-muted', 'There are more answers than are shown here.'));
    return node;
  }

  function fieldsOf(record: BrainRecord) {
    const rows = el('dl', 'records-fields');
    for (const [name, value] of Object.entries(record.body)) {
      if (BESIDE.includes(name) || record.links.some(link => link.field === name)) continue;
      const row = el('div'); row.append(el('dt', null, name), el('dd', null, word(value))); rows.append(row);
    }
    return rows.childElementCount ? [rows] : [];
  }

  const versions = (record: BrainRecord) => section('history', 'Earlier versions', 'ol', (record.versions ?? []).map(({ body, gone, changed_by, changed_at }) =>
    el('li', null, `${when(changed_at)} · ${changed_by} · ${word(body.title) || 'Untitled'}${gone ? ' · taken away' : ''}`)));

  function drawDetail(record: BrainRecord | null, updateEditor = true) {
    const focusedDetail = readout.contains(document.activeElement) || related.contains(document.activeElement);
    const editing = record && place.mode === 'held' && (editable(record) || draftOf(record.id)) ? record : null;
    if (!editing || uuid(editing.id) !== noteOpen) closeEditor();
    const gone = snapshot?.gone ? [el('p', null, snapshot.gone)] : [];
    if (!record) {
      detail.hidden = !gone.length; delete detail.dataset.recordId; readout.replaceChildren(...gone); related.replaceChildren();
      return;
    }
    detail.hidden = false; detail.dataset.recordId = record.id;
    const heading = widget('h2', 'title', titleOf(record)); heading.tabIndex = -1;
    const changed = el('p', 'records-muted', record.changed_at ? `Changed ${when(record.changed_at)} by ${record.changed_by}` : record.place);
    const id = el('code', 'records-id', record.id);
    readout.replaceChildren(heading, meta(record), changed, id, ...fieldsOf(record), ...gone);
    if (record.at) {
      const at = el('a', 'records-at', record.at);
      if (webUrlOk(record.at)) { at.href = record.at; at.target = '_blank'; at.rel = 'noopener noreferrer'; }
      readout.append(at);
    }
    if (record.gone) readout.append(el('p', null, 'This was taken away: it is in no list any more.'));
    if (record.body.confirmed != null) readout.append(el('p', null, 'You confirmed this, so it cannot be edited here: write a new record that answers it.'));
    if (record.body.format === 'html') readout.append(el('p', null, 'This is an HTML page: these are the words on it, and it cannot be edited here.'));
    if (!editing) {
      readout.append(widget('pre', 'body', readable(record)));
      if (editable(record)) readout.append(button('Edit the text', 'wb-records-edit-held'));
    }
    related.replaceChildren(...(record.thread.length ? [thread(record)] : []), outbound(record), inbound(record), versions(record));
    if (editing && updateEditor) {
      noteOpen = uuid(editing.id); editHost.hidden = false; editor.show(editing);
    }
    if (focusedDetail) heading.focus({ preventScroll: true });
  }

  const draftOf = (id: string | null) => editor.drafts().find(note => note.id === id);

  /* An Org or Markdown note has a name for its ID; `id:` in a newer text is the ID of the record itself. */
  const named = ({ scheme, value }: Name, request: AbortSignal) => brain.show(`${scheme}:${value}`, request).catch((error: unknown) => {
    if (scheme === 'org-id' && validBrainId(value) && error instanceof BrainHttpError && error.status === 404) return brain.show(value, request);
    throw error;
  });

  async function read(next: Place, request: AbortSignal, refreshList: boolean, identifier?: Name): Promise<Snapshot> {
    // Exact targets require only their own lookup. Refresh can try both.
    const lookup = identifier ? named(identifier, request) : next.id ? brain.show(next.id, request) : null;
    const listing = !lookup || refreshList
      ? (next.mode === 'held' ? brain.notes(request) : brain.search(next.q, request))
        .then(list => ({ list }), (error: unknown) => ({ error }))
      : null;
    // The list of a refresh does not depend on the open record: that may be the one that was deleted.
    // A draft stays within reach, whatever became of its note.
    const draft = () => next.mode === 'held' ? draftOf(next.id) : undefined;
    let gone = '', record = lookup && await lookup.catch((error: unknown) => {
      if (!(refreshList || draft()) || !(error instanceof BrainHttpError) || error.status !== 404) throw error;
      gone = 'This record is gone: Brain has none with this id that Workbench may read.';
      return null;
    });
    if (gone) record = draft() ?? null;
    const loaded = await listing;
    const cached = scope === boardScope && snapshot && !snapshot.single && sameList(snapshot.place, next) ? snapshot.list : null;
    let list = loaded && 'list' in loaded ? loaded.list : cached;
    let listError: string | undefined;
    if (loaded && 'error' in loaded) {
      if (!record) throw loaded.error;
      listError = loaded.error instanceof Error ? loaded.error.message : String(loaded.error);
    }
    const single = !list;
    list ??= { records: [record!], more: false };
    const id = record ? record.id.toLowerCase() : null;
    const preferred = identifier ? id : next.selected;
    const rows = rowsOf({ place: next, list, single });
    const selected = rows.some(row => row.id === preferred) ? preferred : rows[0]?.id ?? null;
    return { list, record, gone, place: { ...next, id, selected }, single, listError };
  }

  function push(stack: Place[], from: Place) {
    stack.push(from); if (stack.length > HISTORY_LIMIT) stack.shift();
  }

  function commit(next: Snapshot, step: Step) {
    if (step === 'back') { past.pop(); push(future, place); }
    else if (step === 'forward') { future.pop(); push(past, place); }
    else if (step === 'visit' && !samePlace(place, next.place)) {
      if (visited) push(past, place);
      future.length = 0;
    }
    const prior = snapshot?.record;
    if (prior && next.record && prior.id === next.record.id && prior.base > next.record.base) next.record = prior;
    const redrawRows = snapshot?.list !== next.list;
    if (place.q !== next.place.q) query.value = next.place.q;
    snapshot = next; place = next.place; visited = true;
    ctx.state.write(place);
    if (redrawRows) drawList(); else markSelection();
    drawDetail(next.record);
    drawChrome();
  }

  function supersede() { stopReading(); return advanceViewNavigation(); }

  async function navigate(next: Place, step: Step) {
    const origin = supersede(), request = pending = new AbortController();
    const current = () => pending === request && !signal.aborted && shown && scope === boardScope && origin === viewNavigation;
    split.setAttribute('aria-busy', 'true');
    try {
      const data = await read(next, request.signal, step === 'refresh' || (step !== 'visit' && !sameList(place, next)));
      if (current()) { commit(data, step); return true; }
    } catch (error) {
      if (current()) drawChrome(error instanceof Error ? error.message : String(error));
    } finally { if (pending === request) stopReading(); }
    return false;
  }

  function searchPlace(base: Place, q: unknown): Place {
    if (!validBrainQuery(q)) throw new Error('Enter a valid Brain query of at most 200 characters.');
    return { mode: 'search', q, selected: base.mode === 'search' && base.q === q ? base.selected : null, id: null };
  }

  function targetPlace(base: Place, target: JsonObject): Place {
    if (target.kind === 'brain-search') return searchPlace(base, target.q);
    if (target.kind === 'held-notes') return { ...base, mode: 'held', selected: base.mode === 'held' ? base.selected : null, id: null };
    if (target.kind !== 'brain' && target.kind !== 'held-note') throw new Error('Unsupported Records target.');
    const id = uuid(target.id);
    if (!id) throw new Error('Expected the full Brain record ID.');
    const mode = target.kind === 'brain' ? 'search' : 'held';
    const selected = mode === base.mode && snapshot && !rowsOf(snapshot).some(row => row.id === id) ? base.selected : id;
    return { ...base, mode, selected, id };
  }

  async function prepare(target: JsonObject, request: AbortSignal) {
    const board = boardScope, base = scope === board ? place : restore();
    const scheme = target.kind;
    const identifier = scheme === 'org-id' || scheme === 'markdown-id' ? { scheme, value: target.id as string } as const : undefined;
    const next = identifier ? { ...base, mode: 'search' as const, id: null } : targetPlace(base, target);
    stopReading();
    const data = await read(next, AbortSignal.any([request, signal]), false, identifier);
    if (board !== boardScope || signal.aborted) throw new Error('The board changed while opening Records.');
    return () => { useBoard(); commit(data, 'visit'); };
  }

  function move(delta: number) {
    const records = rowsOf(snapshot);
    if (!records.length) return;
    supersede();
    const index = records.findIndex(row => row.id === place.selected);
    const row = records[index < 0 ? (delta > 0 ? 0 : records.length - 1) : Math.max(0, Math.min(records.length - 1, index + delta))];
    place = { ...place, selected: row.id };
    ctx.state.write(place); markSelection(true);
  }

  const hasRows = () => rowsOf(snapshot).length > 0;
  const command = (name: CommandName, doc: string, action: () => unknown, when: (() => unknown) | undefined, ...keys: string[]) => {
    commands.register(name, `Records: ${doc}`, action, undefined, when, 'records');
    for (const key of keys) commands.bind('records', key, name);
  };
  command('wb-records-query', 'focus the Brain query', () => { supersede(); query.focus(); query.select(); }, undefined, '/');
  query.oninput = supersede;
  commands.register('wb-records-search', 'Records: search using Brain query syntax', async q => {
    const fromForm = q === undefined && form.contains(document.activeElement);
    const next = searchPlace(place, q ?? query.value);
    if (await navigate(next, 'visit') && fromForm && shown && form.contains(document.activeElement)) {
      if (place.selected) markSelection(true); else pane.focus();
    }
  }, { optional: 'string' }, undefined, 'records');
  command('wb-records-held-notes', 'show held notes', () => navigate(targetPlace(place, { kind: 'held-notes' }), 'visit'), undefined, 'h');
  command('wb-records-refresh', 'reload the current search or held notes and record', () => navigate(place, 'refresh'), undefined, 'r');
  command('wb-records-back', 'go back in Records', () => { if (past.length) return navigate(past.at(-1)!, 'back'); }, () => past.length > 0, '[');
  command('wb-records-forward', 'go forward in Records', () => { if (future.length) return navigate(future.at(-1)!, 'forward'); }, () => future.length > 0, ']');
  command('wb-records-next', 'select the next result', () => move(1), hasRows, 'j', '<down>');
  command('wb-records-previous', 'select the previous result', () => move(-1), hasRows, 'k', '<up>');
  commands.register('wb-records-open', 'Records: open the selected result', id => {
    const row = rowsOf(snapshot).find(r => r.id === (id ?? place.selected));
    if (row) return navigate({ ...place, selected: row.id, id: row.id }, 'visit');
  }, { optional: 'string' }, hasRows, 'records');
  commands.bind('records', 'RET', 'wb-records-open');
  command('wb-records-edit-held', 'edit the text of the current record', () => {
    if (snapshot?.record && editable(snapshot.record)) return navigate(targetPlace(place, { kind: 'held-note', id: snapshot.record.id }), 'visit');
  }, () => place.mode !== 'held' && snapshot?.record && editable(snapshot.record), 'e');
  command('wb-records-save', 'save the current held note', () => editor.save(), () => editor.canSave(), 'C-s', 's');
  commands.register('wb-records-visit', 'Records: open a record by its ID', id => navigate(targetPlace(place, { kind: 'brain', id }), 'visit'), { string: 'Brain record ID: ' }, undefined, 'records');
  const leads = { outbound: () => snapshot?.record?.links.flatMap(link => link.is) ?? [], inbound: () => snapshot?.record?.linked_by.map(link => link.id) ?? [] };
  for (const direction of ['outbound', 'inbound'] as const) {
    const action = `wb-records-follow-${direction}` as const;
    commands.register(action, `Records: choose an ${direction} link`, id => {
      if (id === undefined) {
        const link = related.querySelector<HTMLElement>(`#records-${direction} button`);
        if (link) { supersede(); link.focus(); }
      } else if (leads[direction]().includes(id)) {
        return navigate(targetPlace(place, { kind: 'brain', id }), 'visit');
      }
    }, { optional: 'string' }, () => leads[direction]().length, 'records');
    commands.bind('records', direction === 'outbound' ? 'o' : 'i', action);
  }

  return {
    prepare, unsaved: () => editor.drafts().length > 0,
    show(targeted: boolean) {
      useBoard(); shown = true; pane.hidden = false;
      if (!targeted) { query.value = place.q; void navigate(place, 'refresh'); }
    },
    hide() {
      shown = false; pane.hidden = true; stopReading(); closeEditor();
      snapshot = null; drawList(); drawDetail(null); drawChrome();
    },
    dispose() {
      this.hide(); editor.reset(); pane.replaceChildren();
    },
  };
}

let mounted: RecordsSurface | undefined;
export const recordsView: BoardView = {
  id: 'records', title: 'Records', targets: recordTargets,
  mount(element, context) { mounted = mountRecords(element, context); },
  show(targeted = false) { mounted?.show(targeted); },
  prepare(target, signal) { return mounted!.prepare(target, signal); },
  unsaved() { return mounted?.unsaved() ?? false; },
  hide() { mounted?.hide(); },
  dispose() { mounted?.dispose(); mounted = undefined; },
};
