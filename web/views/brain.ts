import { appPath } from '../core/urls';
import { hFetch } from '../places/filesystem';

// Workbench's task-only, same-origin Brain interface. Reads are snapshots; writes
// name the revision that was edited and are never retried by the client.
export type BrainTask = {
  id: string; number: string; revision: number; title: string; body?: string; tags: string[];
  props: { state: string; priority?: string | null; due?: string | null; scheduled?: string | null };
  owner?: string; owner_title?: string; created_by?: string; created_by_title?: string; why?: string; warning?: string; date_list_ended?: boolean;
};
type BrainAgenda = { overdue: BrainTask[]; dated: Record<string, BrainTask[]>; next: BrainTask[] };
export type BrainFields = { title?: string; body?: string; state?: string; priority?: string | null; due?: string | null; scheduled?: string | null; tags?: string[]; add_tags?: string[]; remove_tags?: string[] };
export type BrainFilter = { q: string; tag: string; state: string };
export class BrainHttpError extends Error {
  readonly code: string; readonly status: number;
  constructor(message: string, code: string, status: number) { super(message); this.code = code; this.status = status; }
}
async function request<T>(path: string, method = 'GET', body?: BrainFields & { expect_revision?: number }, signal?: AbortSignal): Promise<T> {
  const r = await hFetch(null, '/api/brain/' + path, { method, signal, ...(body && { body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } }) });
  const value = await r.json().catch(() => null);
  if (!r.ok || !value) throw new BrainHttpError(value?.error || 'brain is unavailable', value?.code || '', r.status);
  return value;
}
export const brainClient = {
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
  agenda(from: string, days: number, tag?: string) {
    const params = new URLSearchParams({ from, days: String(days) });
    if (tag) params.set('tag', tag);
    return request<BrainAgenda>('agenda?' + params);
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
