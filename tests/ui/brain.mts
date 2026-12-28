import http from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

// A small second brain in memory: the part of its API.md that Workbench uses, with the same
// rules and the same words in its refusals. `conform.mts` asks this one and a real one the same.
export type Body = { [field: string]: any };
type State = { change: number; changed_by: string; changed_at: string; gone: boolean; body: Body };
/** A record with its document; `text` is what a file that is no document says. */
export type Doc = State & { id: string; place: string; at?: string; text?: string; moved: number; made_by: string; made_at: string; versions: State[] };
type Made = { id?: string; by?: string; at?: string; gone?: boolean; place?: string; address?: string; text?: string };

const DAY = 86400000;
const ASIDE = ['message', 'session', 'log', 'agent', 'person', 'process', 'card-review'];
/** A tag that hides, which the key of Workbench sees; and one that it does not. */
export const PRIVATE = 'prv', SECRET = 'log';
export const UNSAFE_TITLE = '<img data-brain-probe src=x> literal title';
export const UNSAFE_BODY = '<svg data-brain-probe onload="window.__xss=1"></svg>\nLiteral task body.';
export const HIDING_REFUSAL = `this is hidden by the tag "${PRIVATE}", and only the owner opens it`;
export const CONFLICT = 'somebody changed this since you read it; read it again and save on top of that';
export const RECORD_QUERY = '"records café" -tag:secret';
export const RECORD_PROBE_URL = 'https://brain-record-probe.invalid/record';
/** Where the page asks for all tasks, filtered or not, in its own URL and in the service's. */
export const TASK_LIST = /\/find\?tag=issue&.*\bfull=1\b/;
/** The end of an ID, which is a reference too. */
export const short = (d: { id: string }) => d.id.slice(-8);
export const shift = (day: string, days: number) => new Date(Date.parse(day + 'T00:00:00Z') + days * DAY).toISOString().slice(0, 10);
export const idOf = (seq: number) => '0194a000-0000-7000-8000-' + seq.toString(16).padStart(12, '0');

class Refusal extends Error {
  readonly status: number; readonly more?: unknown;
  constructor(status: number, message: string, more?: unknown) { super(message); this.status = status; this.more = more; }
}
const isObject = (v: unknown): v is Body => !!v && typeof v === 'object' && !Array.isArray(v);
const list = (v: unknown): string[] => (Array.isArray(v) ? v : [v]).filter(x => typeof x === 'string');
const same = (a: unknown, b: unknown): boolean => a === b || !!a && !!b && typeof a === 'object' && typeof b === 'object' && Array.isArray(a) === Array.isArray(b)
  && Object.keys(a).length === Object.keys(b).length && Object.entries(a).every(([k, v]) => same(v, (b as Body)[k]));
/* As jsonb @>: every field and every member of a list is there. */
const holds = (all: unknown, part: unknown): boolean => Array.isArray(part) ? Array.isArray(all) && part.every(p => all.some(a => holds(a, p)))
  : isObject(part) ? isObject(all) && Object.entries(part).every(([k, v]) => k in all && holds(all[k], v)) : same(all, part);
