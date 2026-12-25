import { boardScope } from '../board/persistence';
import { el } from '../core/dom';
import { runCommand, type CommandName } from '../shell/view-commands';
import { BrainHttpError, isHeldNote, type BrainRecord, type BrainRecordList, type BrainRecordRow, type HeldNote } from './brain';
import { createHeldNoteEditor } from './held-note';
import type { BoardView, ViewContext } from './registry';
import { advanceViewNavigation, viewNavigation } from './switch';
import { validBrainId, validBrainQuery, type BrainIdScheme } from './targets';

export const recordTargets = ['brain', 'brain-search', 'held-notes', 'held-note', 'org-id', 'markdown-id'] as const;

const HISTORY_LIMIT = 64;
type Place = { mode: 'search' | 'held'; q: string; selected: string | null; id: string | null };
/* gone says why the record that was open is not there any more. */
type Snapshot = { place: Place; list: BrainRecordList; record: BrainRecord | null; gone: string; single: boolean; listError?: string };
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
const editable = (record: BrainRecord) => isHeldNote(record) && !record.page;
const title = (record: { id: string; title: string | null }) => record.title || record.id;
const trust = (value: string) => value === 'owner' ? 'Owner-confirmed' : 'Unconfirmed';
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
  query.placeholder = 'Title or text, tag:…, kind:…';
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
  function rowsOf(from: Pick<Snapshot, 'place' | 'list' | 'single'> | null): BrainRecordRow[] {
    const rows = from?.list.records ?? [];
    if (!from || from.single || from.place.mode !== 'held') return rows;
    return [...rows, ...editor.drafts().filter(note => !rows.some(row => row.id === note.id)).map(({ id, kind, title, tags, trust, updated_at }) =>
      ({ id, kind, title, tags, trust, updated_at, snippet: 'Unsaved draft. The list from Brain does not have this note.' }))];
  }

  function draftsChanged() {
    const ids = rowsOf(snapshot).map(row => row.id), focused = list.contains(document.activeElement);
    if (ids.join() === [...list.querySelectorAll('button')].map(row => row.dataset.recordId).join()) return;
    if (!place.selected || !ids.includes(place.selected)) { place = { ...place, selected: ids[0] ?? null }; ctx.state.write(place); }
    drawList(); drawChrome();
    if (focused) markSelection(true);
  }

  function savedNote(note: HeldNote) {
    if (!shown || scope !== boardScope || !snapshot?.record || noteOpen !== uuid(note.id) ||
        snapshot.record.revision > note.revision) return;
    snapshot.record = { ...note, history: note.history ?? snapshot.record.history };
    drawDetail(snapshot.record, false);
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
    status.textContent = error || summary + (snapshot?.list.truncated ? ' · Limited results' : '') +
      (snapshot?.listError ? ` · List unavailable: ${snapshot.listError}` : '');
    status.classList.toggle('records-error', !!error);
  }

  function meta(kind: string, tags: string[], confirmed: string) {
    const data = el('span', 'records-meta');
    data.append(el('span', 'records-kind', kind), el('span', 'records-trust', trust(confirmed)));
    for (const tag of tags) data.append(el('span', 'records-tag', tag));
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
      const node = button(title(record), 'wb-records-open', record.id); node.className = 'records-row'; node.dataset.recordId = record.id;
      node.append(meta(record.kind, record.tags, record.trust));
      if (record.snippet) node.append(el('span', 'records-snippet', record.snippet));
      row.append(node); list.append(row);
    }
    markSelection();
  }

  function linkSection(record: BrainRecord, outbound: boolean) {
    const direction = outbound ? 'outbound' : 'inbound';
    const section = widget('section', direction);
    const heading = el('h3', null, outbound ? 'Outbound links' : 'Inbound links');
    const links = el('ul');
    for (const link of record.links) {
      if (link.forward !== outbound) continue;
      const row = el('li');
      const node = button(title(link), `wb-records-follow-${direction}`, link.id); node.dataset.recordId = link.id;
      row.append(node, el('span', 'records-link-meta', `${link.rel} · ${link.kind}`)); links.append(row);
    }
    section.append(heading, links.childElementCount ? links : el('p', 'records-muted', 'None'));
    return section;
  }

  function recordHistory(record: BrainRecord) {
    const section = widget('section', 'history'); section.append(el('h3', null, 'Revision history'));
    if (record.history === null) section.append(el('p', 'records-muted', 'Revision history is unavailable.'));
    else if (!record.history.length) section.append(el('p', 'records-muted', 'No revisions returned.'));
    else {
      const revisions = el('ol');
      for (const item of record.history) {
        revisions.append(el('li', null, `Revision ${item.revision} · ${item.title || 'Untitled'} · ${trust(item.trust)} · ${item.written_at}`));
      }
      section.append(revisions);
    }
    return section;
  }

  function drawDetail(record: BrainRecord | null, updateEditor = true) {
    const focusedDetail = readout.contains(document.activeElement) || related.contains(document.activeElement);
    const editing = record && place.mode === 'held' && isHeldNote(record) && (!record.page || draftOf(record.id)) ? record : null;
    if (!editing || uuid(editing.id) !== noteOpen) closeEditor();
    const gone = snapshot?.gone ? [el('p', null, snapshot.gone)] : [];
    if (!record) {
      detail.hidden = !gone.length; delete detail.dataset.recordId; readout.replaceChildren(...gone); related.replaceChildren();
      return;
    }
    detail.hidden = false; detail.dataset.recordId = record.id;
    const heading = widget('h2', 'title', title(record)); heading.tabIndex = -1;
    const revision = el('p', 'records-muted', `Revision ${record.revision} · ${record.updated_at}`);
    const id = el('code', 'records-id', record.id);
    readout.replaceChildren(heading, meta(record.kind, record.tags, record.trust), revision, id, ...gone);
    if (record.page) readout.append(el('p', null, 'This note is an HTML page. Brain takes its text from the page, so it cannot be edited here.'));
    if (!editing) {
      readout.append(widget('pre', 'body', record.body));
      if (editable(record)) readout.append(button('Edit held note', 'wb-records-edit-held'));
    }
    related.replaceChildren(linkSection(record, true), linkSection(record, false), recordHistory(record));
    if (editing && updateEditor) {
      noteOpen = uuid(editing.id); editHost.hidden = false; editor.show(editing);
    }
    if (focusedDetail) heading.focus({ preventScroll: true });
  }

  const draftOf = (id: string | null) => editor.drafts().find(note => note.id === id);

  async function read(next: Place, request: AbortSignal, refreshList: boolean, identifier?: { scheme: BrainIdScheme; value: string }): Promise<Snapshot> {
    // Exact targets require only their own lookup. A token can see a node
    // without permission to search or list notes. Refresh can try both.
    const lookup = identifier ? brain.recordByIdentifier(identifier.scheme, identifier.value, request) : next.id ? brain.record(next.id, request) : null;
    const listing = !lookup || refreshList
      ? (next.mode === 'held' ? brain.heldNotes(request) : brain.records(next.q, request))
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
    if (record && next.mode === 'held' && !isHeldNote(record)) {
      if (!refreshList && !draft()) throw new Error('This record is not a held note.');
      gone = 'This record is gone from the held notes: its text comes from a file now.'; record = null;
    }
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
    if (!list) {
      const { id, kind, title, tags, trust, updated_at } = record!;
      list = { records: [{ id, kind, title, tags, trust, updated_at }], truncated: false };
    }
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
    if (prior && next.record && prior.id === next.record.id && prior.revision > next.record.revision) next.record = prior;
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
  command('wb-records-edit-held', 'open the current held note in the editor', () => {
    if (snapshot?.record && editable(snapshot.record)) return navigate(targetPlace(place, { kind: 'held-note', id: snapshot.record.id }), 'visit');
  }, () => place.mode !== 'held' && snapshot?.record && editable(snapshot.record), 'e');
  command('wb-records-save', 'save the current held note', () => editor.save(), () => editor.canSave(), 'C-s', 's');
  for (const outbound of [true, false]) {
    const direction = outbound ? 'outbound' : 'inbound', action = `wb-records-follow-${direction}` as const;
    commands.register(action, `Records: choose an ${direction} link`, id => {
      if (id === undefined) {
        const link = related.querySelector<HTMLElement>(`#records-${direction} button`);
        if (link) { supersede(); link.focus(); }
      } else if (snapshot?.record?.links.some(link => link.id === id && link.forward === outbound)) {
        return navigate(targetPlace(place, { kind: 'brain', id }), 'visit');
      }
    }, { optional: 'string' }, () => snapshot?.record?.links.some(link => link.forward === outbound), 'records');
    commands.bind('records', outbound ? 'o' : 'i', action);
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
