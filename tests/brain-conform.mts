// Asks the fixture of `ui/brain.mts` and a real second brain the same, and shows where they differ.
// For whoever changes the one or updates the other; the flake has no real one.
// usage: node tests/brain-conform.mts URL WORKBENCH_KEY_FILE SEEN_KEY_FILE
import { readFileSync } from 'node:fs';
import { startBrain, type Body } from './ui/brain.mts';

const [url, ...files] = process.argv.slice(2), read = (f: string) => readFileSync(f, 'utf8').trim();
const fixture = await startBrain('conform', '127.0.0.1'), run = Date.now().toString(16).slice(-8).padStart(8, '0');
/* New for each run, so that a database can serve more than one. */
const id = (n: number) => `${run}-0000-7000-8000-${n.toString(16).padStart(4, '0') + run}`, TAG = 't' + run;
type Side = { url: string; keys: string[]; base: Map<string, number> };
const sides: Side[] = [{ url: fixture.url, keys: ['conform', 'conform-owner'], base: new Map() }, { url: url!, keys: files.map(read), base: new Map() }];
const NUMBERS = ['change', 'base', 'upto'];
let start: number[] = [];
/* Times are dates only, numbers count from where each began, and several links of one document have no order. */
const plain = (v: any, side: number, key = ''): unknown => Array.isArray(v) ? (key === 'linked_by' ? v.toSorted((a, b) => a.id === b.id ? a.field < b.field ? -1 : 1 : 0) : v).map(x => plain(x, side))
  : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).filter(([k]) => k !== 'new_tags' && k !== 'made_in').sort(([a], [b]) => a < b ? -1 : 1).map(([k, x]) => [k, plain(x, side, k)]))
  : NUMBERS.includes(key) ? Number(v) - start[side]! : typeof v === 'string' && /^\d{4}-.*T.*Z$/.test(v) ? 'time' : v;
async function ask(side: number, path: string, body?: Body, key = 0): Promise<{ status: number; body: any }> {
  const r = await fetch(sides[side]!.url + '/v1/' + path, { headers: { Authorization: 'Bearer ' + sides[side]!.keys[key] }, ...(body && { method: 'POST', body: JSON.stringify(body) }) });
  return { status: r.status, body: await r.json() };
}
/* Where A of the fixture and B of the real one are not the same. */
function where(a: any, b: any, path = ''): string[] {
  if (a && b && typeof a === 'object' && typeof b === 'object') return [...new Set([...Object.keys(a), ...Object.keys(b)])].flatMap(k => where(a[k], b[k], path + '/' + k));
  return a === b ? [] : [`${path}: ${JSON.stringify(a)} is ${JSON.stringify(b)}`];
}
let asked = 0, differ = 0;
async function both(path: string, body?: (base: (id: string) => number) => Body, key = 0): Promise<void> {
  const answers = [];
  for (const [i, side] of sides.entries()) {
    const sent = body?.(id => side.base.get(id)!), a = await ask(i, path, sent, key);
    if (sent && a.body.id) side.base.set(a.body.id, a.body.change);
    answers.push([a.status, plain(a.body, i)]);
  }
  asked++;
  const found = where(answers[0], answers[1]);
  if (found.length) { differ++; console.log(`DIFFER ${path} ${body ? JSON.stringify(body(() => 0)) : ''}\n  ${found.join('\n  ')}`); }
}
start = await Promise.all(sides.map(async (_, i) => (await ask(i, 'save', { body: { title: 'start', tags: [TAG + 'x'] } })).body.change));
const make = (n: number, body: Body) => both('save', () => ({ id: id(n), body }));
const find = (q: string) => both(`find?tag=${TAG}&${q}`);
await make(1, { title: 'Harbour plan', text: 'The café by the quay.\n' + 'x'.repeat(50), tags: ['issue', TAG], state: 'next', names: [`task:${run}`, 'project:' + run], due: '2026-12-30' });
await make(2, { title: 'Pier ' + run, text: `See [the plan](id:${id(1)}).`, tags: [TAG, 'note'], about: id(1), about_all: [id(1), id(99)] });
await make(3, { title: 'Pier ' + run, text: 'Release notes for the harbour', tags: [TAG, 'prv'], artifact: { location: { kind: 'url', url: 'https://a.example' }, judged: { state: 'waits', question: 'Red?' } } });
await make(4, { text: 'An answer', of: id(1), tags: [TAG] });
await make(5, { text: 'An answer to that', of: [id(4)], tags: [TAG] });
await make(6, { title: 'Old talk', tags: [TAG, 'session'] });
await make(7, { title: 'No list', tags: 'x' });
await make(8, { title: 5 });
await make(9, { title: 'Sure', confirmed: true });
for (const q of ['', 'full=1', 'full=1&cut=20', 'fields=state,names', 'open=1', 'has=about', 'without=state', 'tag=-note', 'tag=session', 'where={"artifact":{"judged":{"state":"waits"}}}', `where={"names":["project:${run}"]}`,
  'limit=2', 'limit=2&skip=2', 'words=harbour', 'words=%22release+notes%22', 'words=notes+-release', 'words=caf%C3%A9']) await find(q);
