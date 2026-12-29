import { appPath } from '../core/urls';
import { hFetch } from '../places/filesystem';

// second-brain, over Workbench's server, which holds the keys. A record is free JSON: only
// the fields that a view needs are read, and none has to be there or to be of the right kind.
export type Row = {
  id: string; title: string; place: string; at?: string; tags: string[]; change: number; gone?: boolean;
  made_by?: string; made_at?: string; changed_by?: string; changed_at?: string;
  base: number; cut?: boolean; body: JsonObject;
};
export type Link = { field: string; written: string; to: string; is: string[]; title?: string; tags?: string[] };
export type Backlink = { id: string; title: string; field: string; tags?: string[] };
export type Version = { change: number; changed_by: string; changed_at: string; gone?: boolean; body: JsonObject };
export type BrainRecord = Row & { text?: string; links: Link[]; linked_by: Backlink[]; thread: Row[]; more_in_thread?: boolean; versions?: Version[] };
export type Found = { records: Row[]; more: boolean };
export type Filter = { q: string; tag: string; state: string };
export type Agenda = { overdue: Row[]; dated: Record<string, (Row & { why: string })[]>; next: Row[] };
export type Mark = { id: string | null; by: string[]; until: string | null; base: number | null };
export type Change = { ids: string[]; tags: string[] };
type Param = Record<string, string | number | string[]>;

export class BrainHttpError extends Error {
  readonly code: string; readonly status: number;
  constructor(message: string, code: string, status: number) { super(message); this.code = code; this.status = status; }
}
/* A read without an answer by then counts as failed. A save has no such limit: it may have been taken. */
const ANSWER_MAX = 60 * 1000;
async function request<T>(path: string, body?: object, signal?: AbortSignal): Promise<T> {
  if (!body) signal = AbortSignal.any([AbortSignal.timeout(ANSWER_MAX), ...(signal ? [signal] : [])]);
  const r = await hFetch(null, '/api/brain/' + path, { method: body ? 'POST' : 'GET', signal, mode: 'same-origin', redirect: 'error', cache: 'no-store',
    ...(body && { body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } }) });
  const value = await r.json().catch(() => null);
  if (!r.ok || !value) throw new BrainHttpError(value?.error || 'second-brain is unavailable', value?.code || '', r.status);
  return value;
}
const query = (params: Param) => {
  const q = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) for (const v of [value].flat()) q.append(key, String(v));
  return q;
};
const whole = (r: Row): Row => ({ ...r, title: r.title || '', tags: r.tags ?? [], body: r.body ?? {} });

/** The words of a field that may hold anything. */
export const word = (value: unknown): string => typeof value === 'string' ? value : value == null ? '' : JSON.stringify(value);
/** An object of a field that may hold anything. */
export const part = (value: unknown): JsonObject => value && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : {};
export const list = (value: unknown): string[] => (Array.isArray(value) ? value : [value]).filter(v => typeof v === 'string');
/** What a record is called in a list, whatever it lacks. */
export const titleOf = (r: { id: string; title?: string }) => r.title || r.id;
export const confirmed = (r: Row) => r.body.confirmed === true || r.body.trust === 'owner';
/** Plain text is edited here. Whether this page's key may change it, the service says at a save. */
export const editable = (r: Row) => r.place === 'document' && !r.gone && r.body.format !== 'html' && (r.body.text === undefined || typeof r.body.text === 'string');
/** The text to read; of a page, the words on it. */
export function readable(r: Row & { text?: string }): string {
  const text = r.text ?? word(r.body.text);
  if (r.body.format !== 'html') return text;
  const page = new DOMParser().parseFromString(text, 'text/html');
  for (const e of page.querySelectorAll('script, style, template')) e.remove();
  return (page.body.textContent || '').replace(/[^\S\n]*\n\s*\n\s*/g, '\n\n').trim();
}

/** What was typed into a search: `tag:x` and `-tag:x`, and words as the service reads them. */
export function typed(q: string): { words?: string; tag: string[] } {
  const tag: string[] = [], words = q.replace(/(^|\s)(-?)tag:(\S+)/g, (_, before, not, name) => { tag.push(not + name); return before; }).trim();
  return { tag, ...(words && { words }) };
}

export const stateOf = (r: Row) => word(r.body.state).toLowerCase() || (r.body.resolved ? 'done' : 'todo');
export const closed = (r: Row) => !!r.body.resolved || ['done', 'cancelled'].includes(stateOf(r));
/* Only a date, so that an issue with other words there still comes up as one without. */
const day = (r: Row, field: string) => /^\d{4}-\d\d-\d\d/.exec(word(r.body[field]))?.[0] ?? '';
const dayAfter = (from: string, n: number) => new Date(Date.parse(from) + n * 86400000).toISOString().slice(0, 10);
function byUrgency(a: Row, b: Row): number {
  const first = (r: Row) => [day(r, 'due'), day(r, 'scheduled')].filter(Boolean).sort()[0] || '9999', rank = (r: Row) => word(r.body.priority) || 'B';
  return Number(closed(a)) - Number(closed(b)) || rank(a).localeCompare(rank(b)) || first(a).localeCompare(first(b)) || a.title.localeCompare(b.title);
}

