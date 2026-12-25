import { readNumber } from '../core/number';

// The public address vocabulary. Values describe data, never actions or live objects.
const fields: Record<string, readonly string[]> = {
  file: ['path', 'line?', 'pos?'], page: ['id', 'pos?'], buffer: ['id'], scratch: ['id'],
  'process-list': [],
  brain: ['id'], agenda: ['arrangement', 'from?', 'days?'], 'task-capture': ['text', 'path?', 'page?', 'pos', 'tags?'],
  'brain-search': ['q'], 'org-id': ['id'], 'markdown-id': ['id'], 'held-note': ['id'], 'held-notes': [],
  session: ['sid', 'source?', 'epoch?'], observed: ['id'], 'agent-row': ['id'],
  'agent-tree': ['id', 'agent?', 'node?'],
  node: ['id'], deck: ['id'], artifact: ['id'], address: ['addr', 'select?'],
};

/** What the Records view opens. */
export const recordTargets = ['brain', 'brain-search', 'held-notes', 'held-note', 'org-id', 'markdown-id'] as const;

export function validBrainId(id: unknown): id is string {
  return typeof id === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id);
}

// Keep the service's Unicode character bound; never truncate into a different lookup.
export function validBrainQuery(q: unknown): q is string {
  return typeof q === 'string' && q.length <= 400 && q.isWellFormed() &&
    !q.includes('\0') && (q.length <= 200 || [...q].length <= 200);
}
export function validOrgId(id: unknown): id is string {
  return validBrainQuery(id) && !!id && !/[\s/\\?#%\u0000-\u001f\u007f-\u009f]/u.test(id);
}

export type BrainIdScheme = 'org-id' | 'markdown-id';
export function validMarkdownId(id: unknown): id is string {
  return typeof id === 'string' && id.length <= 200 && /^[\w-]+$/.test(id);
}

export function validAgendaDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^(?!0000)\d{4}-\d\d-\d\d$/.test(value)) return false;
  const date = new Date(value);
  return Number.isFinite(+date) && date.toISOString().slice(0, 10) === value;
}

export function validAgendaRange(from: string, days: number): boolean {
  return validAgendaDate(from) && Number.isInteger(days) && days >= 1 && days <= 31 &&
    new Date(Date.parse(from) + (days - 1) * 86400000).getUTCFullYear() <= 9999;
}

// One literal tag, using the same vocabulary as quick capture's #tag.
export function validBrainTag(tag: unknown): tag is string {
  return typeof tag === 'string' && /^(?![+.-])[^\s"(),:\p{C}]{1,64}$/u.test(tag);
}

function validCaptureTags(tags: unknown): boolean {
  if (!Array.isArray(tags) || tags.length > 32) return false;
  let index = 0;
  for (const key in tags) if (Object.hasOwn(tags, key)) {
    if (key !== String(index++) || !validBrainTag(tags[key])) return false;
  }
  return index === tags.length;
}

// These fields also occur in stored task prose. Revalidate them before offering
// a return link: they describe a location here, never a service URL or credential.
export function validTaskSource(t: JsonObject): boolean {
  if (!Object.hasOwn(t, 'pos') || typeof t.pos !== 'number' || !Number.isSafeInteger(t.pos) || t.pos < 0 ||
      Object.hasOwn(t, 'path') === Object.hasOwn(t, 'page')) return false;
  const address = t.path ?? t.page;
  return typeof address === 'string' && address.length > 0 && address.length <= 8192 &&
    !/[\u0000-\u001f\u007f]/.test(address) && !/^(?:\s*[a-z][\w+.-]*:|[\\/]{2})/i.test(address);
}

export function targetKind(target: JsonObject): string {
  if (!target || typeof target !== 'object' ||
      (Object.getPrototypeOf(target) !== null && Object.getPrototypeOf(target) !== Object.prototype) ||
      !Object.hasOwn(target, 'kind') || typeof target.kind !== 'string' || !Object.hasOwn(fields, target.kind)) {
    throw new Error('Expected a view target with a known kind');
  }
  const schema = fields[target.kind];
  for (const key of Object.keys(target)) {
    if (key === 'kind') continue;
    if (key.endsWith('?') || (!schema.includes(key) && !schema.includes(key + '?'))) throw new Error(`Unexpected ${target.kind} field: ${key}`);
    const value = target[key];
    const valid = key === 'days' ? typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 31
      : key === 'epoch' || key === 'pos' || key === 'line' ? typeof value === 'number' && Number.isSafeInteger(value) && value >= (key === 'line' ? 1 : 0)
      : key === 'q' ? validBrainQuery(value)
      : key === 'tags' ? validCaptureTags(value)
      : typeof value === 'string' && (value.length > 0 || key === 'text') && value.length <= 8192 && !value.includes('\0');
    if (!valid) throw new Error(`Invalid ${target.kind} field: ${key}`);
  }
  for (const key of schema) if (!key.endsWith('?') && !Object.hasOwn(target, key)) throw new Error(`Missing ${target.kind} field: ${key}`);
  if ((target.kind === 'brain' || target.kind === 'held-note') && !validBrainId(target.id))
    throw new Error('Expected the full Brain record ID.');
  if (target.kind === 'agent-tree' && !/^[\w-]+$/.test(target.id as string) && !readNumber(target.id as string)) throw new Error('Invalid observed session ID.');
  if (target.kind === 'org-id' && !validOrgId(target.id)) throw new Error('Invalid Org identifier.');
  if (target.kind === 'markdown-id' && !validMarkdownId(target.id)) throw new Error('Invalid Markdown identifier.');
  if (target.kind === 'agenda') {
    if (target.arrangement !== 'columns' && target.arrangement !== 'week' && target.arrangement !== 'open-tasks-by-state')
      throw new Error('Unknown task arrangement');
    if (target.from !== undefined && !validAgendaRange(target.from as string, (target.days ?? 7) as number))
      throw new Error('Invalid agenda date range');
  }
  if (target.kind === 'task-capture' && !validTaskSource(target))
    throw new Error('Task capture needs one local file path or page ID and a position');
  if (target.kind === 'file' && target.line !== undefined && target.pos !== undefined)
    throw new Error('A file target takes a line or a position, not both');
  return target.kind;
}