for (const n of [1, 2, 4, 5, 42]) await both(`show/${id(n)}?versions=1&cut=5`);
for (const ref of ['Pier ' + run, `task:${run}`, `TASK:${run}`, id(6), 'nobody', TAG]) await both('show/' + encodeURIComponent(ref));
const set = (n: number, set: Body, key = 0, base = true) => both('save', of => ({ ref: id(n), ...(base && { base: of(id(n)) }), set }), key);
await set(1, { state: 'done', resolved: '2026-12-28T10:00:00Z' });
await set(1, { state: 'done' });
await set(1, { resolved: null });
await set(1, { tags: [TAG] }, 0, false);
await both('save', () => ({ ref: id(1), base: 1, set: { state: 'todo' } }));
await set(1, { tags: [TAG, 'issue', 'issue', 'b'] });
await set(3, { tags: [TAG] });
await set(1, { seen: '2026-12-28T10:00:00Z' });
await set(1, { seen: '2026-12-28T10:00:00Z' }, 1);
await set(1, { answered: { at: '2026-12-28T10:00:00Z', question: 'Red?', answer: 'answered' } }, 1);
await set(1, { title: 'Mine' }, 1);
await both('save', () => ({ body: { title: 'New' } }), 1);
await both(`show/${id(1)}?versions=1`);
await set(1, { state: 'waiting' });
await both(`show/${id(1)}`);
await set(1, { text: 'Written anew' });
await both(`show/${id(1)}?versions=1`);
await both('show/' + id(1), undefined, 1);
await set(9, { text: 'Of the owner' });
await set(9, { confirmed: null });
await both('save', () => ({ ref: id(1), set: {} }));
await both('save', () => ({ ref: id(1), set: { text: 5 } }));
await both('save', () => ({}));
for (const title of ['Sent twice', 'Sent twice', 'Another']) await both('save', () => ({ id: id(10), body: { title } }));
await both('save', () => ({ ref: 'nobody', set: { a: 1 } }));
await both('whoami');
for (const [i] of sides.entries()) {
  const now = (await ask(i, 'changes?since=now')).body, held = ask(i, `changes?since=${now.upto}&wait=5`), made = await ask(i, 'save', { ref: id(4), set: { text: 'Again' } });
  const got = (await held).body, all = JSON.stringify(plain(got, i));
  console.log(i ? 'real   ' : 'fixture', 'changes', made.status, got.changes.map((r: Body) => r.id.slice(-12, -8)).join(), all.length);
}
console.log(`${asked} asked, ${differ} differ`);
await fixture.close();
process.exitCode = differ ? 1 : 0;
