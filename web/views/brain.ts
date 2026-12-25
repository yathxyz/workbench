import { appPath } from '../core/urls';
import { hFetch } from '../places/filesystem';
import { validBrainId, type BrainIdScheme } from './targets';

// Workbench's same-origin Brain interface. Reads are snapshots; writes name
// the revision that was edited and are never retried by the client.
export type BrainTask = {
  id: string; number: string; revision: number; title: string; body?: string; tags: string[];
  props: { state: string; priority?: string | null; due?: string | null; scheduled?: string | null };
  owner?: string; owner_title?: string; created_by?: string; created_by_title?: string; why?: string; warning?: string; date_list_ended?: boolean;
};
type BrainAgenda = { overdue: BrainTask[]; dated: Record<string, BrainTask[]>; next: BrainTask[] };
type BrainJournal = {
  entries: { id: string; date: string; occurred_at: string; title: string | null; body: string; truncated: boolean }[]; truncated: boolean;
};
type BrainDue = {
  counts: { due: number; new: number; learning: number; reviewed_today: number; total: number };
  cards: { id: string; front: string | null; back: string | null; decks: { id: string; title: string | null }[]; state: 'new' | 'learning' | 'review'; due_at: string | null }[];
};
export type BrainFields = { title?: string; body?: string; state?: string; priority?: string | null; due?: string | null; scheduled?: string | null; tags?: string[]; add_tags?: string[]; remove_tags?: string[] };
export type BrainFilter = { q: string; tag: string; state: string };
export type BrainRecordRow = {
  id: string; kind: string; title: string | null; tags: string[]; trust: string; updated_at: string; snippet?: string | null;
};
export type BrainRecordList = { records: BrainRecordRow[]; truncated: boolean };
export type BrainRecordLink = { id: string; kind: string; title: string | null; rel: string; forward: boolean };
export type BrainRecord = BrainRecordRow & {
  body: string; revision: number; held: boolean; page: boolean; links: BrainRecordLink[];
  history: { revision: number; title: string | null; trust: string; written_at: string }[] | null;
};
export type HeldNote = BrainRecord & { held: true; kind: 'note' };
export const isHeldNote = (record: BrainRecord): record is HeldNote => record.held === true && record.kind === 'note';

export class BrainHttpError extends Error {
  readonly code: string; readonly status: number;
  constructor(message: string, code: string, status: number) { super(message); this.code = code; this.status = status; }
}
async function request<T>(path: string, method = 'GET', body?: object, signal?: AbortSignal): Promise<T> {
  const r = await hFetch(null, '/api/brain/' + path, { method, signal, mode: 'same-origin', redirect: 'error',
    ...(body && { body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } }) });
  const value = await r.json().catch(() => null);
  if (!r.ok || !value) throw new BrainHttpError(value?.error || 'brain is unavailable', value?.code || '', r.status);
  return value;
}
async function recordRequest(route: 'records' | 'held-notes', id: string, signal?: AbortSignal, edit?: { body: string; expect_revision: number }): Promise<BrainRecord> {
  if (!validBrainId(id)) throw new Error('Expected the full Brain record ID.');
  const record = await request<BrainRecord>(route + '/' + id.toLowerCase(), edit ? 'PATCH' : 'GET', edit, signal);
  if (!validBrainId(record.id) || record.id.toLowerCase() !== id.toLowerCase()) throw new Error('Brain returned a different record.');
  return record;
}
const timeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
export const brainClient = {
  records(q: string, signal?: AbortSignal): Promise<BrainRecordList> {
    return request('records?' + new URLSearchParams({ q }), 'GET', undefined, signal);
  },
  record(id: string, signal?: AbortSignal): Promise<BrainRecord> {
    return recordRequest('records', id, signal);
  },
  async recordByIdentifier(scheme: BrainIdScheme, value: string, signal?: AbortSignal): Promise<BrainRecord> {
    const record = await request<BrainRecord>(`records/by-${scheme}?` + new URLSearchParams({ value }), 'GET', undefined, signal);
    if (!validBrainId(record.id)) throw new Error('Brain returned a record without a full ID.');
    return record;
  },
  heldNotes(signal?: AbortSignal): Promise<BrainRecordList> {
    return request('held-notes', 'GET', undefined, signal);
  },
  async saveHeldNote(id: string, body: string, expectRevision: number): Promise<HeldNote> {
    const record = await recordRequest('held-notes', id, undefined, { body, expect_revision: expectRevision });
    if (!isHeldNote(record)) throw new Error('Brain did not return a held note.');
    return record;
  },
  async tasks({ q, tag, state }: BrainFilter, signal?: AbortSignal) {
    const limit = 100, params = new URLSearchParams({ state: state || 'all', limit: String(limit) });
    if (q) params.set('q', q);
    if (tag) params.set('tag', tag);
    const tasks = new Map<string, BrainTask>();   // Pages can overlap if the order changes mid-read.
    for (let offset = 0; ; offset += limit) {
      params.set('offset', String(offset));
      const page = (await request<{ tasks: BrainTask[] }>('tasks?' + params, 'GET', undefined, signal)).tasks;
      const previousSize = tasks.size;
      for (const task of page) tasks.set(task.id, task);
      const truncated = page.length > 0 && tasks.size === previousSize;
      if (truncated || page.length < limit) return { tasks: [...tasks.values()], truncated };
    }
  },
  agenda(from: string, days: number, tag?: string, signal?: AbortSignal) {
    const params = new URLSearchParams({ from, days: String(days) });
    if (tag) params.set('tag', tag);
    return request<BrainAgenda>('agenda?' + params, 'GET', undefined, signal);
  },
  journal(date: string, to?: string, signal?: AbortSignal) {
    const params = new URLSearchParams({ date, tz: timeZone() });
    if (to) params.set('to', to);
    return request<BrainJournal>('journal?' + params, 'GET', undefined, signal);
  },
  due(limit?: number, signal?: AbortSignal) {
    const params = new URLSearchParams({ tz: timeZone() });
    if (limit) params.set('limit', String(limit));
    return request<BrainDue>('due?' + params, 'GET', undefined, signal);
  },
  saveTask(fields: BrainFields, base?: Pick<BrainTask, 'id' | 'revision'>) {
    return base ? request<BrainTask>('tasks/' + encodeURIComponent(base.id), 'PATCH', { ...fields, expect_revision: base.revision })
      : request<BrainTask>('tasks', 'POST', fields);
  },
  onTasksChanged(notify: (up: boolean) => void) {
    const feed = new EventSource(appPath('/api/brain/changes'));
    feed.addEventListener('tasks', (e: MessageEvent<string>) => notify(e.data === 'ready' || e.data === 'changed'));
    feed.onerror = () => notify(false);
    return feed;
  },
};