const words = (text: string): string => ' ' + (text.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).join(' ') + ' ';
/* Quoted phrases, words, and either with a minus. Stems of words are not known here. */
const says = (text: string, q: string) => [...q.matchAll(/(-?)(?:"([^"]*)"|(\S+))/g)].every(([, not, phrase, word]) => words(text).includes(words(phrase ?? word!)) === !not);
const cutTo = (body: Body, n: number): { body: Body; cut?: true } => n > 0 && typeof body.text === 'string' && [...body.text].length > n
  ? { body: { ...body, text: [...body.text].slice(0, n).join('') }, cut: true } : { body };

export async function startBrain(token: string, loopback: string) {
  /* Both in the name of the owner, so what the owner confirmed can be edited and text of their own stays seen. */
  const ownerToken = token + '-owner', keys: Record<string, { may?: string[] }> = { [token]: {}, [ownerToken]: { may: ['seen', 'answered'] } };
  const docs = new Map<string, Doc>(), misses: string[] = [];
  const log: { method: string; path: string; query: URLSearchParams }[] = [];
  /** What was asked to be saved, refused or not, and by which key. */
  const saves: { by: string; save: Body; bytes: number }[] = [];
  const pending = new Map<ServerResponse, () => void>();
  /* Answers a request with a refusal instead; a test sets it. */
  const refusing: { request?: ((method: string, path: string, query: URLSearchParams) => string | undefined) | undefined } = {};
  let change = 0, seq = 0, available = true, biggestPollCount = 0;
  const start = Date.now(), today = new Date(start).toISOString().slice(0, 10), yesterday = shift(today, -1), tomorrow = shift(today, 1);

  const tagsOf = (d: Doc): string[] => d.body.tags ?? [];
  const thread = (d: Doc, seen = new Set<string>()): string[] => seen.has(d.id) ? [] : (seen.add(d.id), [...tagsOf(d), ...list(d.body.of).flatMap(id => docs.has(id) ? thread(docs.get(id)!, seen) : [])]);
  const visible = (d: Doc) => !thread(d).includes(SECRET);
  const titleOf = (d: Doc): string => d.body.title || String(d.body.text ?? '').split('\n', 1)[0]!.replace(/^[# ]+/, '').slice(0, 120) || d.at || '';
  const names = (d: Doc) => [...d.body.names ?? [], ...d.body.title ? [d.body.title] : []].map((n: string) => n.toLowerCase());
  const row = (d: Doc) => ({ id: d.id, title: titleOf(d), place: d.place, ...(d.at && { at: d.at }), ...(tagsOf(d).length && { tags: tagsOf(d) }), change: d.moved, ...(d.gone && { gone: true }),
    ...(d.place === 'document' && { made_by: d.made_by, made_at: d.made_at, changed_by: d.changed_by, changed_at: d.changed_at, base: d.change }) });
  const full = (d: Doc) => ({ ...row(d), ...(d.place === 'document' && { body: d.body }) });

  function find(ref: string): Doc {
    const fit = [...docs.values()].filter(d => visible(d) && (d.id === ref || d.id.endsWith(ref) && ref.length === 8 || !d.gone && names(d).includes(ref.toLowerCase())));
    const exact = fit.filter(d => d.id === ref), found = (exact.length ? exact : fit).sort((a, b) => b.moved - a.moved);
    if (!found.length) throw new Refusal(404, `there is no ${JSON.stringify(ref)}`);
    if (found.length > 1) throw new Refusal(409, `several nodes have the name ${JSON.stringify(ref)}; use an ID`, { ids: found.map(d => d.id).sort(), found: found.map(row) });
    return found[0]!;
  }
  function wrote(d: Doc): void {
    // What stands above it in the thread has changed too.
    const down = (id: string) => { for (const a of docs.values()) if (list(a.body.of).includes(id) && a.moved !== change) { a.moved = change; down(a.id); } };
    d.moved = change; down(d.id);
    for (const send of [...pending.values()]) send();
  }
  const clean = ({ tags, ...body }: Body): Body => ({ ...body, ...(tags?.length && { tags: [...new Set(tags as string[])].sort() }) });
  /** Puts a record there, as another program would. */
  function add(body: Body, { id = idOf(++seq), by = 'fixture-agent', at = new Date().toISOString(), gone = false, place = 'document', address, text }: Made = {}): Doc {
    const d: Doc = { id, place, ...(address && { at: address }), ...(text !== undefined && { text }), body: clean(body), change: ++change, moved: change, made_by: by, made_at: at, changed_by: by, changed_at: at, gone, versions: [] };
    docs.set(id, d); wrote(d); return d;
  }
  /** Changes one, as another program would. */
  function edit(id: string, set: Body, { by = 'fixture-agent', at = new Date().toISOString(), gone = false }: Made = {}): Doc {
    const d = docs.get(id)!, body = { ...d.body, ...set };
    for (const [field, value] of Object.entries(set)) if (value === null) delete body[field];
    if (d.body.seen && !('seen' in set) && ('text' in set || 'title' in set)) delete body.seen;
    d.versions.unshift({ change: d.change, changed_by: d.changed_by, changed_at: d.changed_at, gone: d.gone, body: d.body });
    Object.assign(d, { body: clean(body), change: ++change, changed_by: by, changed_at: at, gone });
    wrote(d); return d;
  }
  const hour = (n: number) => new Date(start - n * 3600000).toISOString();
  const seed = (body: Body, made: Made = {}) => add(body, { at: hour(2), ...made });
  /** What was there before, all seen. */
  const mark = seed({ title: 'What the owner has seen', names: ['seen-until'], seen: hour(1) }, { id: idOf(0x8000) });
  const issue = (title: string, body: Body = {}, tags: string[] = []) => seed({ title, state: 'todo', ...body, tags: ['issue', ...tags] });
  const old = issue('Overdue release notes', { priority: 'A', due: yesterday, text: 'Review the release notes.', names: ['task:20261201-151207'] }, ['release', PRIVATE]);
  const now = issue('Review release notes', { state: 'waiting', due: today, scheduled: today, waiting_on: 'the printer' }, ['release']);
  const upcoming = issue('Upcoming review', { priority: ' legacy ', scheduled: tomorrow + 'T10:00' }, ['release']);
  const next = issue('An undated next action', { state: 'next' });
  const closed = issue('Completed release notes', { state: 'done', resolved: hour(3) }, ['release']);
  issue(UNSAFE_TITLE, { state: 'hold', text: UNSAFE_BODY }, ['literal']);
  issue('Hidden release notes', {}, ['release', 'hidden']);
  issue('Release notes without release tag');
  const long = issue('X'.repeat(160));

  const recordTitle = `Records café <img data-record-probe src="${RECORD_PROBE_URL}">`;
  const related = seed({ title: recordTitle, text: 'The same title does not identify this record.', tags: ['reference'], names: ['org-id:' + idOf(0x8150)] }, { id: idOf(0x8151) });
  const record = seed({ title: 'Earlier café record title', tags: ['memory', 'literal'], confirmed: true, names: ['markdown-id:file-level-note'], colour: { of: 'the sea' },
    text: `<svg data-record-probe onload="window.__xss=1"></svg>\n[External](${RECORD_PROBE_URL})\n[Not an action](id:${related.id})\n<script>window.__xss=2</script>` }, { id: idOf(0x8150) });
  edit(record.id, { title: recordTitle }, { at: hour(2) });
  const hidden = seed({ title: 'Records café withheld from this key', text: 'Hidden record body', tags: ['memory', SECRET] }, { id: idOf(0x8152) });
  const held = seed({ title: 'Held travel list', text: 'First held note.\n', tags: ['note', 'fixture'] }, { id: idOf(0x8153) });
  const otherHeld = seed({ title: 'Held shopping list', text: 'Second held note.\n', tags: ['note'] }, { id: idOf(0x8154) });
  /** A note of another program, whose links are its own. */
  const imported = seed({ title: 'Projected source fixture', tags: ['note'], names: ['org-id:' + idOf(0x8156), 'markdown-id:' + record.id], text: `See [the record](id:${record.id}).` }, { id: idOf(0x8155), by: 'edwin' });
  seed({ title: 'Fixture day', text: 'Fixture journal text.', journal: { date: today, tz: 'UTC' }, occurred_at: today + 'T00:00:00+00:00', tags: ['note'] }, { id: idOf(0x8157) });

  function linksOf(d: Doc) {
    const out: { field: string; written: string; to: string }[] = [];
    for (const m of String(d.body.format === 'html' ? '' : d.body.text ?? '').matchAll(/\]\(id:([^)\s]+)\)/g)) out.push({ field: 'text', written: 'id:' + m[1], to: m[1]! });
    for (const [field, value] of Object.entries(d.body)) if (!['text', 'title', 'tags', 'names'].includes(field)) for (const v of list(value)) if (/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(v)) out.push({ field, written: 'id:' + v, to: v });
    return out.sort((a, b) => a.field.localeCompare(b.field) || a.to.localeCompare(b.to));
  }
  function show(d: Doc, query: URLSearchParams) {
    const cut = Number(query.get('cut')), all = [...docs.values()].filter(visible);
    return {
      ...full(d), ...(d.text !== undefined && { text: d.text }),
      links: linksOf(d).map(l => { const to = docs.get(l.to); return to && !to.gone && visible(to) ? { ...l, is: [to.id], title: titleOf(to), tags: tagsOf(to) } : { ...l, is: [] }; }),
      linked_by: all.filter(o => !o.gone && o.id !== d.id).sort((a, b) => b.moved - a.moved).flatMap(o => linksOf(o).filter(l => l.to === d.id).map(l => ({ id: o.id, title: titleOf(o), field: l.field, tags: tagsOf(o) }))),
      thread: all.filter(o => o !== d && !o.gone && under(o, d.id)).sort((a, b) => a.made_at.localeCompare(b.made_at) || a.moved - b.moved).map(o => ({ ...full(o), ...cutTo(o.body, cut) })),
      ...(query.has('versions') && d.versions.length && { versions: d.versions.filter(v => !(v.body.tags ?? []).includes(SECRET)).map(v => ({ change: v.change, changed_by: v.changed_by, changed_at: v.changed_at, ...(v.gone && { gone: true }), body: cutTo(v.body, cut).body })) }),
    };
  }
  const under = (d: Doc, id: string, seen = new Set<string>()): boolean => !seen.has(d.id) && !!seen.add(d.id) && list(d.body.of).some(of => of === id || docs.has(of) && under(docs.get(of)!, id, seen));
  function search(query: URLSearchParams) {
    const tags = query.getAll('tag'), want = tags.filter(t => !t.startsWith('-')), not = tags.filter(t => t.startsWith('-')).map(t => t.slice(1)), q = query.get('words')?.trim() ?? '';
    const where = query.has('where') ? JSON.parse(query.get('where')!) : null, without = [...query.getAll('without'), ...query.get('open') ? ['resolved'] : []];
    if (!where && !want.some(t => ASIDE.includes(t))) not.push(...ASIDE);
    const text = (d: Doc) => [titleOf(d), ...d.body.names ?? [], d.body.text ?? ''].join('\n');
    const fit = [...docs.values()].filter(d => visible(d) && (!d.gone || !!query.get('gone')) && want.every(t => tagsOf(d).includes(t)) && !not.some(t => tagsOf(d).includes(t))
      && query.getAll('has').every(f => f in d.body) && without.every(f => d.place === 'document' && !(f in d.body)) && (!where || holds(d.body, where))
      && d.moved > Number(query.get('since') ?? 0) && (!q || says(text(d), q)));
    fit.sort((a, b) => (q ? Number(says(titleOf(b), q)) - Number(says(titleOf(a), q)) : 0) || b.moved - a.moved || a.id.localeCompare(b.id));
    const skip = Number(query.get('skip') ?? 0), limit = Number(query.get('limit') ?? 30), fields = query.get('fields')?.split(',');
    return fit.slice(skip, skip + (limit > 0 && limit <= 1000 ? limit : 30)).map(d => d.place !== 'document' ? row(d)
      : fields ? { ...row(d), body: Object.fromEntries(Object.entries(d.body).filter(([f]) => fields.includes(f))) }
      : query.get('full') ? { ...row(d), ...cutTo(d.body, Number(query.get('cut') ?? 0)) } : row(d));
  }
  function save(by: { may?: string[] }, r: Body) {
    if (by.may && !Object.keys(r.set ?? {}).length) throw new Refusal(403, 'this key may not write documents');
    if (by.may && !(Object.keys(r.set!).every(f => by.may!.includes(f)))) throw new Refusal(403, `this key only sets [${by.may.map(f => JSON.stringify(f)).join(' ')}]`);
    if ((r.body === undefined) === (r.set === undefined) || r.id && r.ref || r.set && !r.ref) throw new Refusal(400, 'give body for a new document, ref, base and body to replace one, or ref and set to change fields');
    const d = r.ref ? find(r.ref) : null, had = d?.body ?? {};
    if (d && d.place !== 'document') throw new Refusal(400, `${d.id} is not a document; change the file itself`);
    if (r.set && !r.base) for (const f of Object.keys(r.set)) if (typeof had[f] === 'object') throw new Refusal(400, `${f} holds several values; give base, the state you read, so that nobody's addition is lost`);
    const body: Body = r.set ? { ...had, ...r.set } : { ...r.body };
    for (const f of Object.keys(body)) if (body[f] === null) delete body[f];
    if (d && (r.base ? r.base !== d.change : !r.set)) throw new Refusal(409, CONFLICT, { change: d.change, body: d.body });
    if (d?.gone) throw new Refusal(409, `${d.id} was taken away; restore it first`);
    if (body.tags !== undefined && !(Array.isArray(body.tags) && body.tags.every(t => typeof t === 'string' && t.trim()))) throw new Refusal(400, 'tags is a list of words');
    for (const f of ['text', 'title']) if (body[f] !== undefined && typeof body[f] !== 'string') throw new Refusal(400, `${f} is text`);
    const changed = [...new Set([...Object.keys(had), ...Object.keys(body)])].filter(f => !same(had[f], body[f]));
    for (const f of ['confirmed', 'seen', 'answered', 'trust']) if (changed.includes(f) && !by.may?.includes(f)) throw new Refusal(403, `only the owner changes ${JSON.stringify(f)}`);
    if (list(had.tags).includes(PRIVATE) && !list(body.tags).includes(PRIVATE)) throw new Refusal(403, HIDING_REFUSAL);
    if (d && !changed.length) return { id: d.id, change: d.change, same: true };
    const twice = r.id && docs.get(r.id);
    if (twice) { if (same((twice.versions.at(-1) ?? twice).body, clean(body))) return { id: twice.id, change: twice.change, same: true }; throw new Refusal(409, `the ID ${JSON.stringify(r.id)} is taken`); }
    const at = new Date().toISOString(), out = d ? edit(d.id, { ...Object.fromEntries(Object.keys(had).map(f => [f, null])), ...body, seen: body.seen ?? null }, { by: 'owner', at }) : add(body, { ...(r.id && { id: r.id }), by: 'owner', at });
    return { id: out.id, change: out.change };
  }

  const json = (r: ServerResponse, status: number, body: unknown) => { r.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body)); };
  const KNOWN: Record<string, string[]> = { find: ['words', 'tag', 'has', 'without', 'open', 'where', 'since', 'gone', 'full', 'fields', 'cut', 'skip', 'limit'], show: ['versions', 'cut'], changes: ['since', 'wait'], whoami: [], save: [], due: ['limit', 'tz'] };
  async function route(req: IncomingMessage, r: ServerResponse): Promise<void> {
    if (!available) { r.destroy(); return; }
    const key = keys[req.headers.authorization?.replace('Bearer ', '') ?? ''], url = new URL(req.url!, origin), query = url.searchParams, [, , what = '', ...rest] = url.pathname.split('/');
    if (!key) return json(r, 401, { error: 'this needs a key' });
    log.push({ method: req.method!, path: url.pathname, query });
    if (req.method !== (what === 'save' ? 'POST' : 'GET') || !KNOWN[what] || [...query.keys()].some(k => !KNOWN[what]!.includes(k))) {
      misses.push(req.method + ' ' + req.url); return json(r, 404, { error: 'the fixture does not know this request' });
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks), sent = what === 'save' ? JSON.parse(raw.toString()) : null;
    if (sent) saves.push({ by: key.may ? 'seen' : 'write', save: sent, bytes: raw.length });
    const refused = refusing.request?.(req.method!, url.pathname, query);
    if (refused !== undefined) return json(r, 403, { error: refused });
    if (what === 'whoami') return json(r, 200, { key: { name: 'owner', ...(!key.may && { sees: [PRIVATE] }) }, hiding: { [PRIVATE]: { seals: false }, [SECRET]: { seals: false } }, does_not_see: [SECRET] });
    if (what === 'save') return json(r, 200, save(key, sent));
    // The helper `cards` answers this one.
    if (what === 'due') return json(r, 200, { counts: { due: 0, new: 1, learning: 0, reviewed_today: 0, total: 1 }, cards: [{ id: idOf(0x8160), front: 'Fixture question', back: 'Fixture answer', decks: [], state: 'new', due_at: null }].slice(0, Number(query.get('limit') ?? 20)) });
    if (what === 'find') return json(r, 200, { found: search(query) });
    if (what === 'show') return json(r, 200, show(find(decodeURIComponent(rest.join('/'))), query));
    if (query.get('since') === 'now') return json(r, 200, { upto: change, changes: [] });
    const since = Number(query.get('since')), wait = Number(query.get('wait') ?? 0);
    const news = () => [...docs.values()].filter(d => d.moved > since && visible(d)).sort((a, b) => a.moved - b.moved || a.id.localeCompare(b.id));
    const send = (): void => {
      if (!news().length && Date.now() < until) return;
      pending.delete(r); clearTimeout(timer);
      json(r, 200, { upto: news().at(-1)?.moved ?? since, changes: news().map(row) });
    };
    const until = Date.now() + wait * 1000 - 5, timer = setTimeout(send, wait * 1000);
    pending.set(r, send); biggestPollCount = Math.max(biggestPollCount, pending.size);
    r.once('close', () => { pending.delete(r); clearTimeout(timer); });
    send();
  }
  const server = http.createServer((req, r) => {
    route(req, r).catch(e => {
      if (!(e instanceof Refusal)) misses.push(String(e.stack));
      if (!r.headersSent && !r.destroyed) json(r, e instanceof Refusal ? e.status : 500, { error: e instanceof Refusal ? e.message : 'fixture failed', ...(e.more && { more: e.more }) });
    });
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, loopback, resolve); });
  const { address, port } = server.address() as AddressInfo, origin = `http://${address}:${port}`;
  return {
    url: origin, ownerToken, docs, add, edit, saves, log, misses, refusing, today, yesterday, tomorrow, mark,
    old, now, upcoming, next, closed, long, record, related, hidden, held, otherHeld, imported,
    /** It is as if it had never been, as for a key that no longer sees it: no change tells of it. */
    forget: (id: string) => { docs.delete(id); },
    setAvailable(on: boolean) { available = on; if (!on) for (const r of pending.keys()) r.destroy(); },
    maxPolls: () => biggestPollCount, activePolls: () => pending.size,
    close: () => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }),
  };
}
