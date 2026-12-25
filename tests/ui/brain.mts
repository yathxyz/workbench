import http from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

const STATES = ['todo', 'next', 'waiting', 'hold', 'someday', 'done', 'cancelled'];
const OPTIONAL_PROPS = ['priority', 'due', 'scheduled'] as const;
type DateProp = 'due' | 'scheduled';
type Props = { state: string; priority?: string; due?: string; scheduled?: string; recur?: string; closed?: string; last_done?: string; date_list_exhausted_through?: string };
type Task = { id: string; kind: 'task'; title: string; body: string; props: Props; tags: string[]; trust: 'agent'; revision: number; number: string; created_by: string; created_by_title: string; owner?: string; owner_title?: string; deleted_at: null; updated_at: string };
type Change = { cursor: string; op: 'created' | 'changed'; at: string; id: string };
type BrainLink = { id: string; kind: string; title: string; rel: string; forward: boolean };
type BrainRecord = {
  id: string; kind: string; title: string; body: string; props: { sources?: string[]; page?: { format: string; sha256: string; size: number; source: null } }; tags: string[];
  trust: 'agent' | 'owner'; revision: number; deleted_at: null; updated_at: string;
  links: BrainLink[]; identifiers: { scheme: string; value: string }[];
};
type NoteWrite = { id: string; body: { body: string; expect_revision: number } };
const OPEN = (task: Task) => !['done', 'cancelled'].includes(task.props.state);
const Q = '"release notes" -tag:hidden';
export const UNSAFE_TITLE = '<img data-brain-probe src=x> literal title';
export const UNSAFE_BODY = '<svg data-brain-probe onload="window.__xss=1"></svg>\nLiteral task body.';
export const HIDING_REFUSAL = 'removing a hiding tag takes owner trust: restricted';
export const WARNING = 'checklist source unavailable';
export const RECORD_QUERY = '"records café" -tag:secret';
export const RECORD_PROBE_URL = 'https://brain-record-probe.invalid/record';
const CONFLICT = 'stale revision: task is now at revision';
const DATE = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2})?$/;
const datePart = (d?: string) => d?.slice(0, 10);
const shift = (d: string, days: number) => new Date(Date.parse(d + 'T00:00:00Z') + days * 86400000).toISOString().slice(0, 10);
const json = (r: ServerResponse, status: number, body: unknown) => r.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
const error = (r: ServerResponse, status: number, message: string) => json(r, status, { error: message });
const tag = (t: string) => t.normalize('NFKC').toLowerCase();
const tags = (ts: string[]) => [...new Set(ts.map(tag))].sort();
function taskRef(seq: number) {
  const id = '0194a000-0000-7000-8000-' + seq.toString(16).padStart(12, '0');
  const number = new Date(Date.UTC(2026, 11, 1, 15, 12, 6 + seq)).toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-');
  return { id, number };
}