const PAGE = 1000;
export const brainClient = {
  async find(params: Param, signal?: AbortSignal): Promise<Row[]> {
    return (await request<{ found: Row[] }>('find?' + query(params), undefined, signal)).found.map(whole);
  },
  /** All that fits, however many; a record that moves in the list meanwhile is there once. */
  async all(params: Param, signal?: AbortSignal): Promise<Row[]> {
    const rows = new Map<string, Row>();
    for (let skip = 0; ; skip += PAGE) {
      const page = await this.find({ ...params, limit: PAGE, skip }, signal);
      for (const r of page) rows.set(r.id, r);
      if (page.length < PAGE) return [...rows.values()];
    }
  },
  async show(ref: string, signal?: AbortSignal): Promise<BrainRecord> {
    const r = await request<BrainRecord>('show/' + encodeURIComponent(ref) + '?versions=1&cut=2000', undefined, signal);
    return { ...r, ...whole(r), thread: r.thread.map(whole) };
  },
  /** `base` is of the record as it was read, so that nothing newer is written over. A new one sent again with its `id` is made once. */
  async save(change: { id: string; body: JsonObject } | { ref: string; base: number; set: JsonObject }): Promise<{ id: string; change: number }> {
    return request('save', change);
  },
  /** One page of a search in all that may be read here, but for the mark that Workbench keeps for itself. */
  async search(q: string, signal?: AbortSignal): Promise<Found> {
    const limit = 50, records = await this.find({ ...typed(q), full: 1, cut: 240, limit: limit + 1 }, signal);
    return { records: records.slice(0, limit).filter(r => !list(r.body.names).includes('seen-until')), more: records.length > limit };
  },
  async notes(signal?: AbortSignal): Promise<Found> {
    const limit = 200, records = await this.find({ tag: 'note', full: 1, cut: 240, limit: limit + 1 }, signal);
    return { records: records.slice(0, limit), more: records.length > limit };
  },
  /** Issues, the open ones and the most urgent first. */
  async issues({ q, tag, state }: Filter, signal?: AbortSignal): Promise<Row[]> {
    const { words, tag: tags } = typed(q), params: Param = { tag: ['issue', ...tags, ...(tag ? [tag.replace(/^#/, '')] : [])], full: 1 };
    if (words) params.words = words;
    const rows = await this.all(params, signal);
    return rows.filter(r => !state || (state === 'open' || state === 'closed' ? closed(r) === (state === 'closed') : stateOf(r) === state)).sort(byUrgency);
  },
  /** Open issues by day: what is late, what each day brings, and what comes next without a date. */
  async agenda(from: string, days: number, filter: Filter = { q: '', tag: '', state: '' }, signal?: AbortSignal): Promise<Agenda> {
    const open = (await this.issues(filter, signal)).filter(r => !closed(r)), dated: Agenda['dated'] = {};
    for (let i = 0; i < days; i++) {
      const date = dayAfter(from, i), rows = open.flatMap(r => {
        const why = ['due', 'scheduled'].filter(field => day(r, field) === date).join('+');
        return why ? [{ ...r, why }] : [];
      });
      if (rows.length) dated[date] = rows;
    }
    return { overdue: open.filter(r => (day(r, 'due') || day(r, 'scheduled') || '9999') < from), dated,
      next: open.filter(r => stateOf(r) === 'next' && !day(r, 'due') && !day(r, 'scheduled')) };
  },
  async journal(date: string, to = date, signal?: AbortSignal): Promise<Row[]> {
    const of = (r: Row) => word(part(r.body.journal).date);
    return (await this.all({ has: 'journal', full: 1, cut: 240 }, signal)).filter(r => of(r) >= date && of(r) <= to)
      .sort((a, b) => of(a).localeCompare(of(b)) || word(a.body.occurred_at).localeCompare(word(b.body.occurred_at)));
  },
  /** The flashcards to review now, as the helper `cards` gives them. */
  due(limit = 20, signal?: AbortSignal): Promise<JsonObject> {
    return request('due?' + query({ limit, tz: Intl.DateTimeFormat().resolvedOptions().timeZone }), undefined, signal);
  },
  mark(): Promise<Mark> { return request('seen'); },
  /** The owner has seen the record as it was read, dealt with its question, or moves the mark on. */
  async seen(ref: string, base: number, more: { until?: string; answered?: { question: string; answer: 'answered' | 'not needed' } } = {}): Promise<void> {
    await request('seen', { ref, base, ...more });
  },
  /** Calls back when the service comes or goes, and with each change. */
  follow(notify: (up: boolean, change?: Change) => void): EventSource {
    const feed = new EventSource(appPath('/api/brain/changes'));
    feed.addEventListener('brain', (e: MessageEvent<string>) => notify(e.data === 'up'));
    feed.addEventListener('changed', (e: MessageEvent<string>) => notify(true, JSON.parse(e.data)));
    feed.onerror = () => notify(false);
    return feed;
  },
};