// Only the Brain calls this UI makes, with 0.15 task numbers. The appendix leaves the list envelope and the
// dated row layout implicit: as Brain does, this fixture sends {tasks} and a list of {date, tasks} of full rows with why, two for a task due and scheduled that day.
// Search models just the fixture's quoted phrase and negative tag. Two seeded completions
// model documented write results, not a general recurrence or checklist engine.
export async function startBrain(token: string, loopback: string) {
  const tasks = new Map<string, Task>();
  const changes: Change[] = [];
  const misses: string[] = [];
  const log: { method: string; path: string; query: URLSearchParams }[] = [];
  const writes: { body: Record<string, unknown>; bytes: number }[] = [];
  const noteWrites: NoteWrite[] = [];
  const pending = new Map<ServerResponse, () => void>();
  const ownerToken = token + '-owner';
  const closings: { id: string; title: string; body: string; identifiers: { scheme: string; value: string }[]; at: string }[] = [];
  // Rows of GET /v1/artifacts, given in parts of 30. A list with a cursor below `written` does not show one as it is.
  type Artifact = { id: string; state: string; news: string | null; written?: number };
  const artifacts: Artifact[] = [], settled: string[] = [];
  let position = 1;
  const rewrite = (a: Artifact, fields: object) => { Object.assign(a, fields, { written: ++position }); };
  const startCursor = 9007199254740993n;
  const cursor = () => String(startCursor + BigInt(changes.length));
  let available = true, biggestPollCount = 0;
  let repeatTaskPage = false;
  const today = new Date().toISOString().slice(0, 10), yesterday = shift(today, -1), tomorrow = shift(today, 1);
  function create(title: string, props: Props, ts: string[] = [], body = '', owner?: string) {
    const { id, number } = taskRef(tasks.size + 1);
    const t: Task = { id, kind: 'task', title, body, props, tags: tags(ts), trust: 'agent', revision: 1, number, created_by: 'fixture-agent', created_by_title: 'Fixture Agent', owner: owner && 'fixture-owner', owner_title: owner, deleted_at: null, updated_at: new Date().toISOString() };
    tasks.set(id, t); return t;
  }
  const old = create('Overdue release notes', { state: 'todo', priority: 'A', due: yesterday }, ['release', 'restricted'], 'Review the release notes.', 'Fixture Owner');
  const now = create('Review release notes', { state: 'waiting', due: today, scheduled: today }, ['release']);
  const upcoming = create('Upcoming review', { state: 'todo', priority: ' legacy ', scheduled: tomorrow + 'T10:00' }, ['release']);
  const next = create('An undated next action', { state: 'next' });
  const closed = create('Completed release notes', { state: 'done', closed: today }, ['release']);
  create(UNSAFE_TITLE, { state: 'hold' }, ['literal'], UNSAFE_BODY);
  create('Hidden release notes', { state: 'todo' }, ['release', 'hidden']);
  const ended = create('Published date list', { state: 'someday', scheduled: today, recur: 'dates:' + today }, [], '- [x] last step');
  const repeated = create('Repeat with unavailable checklist', { state: 'someday', scheduled: today, recur: '+1d' }, [], '- [x] same step');
  create('Release notes without release tag', { state: 'todo' });
  const long = create('X'.repeat(160), { state: 'todo' });

  const recordDate = (revision: number) => new Date(Date.UTC(2026, 11, 1, 16, 0, revision)).toISOString();
  const seedRecord = (seq: number, kind: string, title: string, body: string, ts: string[] = [], trust: BrainRecord['trust'] = 'agent'): BrainRecord =>
    ({ id: taskRef(seq).id, kind, title, body, props: {}, tags: ts, trust, revision: 1, deleted_at: null,
      updated_at: recordDate(1), links: [], identifiers: [] });
  const recordTitle = `Records café <img data-record-probe src="${RECORD_PROBE_URL}">`;
  const related = seedRecord(0x8151, 'reference', recordTitle, 'The same title does not identify this record.', ['reference']);
  const record = seedRecord(0x8150, 'memory', recordTitle,
    `<svg data-record-probe onload="window.__xss=1"></svg>\n[External](${RECORD_PROBE_URL})\n[[brain:${related.id}][Not an action]]\n<script>window.__xss=2</script>`,
    ['literal'], 'owner');
  related.identifiers.push({ scheme: 'org-id', value: record.id });
  const hidden = seedRecord(0x8152, 'memory', 'Records café withheld by clearance', 'Hidden record body', ['restricted-record']);
  const held = seedRecord(0x8153, 'note', 'Held travel list', 'First held note.\n', ['fixture'], 'owner');
  const otherHeld = seedRecord(0x8154, 'note', 'Held shopping list', 'Second held note.\n');
  const imported = seedRecord(0x8155, 'note', 'Projected source fixture', 'File-backed note body stays in Records.');
  const source = '/fixture-do-not-open/records.org';
  imported.props.sources = [source];
  imported.identifiers.push({ scheme: 'org-id', value: '0194a000-0000-7000-8000-000000008156' });
  imported.identifiers.push({ scheme: 'markdown-id', value: record.id });
  record.identifiers.push({ scheme: 'markdown-id', value: 'file-level-note' });
  const link = ({ id, kind, title }: BrainRecord, rel: string, forward: boolean) => ({ id, kind, title, rel, forward });
  record.links.push(link(related, 'links to', true), link(imported, 'linked from', false));
  related.links.push(link(record, 'linked from', false));
  imported.links.push(link(record, 'links to', true));
  // The token cannot see hidden in search, direct reads, history or link destinations.
  const visibleRecords = new Map([record, related, held, otherHeld, imported].map(n => [n.id, n]));
  const priorRevisions = new Map<string, BrainRecord[]>();
  const prior = (n: BrainRecord) => {
    const revisions = priorRevisions.get(n.id) ?? [];
    revisions.unshift({ ...n });
    priorRevisions.set(n.id, revisions);
  };
  function externalNote(id: string, body: string) {
    const n = visibleRecords.get(id)!;
    prior(n);
    n.body = body;
    n.updated_at = recordDate(++n.revision);
  }
  // Brain's own rule: such a note's text is read from its page, and is not written by itself.
  function makePage(id: string, body: string) {
    externalNote(id, body);
    visibleRecords.get(id)!.props.page = { format: 'html', sha256: '0'.repeat(64), size: 64, source: null };
  }
  prior(record);
  priorRevisions.get(record.id)![0]!.title = 'Earlier café record title';
  record.updated_at = recordDate(++record.revision);
  const journal = [{ id: taskRef(0x8157).id, date: today, tz: 'UTC', occurred_at: today + 'T00:00:00+00:00', title: 'Fixture day', body: 'Fixture journal text.', tags: [], revision: 1 }];
  let noteWritesAvailable = true, recordSearchAvailable = true, artifactsAvailable = true;
  function broadcast(op: Change['op'], t: Task) {
    changes.push({ cursor: String(startCursor + BigInt(changes.length + 1)), op, id: t.id, at: t.updated_at });
    for (const send of pending.values()) send();
  }
  function external(id: string, title: string) {
    const t = tasks.get(id)!; t.title = title; t.revision++; t.updated_at = new Date().toISOString(); broadcast('changed', t);
  }
  function setAvailable(on: boolean) {
    available = on;
    if (!on) for (const r of pending.keys()) r.destroy();
  }
  function unsupported(r: ServerResponse, what: string, status = 400) {
    misses.push(what); error(r, status, 'brain fixture does not implement ' + what);
  }
  const sameDay = (t: Task, key: DateProp, day: string) => datePart(t.props[key]) === day;
  async function route(req: IncomingMessage, r: ServerResponse) {
    if (!available) { r.destroy(); return; }
    if (req.method === 'POST' && (req.url === '/v1/catchup/acknowledged' || req.url === '/v1/artifacts/answered')) {
      if (req.headers.authorization !== 'Bearer ' + ownerToken) return error(r, 403, 'only the owner acknowledges');
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const read = JSON.parse(Buffer.concat(chunks).toString()), at = closings.findIndex(n => n.id === read.id), made = artifacts.find(a => a.id === read.id);
      if (made) {
        if (made.written && !(Number(read.cursor) >= made.written)) return error(r, 409, 'it was written to since that list');
        if (req.url === '/v1/artifacts/answered') { if (made.state !== 'waits') return error(r, 404, 'it does not wait'); made.state = 'current'; }
        made.news = null; settled.push(`${read.id} ${read.answer ?? 'seen'}`);
        return json(r, 200, { id: read.id, at: new Date().toISOString() });
      }
      if (at < 0 || !read.cursor) return error(r, at < 0 ? 404 : 400, 'nothing to acknowledge');
      closings.splice(at, 1);
      return json(r, 200, { id: read.id, at: new Date().toISOString() });
    }
    if (req.headers.authorization !== 'Bearer ' + token) return error(r, 401, 'unknown brain token');
    const url = new URL(req.url!, origin), path = url.pathname, query = url.searchParams, method = req.method!;
    log.push({ method, path, query });
    if (method === 'GET' && (path === '/v1/search' || path === '/v1/titles')) {
      const q = query.get('q') ?? '';
      const limit = Number(query.get('limit') ?? 50);
      if (!Number.isInteger(limit) || limit < 1 || limit > 200) return unsupported(r, 'record limit');
      if (path === '/v1/titles') {
        if (q || query.get('kind') !== 'note' || [...query.keys()].some(k => !['q', 'kind', 'limit'].includes(k)))
          return unsupported(r, 'note title list parameters');
        return json(r, 200, { results: [held, otherHeld, imported].filter(n => visibleRecords.has(n.id)).slice(0, limit).map(({ id, kind, title, tags, updated_at, props, identifiers }) =>
          ({ id, kind, title, tags, updated_at, alias: null, path: props.sources?.[0] ?? null, org_id: identifiers[0]?.value ?? null })) });
      }
      if ([...query.keys()].some(k => !['q', 'limit'].includes(k))) return unsupported(r, 'record search parameters');
      if (!recordSearchAvailable) return error(r, 403, 'record search denied for the fixture credential');
      // Only the seeded searches, not an imitation of the Brain query parser.
      const results = q === RECORD_QUERY ? [record, related]
        : !q || q === '*' ? [...visibleRecords.values()]
        : [...visibleRecords.values()].filter(n => n.title.toLowerCase().includes(q.toLowerCase()));
      return json(r, 200, { results: results.slice(0, limit).map(({ id, kind, title, tags, trust, updated_at, body }) =>
        ({ id, kind, title, tags, trust, updated_at, snippet: q && q !== '*' ? body.split('\n', 1)[0] : null })) });
    }
    if (method === 'GET' && path === '/v1/artifacts') {
      if (!artifactsAvailable) return error(r, 404, `no route GET ${path}`);
      const offset = Number(query.get('offset') ?? 0), end = offset + 30;
      return json(r, 200, { results: artifacts.slice(offset, end), counts: {}, more: artifacts.length > end, seen: null, cursor: String(position) });
    }
    if (method === 'GET' && path === '/v1/catchup') return json(r, 200, { cursor: cursor(), more: false, changes: closings.map(({ id, title, at }) =>
      ({ at, node: { id, title, tags: ['closing-record'], acknowledged: null } })) });
    const closing = method === 'GET' && closings.find(n => path === '/v1/nodes/' + n.id);
    if (closing) return json(r, 200, closing);
    const identifier = /^\/v1\/nodes\/(org-id|markdown-id)(?::|%3a)([^/]+)$/i.exec(path);
    if (method === 'GET' && identifier) {
      if (url.search) return unsupported(r, 'record read parameters');
      const scheme = identifier[1], value = decodeURIComponent(identifier[2]!);
      const n = [...visibleRecords.values()].find(record => record.identifiers.some(i => i.scheme === scheme && i.value === value));
      return n ? json(r, 200, n) : error(r, 404, `no node with identifier ${scheme}:${value} within your clearance`);
    }
    const nodeRoute = /^\/v1\/nodes\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})(\/history)?$/.exec(path);
    if (nodeRoute && (method === 'GET' || (method === 'PATCH' && !nodeRoute[2]))) {
      if (url.search) return unsupported(r, 'record read/write parameters');
      const id = nodeRoute[1]!, n = visibleRecords.get(id);
      if (!n) return error(r, 404, `no node ${id} within your clearance`);
      if (method === 'GET') {
        if (!nodeRoute[2]) return json(r, 200, n);
        const revisions = [n, ...(priorRevisions.get(id) ?? [])].map(({ revision, kind, title, body, props, tags, trust, deleted_at, updated_at }) =>
          ({ revision, kind, title, body, props, tags, trust, deleted_at, written_at: updated_at }));
        return json(r, 200, { revisions });
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString()) as NoteWrite['body'];
      if (Object.keys(body).length !== 2 || typeof body.body !== 'string' || !Number.isSafeInteger(body.expect_revision))
        return unsupported(r, 'held note PATCH must send only body and expect_revision');
      noteWrites.push({ id, body });
      if (!noteWritesAvailable) return error(r, 503, 'fixture note writes unavailable');
      if (n.kind !== 'note') return error(r, 404, `no note ${id} within your clearance`);
      if (Object.hasOwn(n.props, 'sources')) return error(r, 409, 'this note is projected from its file by edwind');
      if (Object.hasOwn(n.props, 'page')) return error(r, 400, 'this note is an HTML page, whose text brain reads from it: change the page (html)');
      if (body.expect_revision !== n.revision) return error(r, 409, `node ${id} is at revision ${n.revision}, not ${body.expect_revision}; show it again and retry`);
      if (body.body !== n.body) externalNote(id, body.body);
      return json(r, 200, n);
    }
    const patch = /^\/v1\/tasks\/([0-9a-f-]{36})$/.exec(path), id = patch?.[1];
    if (method === 'GET' && path === '/v1/tasks') {
      if ([...query.keys()].some(k => !['state', 'tag', 'q', 'limit', 'offset'].includes(k))) return unsupported(r, 'task list parameters');
      const state = (query.get('state') ?? 'open').split(','), label = query.get('tag'), q = query.get('q');
      if (q !== null && q !== Q) return unsupported(r, 'search expression');
      if (state.some(k => !['open', 'closed', 'all', ...STATES].includes(k))) return error(r, 400, 'invalid task state');
      const anyDate = (t: Task) => [t.props.due, t.props.scheduled].filter(Boolean).sort()[0] || '9999';
      const rows = [...tasks.values()].filter(t => (state.includes('all') || state.includes(t.props.state) || state.includes(OPEN(t) ? 'open' : 'closed'))
        && (!label || t.tags.includes(tag(label))) && (!q || (/\brelease notes\b/i.test(t.title + '\n' + t.body) && !t.tags.includes('hidden'))));
      rows.sort((a, b) => Number(OPEN(b)) - Number(OPEN(a)) || (a.props.priority ?? 'B').localeCompare(b.props.priority ?? 'B')
        || anyDate(a).localeCompare(anyDate(b)) || a.title.localeCompare(b.title));
      const offset = Number(query.get('offset') ?? 0), limit = Number(query.get('limit') ?? rows.length);
      if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 0) return error(r, 400, 'invalid task pagination');
      if (repeatTaskPage && !label && !q && state.includes('all')) {
        // Simulate a server ignoring offset, but let a broken client exit at the third request.
        if (offset >= 2 * limit) return json(r, 200, { tasks: [] });
        for (let seq = 1000; rows.length < limit; seq++) {
          rows.push({ ...next, ...taskRef(seq), title: `Pagination probe ${seq}` });
        }
        return json(r, 200, { tasks: rows.slice(0, limit) });
      }
      return json(r, 200, { tasks: rows.slice(offset, offset + limit) });
    }
    if (method === 'GET' && path === '/v1/agenda') {
      if ([...query.keys()].some(k => !['from', 'days', 'tag'].includes(k))) return unsupported(r, 'agenda parameters (only stored dates are implemented)');
      const from = query.get('from') ?? today, days = Number(query.get('days') ?? 7), label = query.get('tag');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !Number.isFinite(Date.parse(from)) || !Number.isInteger(days) || days < 1 || days > 366) return error(r, 400, 'invalid agenda window');
      const rows = [...tasks.values()].filter(t => OPEN(t) && (!label || t.tags.includes(tag(label))));
      const overdue = rows.filter(t => (datePart(t.props.due ?? t.props.scheduled) ?? '9999') < from);
      const dated: { date: string; tasks: (Task & { why: string })[] }[] = [];
      for (let i = 0; i < days; i++) {
        const day = shift(from, i);
        const forDay = rows.flatMap(t => (['due', 'scheduled'] as const).filter(k => sameDay(t, k, day)).map(why => ({ ...t, why })));
        if (forDay.length) dated.push({ date: day, tasks: forDay });
      }
      return json(r, 200, { overdue, dated, next: rows.filter(t => t.props.state === 'next' && !t.props.due && !t.props.scheduled) });
    }
    if (method === 'GET' && path === '/v1/journal') {
      if ([...query.keys()].some(k => !['date', 'to', 'tz', 'limit'].includes(k))) return unsupported(r, 'journal parameters');
      const from = query.get('date')!, to = query.get('to') ?? from;
      const entries = journal.filter(e => e.date >= from && e.date <= to).map(({ body, ...e }) => ({ ...e, snippet: body.slice(0, 240) }));
      return json(r, 200, { entries, next_cursor: null });
    }
    if (method === 'GET' && path === '/v1/due') {
      if ([...query.keys()].some(k => !['limit', 'tz'].includes(k))) return unsupported(r, 'due parameters');
      const card = { id: taskRef(0x8160).id, front: 'Fixture question', back: 'Fixture answer', extra: null, decks: [], state: 'new', due_at: null,
        last_reviewed_at: null, reps: 0, lapses: 0, next: {} };
      return json(r, 200, { now: today, counts: { due: 0, new: 1, learning: 0, reviewed_today: 0, total: 1 }, cards: [card].slice(0, Number(query.get('limit') ?? 20)) });
    }
    if (method === 'GET' && path === '/v1/changes') {
      if ([...query.keys()].some(k => !['after', 'kind', 'wait', 'limit'].includes(k))) return unsupported(r, 'change feed parameters');
      const after = query.get('after');
      if (after === 'now') return json(r, 200, { cursor: cursor(), changes: [] });
      const wait = Number(query.get('wait')), limit = Number(query.get('limit') ?? Number.MAX_SAFE_INTEGER);
      if (!after || !/^\d+$/.test(after) || BigInt(after) < startCursor || BigInt(after) > BigInt(cursor()) || query.get('kind') !== 'task'
        || !Number.isInteger(wait) || wait <= 0 || wait > 50 || !Number.isSafeInteger(limit) || limit <= 0)
        return unsupported(r, 'change poll (requires original cursor, kind=task and a positive wait)');
      const start = Number(BigInt(after) - startCursor);
      const send = () => {
        pending.delete(r); clearTimeout(timer);
        const page = changes.slice(start, start + limit);
        const distinct = new Map<string, Change>();
        for (const change of page) { distinct.delete(change.id); distinct.set(change.id, change); }
        json(r, 200, { cursor: page.at(-1)?.cursor ?? after, changes: [...distinct.values()].map(({ id, ...change }) => ({ ...change, node: tasks.get(id)! })) });
      };
      const timer = setTimeout(send, wait * 1000);
      if (start < changes.length) return send();
      pending.set(r, send); biggestPollCount = Math.max(biggestPollCount, pending.size);
      r.once('close', () => { pending.delete(r); clearTimeout(timer); });
      return;
    }
    if ((method === 'POST' && path === '/v1/tasks') || (method === 'PATCH' && id)) {
      const len = req.headers['content-length'];
      if (!len || !/^\d+$/.test(len) || req.headers['transfer-encoding']) { r.setHeader('Connection', 'close'); return error(r, 411, 'Content-Length required'); }
      if (Number(len) > 2 * 1024 * 1024) { r.setHeader('Connection', 'close'); return error(r, 413, 'body too large'); }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const raw = Buffer.concat(chunks);
      if (raw.length !== Number(len)) return error(r, 400, 'wrong Content-Length');
      let body: Record<string, unknown>;
      try { body = JSON.parse(raw.toString('utf8')); } catch { return error(r, 400, 'invalid JSON'); }
      if (!body || typeof body !== 'object' || Array.isArray(body)) return error(r, 400, 'expected an object');
      writes.push({ body, bytes: raw.length });
      const fields = ['title', 'body', 'state', ...OPTIONAL_PROPS, ...(id ? ['add_tags', 'remove_tags', 'expect_revision'] : ['tags'])];
      if (Object.keys(body).some(k => !fields.includes(k))) return unsupported(r, 'task mutation field');
      if ((!id || 'title' in body) && (typeof body.title !== 'string' || !body.title.trim())) return error(r, 400, 'title must not be empty');
      if ('body' in body && typeof body.body !== 'string') return error(r, 400, 'body must be text');
      if ('state' in body && (typeof body.state !== 'string' || !STATES.includes(body.state))) return error(r, 400, 'invalid task state');
      if (body.priority != null && (typeof body.priority !== 'string' || !['A', 'B', 'C'].includes(body.priority))) return error(r, 400, 'invalid priority');
      for (const key of ['due', 'scheduled']) {
        const value = body[key];
        if (value != null && (typeof value !== 'string' || !DATE.test(value))) return error(r, 400, 'invalid task date');
      }
      for (const key of ['tags', 'add_tags', 'remove_tags']) {
        const value = body[key];
        if (key in body && (!Array.isArray(value) || value.some(t => typeof t !== 'string'))) return error(r, 400, 'expected tag array');
      }
      if (body.title === 'Credential refusal probe') return error(r, 400, 'fixture refused credential ' + token);
      const current = id ? tasks.get(id) : undefined;
      if (id && !current) return error(r, 404, 'task not found');
      if (current && !Number.isInteger(body.expect_revision)) return unsupported(r, 'PATCH without strict expect_revision');
      if (current && body.expect_revision !== current.revision) return error(r, 409, `${CONFLICT} ${current.revision}`);
      const removed = tags((body.remove_tags as string[]) ?? []);
      if (current?.tags.includes('restricted') && removed.includes('restricted')) return error(r, 403, HIDING_REFUSAL);
      const t = current ?? create(body.title as string, { state: 'todo' }, body.tags as string[] | undefined, body.body as string | undefined);
      if (typeof body.title === 'string') t.title = body.title;
      if (typeof body.body === 'string') t.body = body.body;
      if (typeof body.state === 'string') t.props.state = body.state;
      for (const key of OPTIONAL_PROPS) {
        const value = body[key];
        if (value === null) delete t.props[key]; else if (typeof value === 'string') t.props[key] = value;
      }
      t.tags = tags([...t.tags, ...((body.add_tags as string[]) ?? [])]).filter(k => !removed.includes(k));
      const completed = !OPEN(t);
      if (completed) t.props.closed = today; else delete t.props.closed;
      let outcome: { date_list_ended?: true; warning?: string } = {};
      if (completed && t === ended) {
        t.props.last_done = today; t.props.date_list_exhausted_through = today; outcome = { date_list_ended: true };
      } else if (completed && t === repeated) {
        delete t.props.closed; t.props.state = 'todo'; t.props.last_done = today;
        t.props.scheduled = tomorrow; t.body = '- [ ] same step'; outcome = { warning: WARNING };
      }
      if (current) t.revision++;
      t.updated_at = new Date().toISOString(); broadcast(current ? 'changed' : 'created', t);
      return json(r, current ? 200 : 201, { ...t, ...outcome });
    }
    unsupported(r, method + ' ' + path, 404);
  }
  const server = http.createServer((req, r) => {
    route(req, r).catch(e => { misses.push(String(e.message)); if (!r.headersSent && !r.destroyed) error(r, 500, 'fixture failed'); });
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, loopback, resolve); });
  const { address, port } = server.address() as AddressInfo;
  const origin = `http://${address}:${port}`;
  const close = () => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
  return { url: origin, ownerToken, closings, artifacts, rewrite, settled, close, setAvailable, log, writes, misses, external, tasks, Q, CONFLICT, today, yesterday, tomorrow,
    repeatTaskPage: (on: boolean) => { repeatTaskPage = on; },
    record, related, hidden, held, otherHeld, imported, externalNote, makePage, forgetRecord: (id: string) => { visibleRecords.delete(id); }, noteWrites,
    setNoteWritesAvailable: (on: boolean) => { noteWritesAvailable = on; },
    setRecordSearchAvailable: (on: boolean) => { recordSearchAvailable = on; },
    setArtifactsAvailable: (on: boolean) => { artifactsAvailable = on; },
    old, now, upcoming, next, closed, ended, repeated, long, maxPolls: () => biggestPollCount, activePolls: () => pending.size };
}
