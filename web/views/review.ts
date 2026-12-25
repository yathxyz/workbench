import { SAMPLE_OFF } from '../board/rpc';
import { AGENT_TOOLS, getSample } from '../board/tools';
import { $, $$, clamp, cssVar, el } from '../core/dom';
import { toast } from '../core/toast';
import { appPath } from '../core/urls';
import { runCommand } from '../shell/view-commands';
import { viewById, type ViewContext } from './registry';
import { VIEW, viewFocusIntent, viewNavigation } from './visit';

// ------------------------------------------------------------------ flashcards: a review view over Brain's cards
// Cards, decks and reviews are Brain's, read and written through edwind (/api/cards, /api/decks, /api/reviews).
// A card is one Brain record of kind flashcard with one schedule. Scheduling is FSRS-6 computed here from Brain's
// append-only review log, in the order the reviews were made; nothing is scheduled or stored on a card.
/* A card as the view shows it. A cloze card has its text in front; without a number every deletion is asked. */
interface RvCard { id: string; title: string; decks: string[]; tags: string[]; kind: 'basic' | 'cloze' | 'type' | 'pen'; front: string; back: string; extra: string; cloze?: number }
/* A deck in the picker: its Brain id, and its title with a short id when two titles are the same. */
interface RvDeck { id: string; label: string; title: string }
/* A review: Brain's fields, Brain's cursor once Brain has it, and on an undo made here the review it takes back
   (kept here, never sent). */
type RvLogLine = ReviewLine & { undoes?: string };
/* A grade or flag this tab made, as undo needs it. */
interface RvAct { id: string; card: string; grade: number }
/* A card's history once undos are taken out: its grades by time, whether it is suspended, when it was buried,
   and the last event an undo would take. */
interface RvHist { grades: RvLogLine[]; suspended: boolean; buried?: number; last?: RvLogLine }
/* A card's FSRS memory state after its reviews; learning when the last was again. */
interface FsrsState { d: number; s: number; last: number; learning: boolean; n: number; lapses: number }
/* How the answer is produced before grading. */
type RvMode = 'basic' | 'type' | 'pen';
interface RvInkPoint { x: number; y: number; p: number }
/* The review view's state. deck is a deck id, ':all' or ':none'. problem says why cards or decks could not be read,
   history why the review log could not be read whole (and grading is off). */
interface RvState { cards: RvCard[]; decks: RvDeck[]; log: RvLogLine[]; hist: Map<string, RvHist>; history: string; mode: RvMode; cur: RvCard | null; revealed: boolean; ret: number; undo: RvAct[]; deck: string; done: number; ink: RvInkPoint[][]; drawing: boolean; loaded: boolean; touched: boolean; truncated: boolean; problem: string; blocked: string }
const FSRS_W = [0.212, 1.2931, 2.3065, 8.2956, 6.4133, 0.8334, 3.0194, 0.001, 1.8722, 0.1666, 0.796, 1.4835, 0.0614, 0.2629, 1.6483, 0.6014, 1.8729, 0.5425, 0.0912, 0.0658, 0.1542];
/* When a review was made: its reviewed_at, but not before 1970 nor after Brain received it. */
const madeAt = (r: ReviewLine): number => Math.min(Math.max(Date.parse(r.reviewed_at), 0), Date.parse(r.received_at ?? '') || Infinity);
/* The schedule Brain gives a card (section 14 of its API.md, "What is due"; src/brain_schedule.py), so that a card
   comes back here when Brain says so. Only the retention is this view's: at 0.90, Brain's, an interval is the stability. */
export const FSRS = (() => {
  const W = FSRS_W, DECAY = -W[20], FACTOR = Math.pow(0.9, 1 / DECAY) - 1, DAY = 86400000, AGAIN = 600000, LONGEST = 36500;
  const R = (t: number, s: number): number => Math.pow(1 + FACTOR * t / s, DECAY);
  /* The day a time belongs to where this browser is, as a number. A day begins at 04:00 on the clock. */
  const dayOf = (t: number): number => { const d = new Date(t); return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / DAY - (d.getHours() < 4 ? 1 : 0); };
  const dayStart = (day: number): number => { const d = new Date(day * DAY); return new Date(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 4).getTime(); };
  const firstD = (g: number): number => W[4] - Math.exp(W[5] * (g - 1)) + 1;
  const nextD = (d: number, g: number): number => clamp(W[7] * firstD(4) + (1 - W[7]) * (d - W[6] * (g - 3) * (10 - d) / 9), 1, 10);
  const nextS = (d: number, s: number, g: number, days: number): number => {
    if (days < 1) { const growth = Math.exp(W[17] * (g - 3 + W[18])) * Math.pow(s, -W[19]); return s * (g === 1 ? growth : Math.max(growth, 1)); }
    const forgotten = 1 - R(days, s);
    if (g === 1) return Math.min(W[11] * Math.pow(d, -W[12]) * (Math.pow(s + 1, W[13]) - 1) * Math.exp(W[14] * forgotten), s / Math.exp(W[17] * W[18]));
    return s * (1 + Math.exp(W[8]) * (11 - d) * Math.pow(s, -W[9]) * (Math.exp(W[10] * forgotten) - 1) * (g === 2 ? W[15] : 1) * (g === 4 ? W[16] : 1));
  };
  const graded = (st: FsrsState | null, g: number, t: number): FsrsState => {
    const learning = g === 1;
    if (!st) return { d: clamp(firstD(g), 1, 10), s: W[g - 1], last: t, learning, n: 1, lapses: 0 };
    return { d: nextD(st.d, g), s: Math.max(nextS(st.d, st.s, g, Math.max(0, dayOf(t) - dayOf(st.last))), 0.001), last: t, learning, n: st.n + 1, lapses: st.lapses + (learning && !st.learning ? 1 : 0) };
  };
  const state = (reviews: ReviewLine[]): FsrsState | null => reviews.reduce<FsrsState | null>((st, r) => graded(st, r.grade, madeAt(r)), null);
  /* The days a card's last grade gave it; 0 is again, ten minutes. */
  const interval = (st: FsrsState, ret: number): number => (st.learning ? 0 : clamp(Math.round(st.s / FACTOR * (Math.pow(ret, 1 / DECAY) - 1)), 1, LONGEST));
  const dueDay = (st: FsrsState, ret: number): number => dayOf(st.last) + interval(st, ret);
  const due = (st: FsrsState, ret: number): number => (st.learning ? st.last + AGAIN : dayStart(dueDay(st, ret)));
  const preview = (st: FsrsState | null, now: number, ret: number): number[] => [1, 2, 3, 4].map(g => interval(graded(st, g, now), ret));
  return { R, state, interval, dueDay, due, preview, dayOf, dayStart, DAY };
})();
export const RV: RvState = { cards: [], decks: [], log: [], hist: new Map(), history: '', mode: 'basic', cur: null, revealed: false, ret: 0.9, undo: [], deck: ':all', done: 0, ink: [], drawing: false, loaded: false, touched: false, truncated: false, problem: '', blocked: '' };
let renderGeneration = 0, preferredCard: string | undefined;
/* When the card on the screen was last graded, as the view knew it when it showed the card. */
let shownLast: number | undefined;
/* The visit of the view that was drawn last. */
let shownVisit = -1;
let wake: ReturnType<typeof setTimeout> | undefined;
let elapsed = 0, shownAt: number | undefined;
function rvPauseClock() {
  if (shownAt === undefined) return;
  elapsed += performance.now() - shownAt;
  shownAt = undefined;
}
function rvResumeClock() {
  if (RV.cur && VIEW === 'review' && !document.hidden) shownAt ??= performance.now();
}
function rvResetClock() { elapsed = 0; shownAt = undefined; }
function rvClearEntry(prefer?: string) {
  preferredCard = prefer;
  RV.cur = null; RV.revealed = false; rvResetClock();
}
export function showReview() {
  rvResumeClock();
  void renderReview(true);
}
export function openReviewTarget(t: JsonObject): Promise<void> {
  return renderReview(true, false, t.id as string);
}
export function hideReview() {
  ++renderGeneration;
  clearTimeout(wake);
  rvPauseClock();
}

const cloze = /\{\{c(\d+)::(.*?)\}\}/g;
const rvAsked = (c: RvCard, n: number) => c.cloze === undefined || n === c.cloze;
const rvAnswer: (c: RvCard) => string = c => (c.kind === 'cloze' ? [...c.front.matchAll(cloze)].filter(m => rvAsked(c, +m[1])).map(m => m[2]).join(' · ') : c.back);
const rvFront: (c: RvCard) => string = c => c.front;
const rvReviewsFor = (id: string): RvLogLine[] => RV.hist.get(id)?.grades ?? [];
/* Each card's history from the log in the order Brain received it (this browser's waiting reviews last, in the order
   made): an undo (grade 0) takes back the one event of its card before it, a grade or a flag. One made here takes back
   its own review or nothing: missed are those whose review is not the last any more. What is left is sorted
   by when it was made, ties kept in that order; a review whose time does not parse is left out. A grade ends a
   suspension or a burial made before it. */
const badTimes = new Set<string>();
function rvHistory(log: RvLogLine[]): { hist: Map<string, RvHist>; missed: RvLogLine[] } {
  const stacks = new Map<string, RvLogLine[]>(), missed: RvLogLine[] = [];
  for (const r of log) {
    let s = stacks.get(r.card);
    if (!s) stacks.set(r.card, s = []);
    if (r.grade !== 0) s.push(r); else if (r.undoes && r.undoes !== s.at(-1)?.id) missed.push(r); else s.pop();
  }
  const hist = new Map<string, RvHist>();
  for (const [card, s] of stacks) {
    const timed = s.filter(r => {
      if (Number.isFinite(Date.parse(r.reviewed_at))) return true;
      if (!badTimes.has(r.id)) { badTimes.add(r.id); console.warn(`Review ${r.id} of card ${r.card} is left out of the schedule: its reviewed_at ${JSON.stringify(r.reviewed_at)} is not a time.`); }
      return false;
    }).sort((a, b) => madeAt(a) - madeAt(b));
    const h: RvHist = { grades: [], suspended: false, last: s.at(-1) };
    for (const r of timed) {
      if (r.grade === -1) h.suspended = true;
      else if (r.grade === -2) h.buried = madeAt(r);
      else { h.grades.push(r); h.suspended = false; h.buried = undefined; }
    }
    hist.set(card, h);
  }
  return { hist, missed };
}

// ---- reading Brain
interface Answer { ok: boolean; status: number; body: JsonObject }
/* A request that has no answer by then counts as failed: the next read and the outbox wait for it. */
const ANSWER_MAX = 60 * 1000;
async function rvGet(path: string): Promise<Answer> {
  try {
    const r = await fetch(appPath(path), { signal: AbortSignal.timeout(ANSWER_MAX) });
    let body: JsonObject = {};
    try { const v = await r.json(); if (v && typeof v === 'object' && !Array.isArray(v)) body = v; } catch { /* not JSON */ }
    return { ok: r.ok, status: r.status, body };
  } catch { return { ok: false, status: 0, body: {} }; }
}
/* Why an answer is not Brain's data, in a sentence. */
function rvWhy(a: Answer, doing = 'read'): string {
  const said = typeof a.body.error === 'string' ? a.body.error : '';
  if (a.body.condition === 'brain-unavailable') return `Brain is unavailable: ${said}`;
  if (a.body.condition === 'brain-refused') return `Brain refused: ${said}`;
  if (!a.status) return 'Workbench cannot be reached';
  return `Brain cannot be ${doing} (${said || 'HTTP ' + a.status})`;
}
const text = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '');
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
/* A Brain card as the view's card, or null for one that is not active. A reverse card is shown as basic; type and
   pen are basic cards that set the default answer mode. */
function rvCardFrom(x: unknown): RvCard | null {
  if (!x || typeof x !== 'object') return null;
  const r = x as JsonObject, props = (r.props && typeof r.props === 'object' ? r.props : {}) as JsonObject;
  const status = text(props.status);
  if (typeof r.id !== 'string' || (status && status !== 'active')) return null;
  const k = text(props.card_kind), kind = k === 'cloze' || k === 'type' || k === 'pen' ? k : 'basic';
  const card: RvCard = { id: r.id, title: text(r.title), decks: strings(r.decks), tags: strings(r.tags), kind, front: text(props.front) || text(r.title), back: text(props.back), extra: text(props.extra) };
  const n = Number(text(props.cloze));
  if (kind === 'cloze' && Number.isInteger(n) && n > 0) card.cloze = n;
  return card;
}
/* Brain's cursors are digit strings, compared as numbers ('0009' is before '10'). */
const cursorCmp = (a: string, b: string) => { const x = BigInt(a), y = BigInt(b); return x < y ? -1 : x > y ? 1 : 0; };
const isCursor = (v: unknown) => (typeof v === 'string' && /^\d+$/.test(v)) || (Number.isSafeInteger(v) && (v as number) >= 0);
const reviewFrom = (x: unknown): RvLogLine | null => {
  if (!x || typeof x !== 'object') return null;
  const r = x as JsonObject;
  if (typeof r.id !== 'string' || typeof r.card !== 'string' || !Number.isInteger(r.grade) || typeof r.reviewed_at !== 'string') return null;
  const line: RvLogLine = { id: r.id, card: r.card, grade: r.grade as number, reviewed_at: r.reviewed_at };
  if (Number.isInteger(r.duration_ms)) line.duration_ms = r.duration_ms as number;
  if (typeof r.mode === 'string') line.mode = r.mode;
  if (isCursor(r.cursor)) line.cursor = String(r.cursor);
  if (typeof r.received_at === 'string') line.received_at = r.received_at;
  return line;
};
/* The reviews Brain has, by cursor (as a number); the next page starts after `after`. */
const confirmed = new Map<string, RvLogLine>();
const confirm = (r: RvLogLine) => confirmed.set(BigInt(r.cursor!).toString(), r);
let after = '0';
const PAGE = 200;
/* Reads Brain's reviews after the last cursor, page by page: '' when the log is read to its end, else why not. */
async function rvReadOn(): Promise<string> {
  for (;;) {
    const a = await rvGet(`/api/reviews?after=${after}&limit=${PAGE}`);
    if (!a.ok || !Array.isArray(a.body.reviews)) return rvWhy(a);
    const rows: unknown[] = a.body.reviews;
    for (const x of rows) { const r = reviewFrom(x); if (r?.cursor) confirm(r); }
    if (!rows.length) return '';
    const next = a.body.cursor;
    if (!isCursor(next) || cursorCmp(String(next), after) <= 0) return `Brain's review list did not move past cursor ${after}`;
    after = String(next);
    if (rows.length < PAGE) return '';
  }
}
/* One read at a time: they share the cursor. A read asked for during another begins after it. */
let reading: Promise<unknown> = Promise.resolve();
function rvReadReviews(): Promise<string> {
  const read = reading.then(rvReadOn);
  reading = read;
  return read;
}

// ---- reviews waiting to send: kept in this browser until Brain has them
/* Each review waiting to send is its own localStorage entry, so tabs never write over each other's; q orders them as
   made. One the browser cannot store is kept in this page only, and said to be. */
interface Queued { line: RvLogLine; q: number }
const OUTBOX = () => 'wb-review-outbox:' + appPath('/');
const unsaved = new Map<string, Queued>();
let outbox: Queued[] = [];
function outboxList(): Queued[] {
  const out = [...unsaved.values()];
  try {
    const prefix = OUTBOX();
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key?.startsWith(prefix)) continue;
      try {
        const v = JSON.parse(localStorage.getItem(key) || 'null'), line = reviewFrom(v);
        if (!line || !Number.isFinite(v.q) || unsaved.has(line.id)) continue;
        if (typeof v.undoes === 'string') line.undoes = v.undoes;
        out.push({ line, q: v.q });
      } catch { /* not a review */ }
    }
  } catch { /* no storage here */ }
  return out.sort((a, b) => a.q - b.q);
}
function outboxAdd(line: RvLogLine) {
  const item = { line, q: performance.timeOrigin + performance.now() };
  try { localStorage.setItem(OUTBOX() + line.id, JSON.stringify({ ...line, q: item.q })); } catch { unsaved.set(line.id, item); }
}
function outboxRemove(ids: Iterable<string>) {
  for (const id of ids) {
    unsaved.delete(id);
    try { localStorage.removeItem(OUTBOX() + id); } catch { /* no storage here */ }
  }
}
/* Reviews Brain took whose answer had no cursor: shown until a read brings them. */
const sent: RvLogLine[] = [];
/* What Brain takes: its own fields only. */
const wire = (r: RvLogLine) => { const { cursor: _cursor, received_at: _received, undoes: _undoes, ...fields } = r; return fields; };
const rvName = (id: string) => { const card = RV.cards.find(c => c.id === id); return card ? card.title || card.front : id; };
/* The undos whose review is not the last of its card, as the last rebuild found them. */
let missed: RvLogLine[] = [];
/* The log in the order Brain received it: Brain's reviews by cursor, then those Brain took without a cursor, then
   those waiting here, each id once. A waiting review Brain's log already has leaves the outbox. */
function rvRebuild() {
  const have = new Set([...confirmed.values()].map(r => r.id));
  outbox = outboxList();
  if (outbox.some(x => have.has(x.line.id))) {
    outboxRemove(outbox.filter(x => have.has(x.line.id)).map(x => x.line.id));
    outbox = outbox.filter(x => !have.has(x.line.id));
  }
  for (let i = sent.length - 1; i >= 0; i--) if (have.has(sent[i].id)) sent.splice(i, 1);
  const seen = new Set<string>(), log: RvLogLine[] = [];
  const add = (r: RvLogLine) => { if (!seen.has(r.id)) { seen.add(r.id); log.push(r); } };
  [...confirmed.values()].sort((a, b) => cursorCmp(a.cursor!, b.cursor!)).forEach(add);
  sent.forEach(add);
  outbox.forEach(x => add(x.line));
  RV.log = log;
  ({ hist: RV.hist, missed } = rvHistory(log));
  rvShowPending();
}
/* The waiting undos of grades made in this tab: Done counts such a grade again when its undo is dropped. */
const undone = new Set<string>();
/* Drops each waiting undo whose review is not the last of its card any more: Brain would take back the later one. Only
   for a log that was just read to its end; had are the reviews that waited before that read, and no other is judged.
   Gives those of had that can go now: not the undo whose review another tab sent meanwhile. */
function rvDropLate(had: Set<string>): Set<string> {
  rvRebuild();
  const known = new Set(RV.log.map(r => r.id)), waiting = missed.filter(r => had.has(r.id) && outbox.some(x => x.line === r));
  const late = waiting.filter(r => known.has(r.undoes!) || !had.has(r.undoes!));
  if (late.length) {
    outboxRemove(late.map(r => r.id));
    for (const r of late) if (undone.delete(r.id)) RV.done++;
    toast(`${late.map(r => `“${rvName(r.card)}”`).join(', ')}: reviewed elsewhere since, so the waiting undo was dropped.`, 6000);
  }
  rvChanged();
  const open = new Set(waiting.map(r => r.id));
  return new Set([...had].filter(id => !open.has(id)));
}
function rvShowPending() {
  const n = outbox.length, m = outbox.filter(x => unsaved.has(x.line.id)).length, out = $('#rv-pending');
  if (!out) return;
  out.hidden = !n;
  out.textContent = n ? `${n} review${n === 1 ? '' : 's'} waiting to send${m ? ` (${m === n ? '' : m + ' '}not saved on this device)` : ''}${RV.blocked ? ` (${RV.blocked})` : ''}` : '';
}
/* One send at a time, and one retry timer. While a retry waits, new reviews join it; a load or the browser coming
   back online sends at once. */
let sending: Promise<void> | undefined, again = false, againNow = false, retry: ReturnType<typeof setTimeout> | undefined, delay = 0;
const RETRY_FIRST = 2000, RETRY_MAX = 5 * 60 * 1000, AT_ONCE = 500;
export function rvSend(now = false): Promise<void> {
  if (now) { clearTimeout(retry); retry = undefined; } else if (retry !== undefined) return Promise.resolve();
  if (sending) { again = true; againNow ||= now; return sending; }
  sending = (async () => {
    for (;;) {
      again = againNow = false;
      await rvSendAll();
      if (againNow) { clearTimeout(retry); retry = undefined; continue; }
      if (!again || retry !== undefined) return;
    }
  })().finally(() => { sending = undefined; });
  return sending;
}
/* What waits stays, with the reason, until the next try. */
function rvLater(why: string) {
  RV.blocked = why; rvShowPending();
  delay = Math.min(RETRY_MAX, delay ? delay * 2 : RETRY_FIRST);
  clearTimeout(retry);
  retry = setTimeout(() => { retry = undefined; void rvSend(true); }, delay);
}
/* Sends what waits, AT_ONCE at a time. Brain stores a batch whole or not at all, and a review it has already comes
   back as `existing`, so a resend is safe. A review leaves the outbox only when Brain's answer names it. Brain's undo
   takes back the last event of its card, whoever made it: so Brain's log is read to its end just before an undo goes,
   and when that fails, the undo waits and with it all that was made after it. */
async function rvSendAll() {
  for (let read = new Set<string>();;) {   // the reviews that the last reading of the log lets go
    rvRebuild();
    let batch = outbox.slice(0, AT_ONCE).map(x => x.line);
    if (!batch.length) { RV.blocked = ''; delay = 0; rvShowPending(); return; }
    const undo = batch.findIndex(r => r.grade === 0 && !read.has(r.id));
    if (undo >= 0) {
      const had = new Set(outbox.map(x => x.line.id)), why = await rvReadReviews();
      if (!why) { read = rvDropLate(had); continue; }
      if (!undo) { rvLater(why); return; }
      batch = batch.slice(0, undo);
    }
    read = new Set();
    let a: Answer;
    try {
      const r = await fetch(appPath('/api/reviews'), { method: 'POST', signal: AbortSignal.timeout(ANSWER_MAX), headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ reviews: batch.map(wire) }) });
      let body: JsonObject = {};
      try { const v = await r.json(); if (v && typeof v === 'object' && !Array.isArray(v)) body = v; } catch { /* not JSON */ }
      a = { ok: r.ok, status: r.status, body };
    } catch { a = { ok: false, status: 0, body: {} }; }
    let unconfirmed = false;
    if (a.ok) {
      const answered = new Map<string, RvLogLine>();
      if (Array.isArray(a.body.reviews)) for (const x of a.body.reviews) { const r = reviewFrom(x); if (r) answered.set(r.id, r); }
      const done = batch.filter(r => answered.has(r.id));
      for (const r of done) { const got = answered.get(r.id)!; if (got.cursor) confirm(got); else sent.push(r); }
      outboxRemove(done.map(r => r.id));
      if (done.length === batch.length) { RV.blocked = ''; delay = 0; rvChanged(); continue; }
      rvChanged();
      unconfirmed = true;
    }
    const n = a.body.review;
    if (!a.ok && a.body.condition === 'brain-refused' && typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= batch.length) {
      // The refused review goes, and so does an undo made here of it.
      const bad = batch[n - 1], gone = new Set([bad.id]);
      for (const x of outbox) if (x.line.undoes && gone.has(x.line.undoes)) gone.add(x.line.id);
      outboxRemove(gone);
      RV.undo = RV.undo.filter(act => !gone.has(act.id));
      toast(`Brain refused a review of “${rvName(bad.card)}”, so it was dropped: ${text(a.body.error)}`, 6000);
      rvChanged(); continue;
    }
    if (unconfirmed || !a.status || a.body.condition === 'brain-unavailable' || [502, 503, 504].includes(a.status)) {
      rvLater(unconfirmed ? 'Brain\'s answer did not confirm them' : rvWhy(a, 'written'));
      return;
    }
    // A refusal of the whole request: kept, and tried again on the next grade, load or reconnection.
    RV.blocked = rvWhy(a, 'written'); rvShowPending();
    return;
  }
}
/* A review made here: on the screen at once, then to Brain. */
function rvRecord(line: Omit<RvLogLine, 'id' | 'reviewed_at'>): string {
  const id = crypto.randomUUID();
  outboxAdd({ id, reviewed_at: new Date().toISOString(), ...line });
  rvRebuild();
  void rvSend();
  return id;
}
function rvAct(line: Omit<RvLogLine, 'id' | 'reviewed_at'>) {
  RV.undo.push({ id: rvRecord(line), card: line.card, grade: line.grade });
}
/* The log changed under the view: show it. */
function rvChanged() {
  rvRebuild();
  if (VIEW === 'review' && RV.loaded) void renderReview(true);
}

// ---- decks
/* The picker's built-in filters: every card, and the cards in no deck. Their values are not deck ids. */
const ALL = ':all', NONE = ':none', BUILT_IN_LABELS = ['all decks', 'no deck'];
function rvDeckList(): RvDeck[] {
  const titles = new Map<string, string>();
  for (const c of RV.cards) for (const id of c.decks) titles.set(id, '');
  for (const d of RV.decks) titles.set(d.id, d.title);
  const count = new Map<string, number>();
  for (const t of titles.values()) count.set(t, (count.get(t) || 0) + 1);
  return [...titles].map(([id, title]) => ({ id, title, label: !title ? id.slice(0, 8) : count.get(title)! > 1 || BUILT_IN_LABELS.includes(title) ? `${title} (${id.slice(0, 8)})` : title }))
    .sort((a, b) => a.label.localeCompare(b.label));
}
/* A deck named by id, by title or by its label in the picker; a title two decks share names neither. ':all' and
   ':none' are always the built-in filters; 'all', 'all decks', 'none' and 'no deck' are too, unless a deck has that
   title or label. */
function rvDeckId(name: string): string | undefined {
  if (name === ALL || name === NONE) return name;
  const decks = rvDeckList();
  if (decks.some(d => d.id === name)) return name;
  const titled = decks.filter(d => d.title === name || d.label === name);
  if (titled.length) return titled.length === 1 ? titled[0].id : undefined;
  if (name === 'all' || name === 'all decks') return ALL;
  if (name === 'none' || name === 'no deck') return NONE;
  return undefined;
}
const rvInDeck = (c: RvCard, deck: string) => deck === ALL || (deck === NONE ? !c.decks.length : c.decks.includes(deck));
const rvDeckNames = (c: RvCard) => { const decks = rvDeckList(); return c.decks.map(id => decks.find(d => d.id === id)?.label || id).join(', ') || 'no deck'; };
function rvDeckPicker() {
  const options: [string, string][] = [[ALL, 'all decks'], ...rvDeckList().map(d => [d.id, d.label] as [string, string])];
  if (RV.cards.some(c => !c.decks.length)) options.push([NONE, 'no deck']);
  if (!options.some(([v]) => v === RV.deck)) RV.deck = ALL;
  const sel = $<HTMLSelectElement>('#rv-deck')!;
  sel.replaceChildren(...options.map(([value, label]) => { const o = el('option') as HTMLOptionElement; o.value = value; o.textContent = label; return o; }));
  sel.value = RV.deck;
}

let loading: Promise<void> | undefined;
function rvLoad(force = false) {
  if (loading) return loading;
  if (!RV.loaded || force) loading = rvFetch().finally(() => { loading = undefined; });
  return loading;
}
/* Cards and decks whole; reviews from where the last read stopped. A part Brain did not give keeps what the view had. */
async function rvFetch() {
  const [c, d] = await Promise.all([rvGet('/api/cards'), rvGet('/api/decks')]);
  let problem = '';
  if (c.ok && Array.isArray(c.body.cards)) {
    RV.cards = c.body.cards.map(rvCardFrom).filter((x): x is RvCard => !!x);
    RV.truncated = c.body.truncated === true;
  } else problem = rvWhy(c);
  if (d.ok && Array.isArray(d.body.decks)) {
    RV.decks = d.body.decks.flatMap((x: unknown) => {
      const r = x as JsonObject;
      return r && typeof r.id === 'string' ? [{ id: r.id, title: text(r.title), label: '' }] : [];
    });
  } else problem ||= rvWhy(d);
  // The history is read whatever else failed: without all of it, a card graded already would look due.
  RV.history = await rvReadReviews();
  RV.problem = problem;
  RV.loaded = true;
  rvRebuild();
  rvDeckPicker();
  void rvSend(true);
}
/* The cards of a deck, and those to review now in Brain's order: learning cards, the longest due first; then reviews,
   the most days late for their interval first and of those due today the shortest interval; then new cards by id. */
export function rvQueue(deck = RV.deck) {
  const now = Date.now(), today = FSRS.dayOf(now);
  const list = RV.cards.filter(c => rvInDeck(c, deck)).map(c => {
    const st = FSRS.state(rvReviewsFor(c.id)), h = RV.hist.get(c.id);
    const interval = st ? FSRS.interval(st, RV.ret) : 0;
    const rank = !st ? [2] : st.learning ? [0, st.last] : [1, (FSRS.dueDay(st, RV.ret) - today) / interval, interval];
    return { c, st, due: st ? FSRS.due(st, RV.ret) : 0, rank, skip: !!h && (h.suspended || (h.buried !== undefined && FSRS.dayOf(h.buried) === today)) };
  });
  type Entry = typeof list[number];
  const order = (a: Entry, b: Entry) => {
    for (const [i, x] of a.rank.entries()) if (x !== b.rank[i]) return x - b.rank[i];
    return a.c.id < b.c.id ? -1 : 1;
  };
  // The next moment at which more can be due: a card's own time, or the day that ends a burial.
  const next = Math.min(FSRS.dayStart(today + 1), ...list.filter(x => x.due > now).map(x => x.due));
  // Without the whole history nothing is offered: a card graded already would look due.
  return { list, next, dueNow: RV.history ? [] : list.filter(x => !x.skip && (!x.st || x.due <= now)).sort(order) };
}
const fmtIv: (d: number) => string = d => (d === 0 ? '10 min' : d < 30 ? d + 'd' : d < 365 ? (d / 30).toFixed(1) + 'mo' : (d / 365).toFixed(1) + 'y');
function rvCloze(c: RvCard, show: boolean): DocumentFragment {
  const frag = document.createDocumentFragment(); let last = 0;
  for (const m of c.front.matchAll(cloze)) {
    frag.append(c.front.slice(last, m.index)); const s = el('span');
    if (rvAsked(c, +m[1])) s.className = show ? 'cloze' : 'blank';
    s.textContent = m[2]; frag.append(s); last = m.index + m[0].length;
  }
  frag.append(c.front.slice(last)); return frag;
}
/* The empty box: why there is nothing to review. */
function rvDoneText() {
  const [head, hint] = RV.cards.length && RV.history ? [`Brain's review history cannot be read, so grading is off: ${RV.history}`, 'Reload once Brain answers.']
    : RV.cards.length ? ['Nothing due in this deck.', 'Grade a few cards Again to see them return, or move the retention slider.']
    : RV.problem ? [RV.problem, 'Reload once Brain answers.']
      : ['There are no flashcards in Brain.', 'Add a record of kind flashcard with front and back to Brain, then reload.'];
  $('#rv-done-head')!.textContent = head; $('#rv-done-hint')!.textContent = hint;
}
/* With nothing on the screen, the next card is shown when it comes due. The wait is a minute at most, since a timer
   stands still while the machine sleeps, and a second at least: where the clock goes back over 04:00, next is past. */
function rvWait() {
  clearTimeout(wake);
  if (RV.cur || loading || VIEW !== 'review' || document.hidden) return;
  const { dueNow, next } = rvQueue();
  if (dueNow.length) void renderReview(true);
  else wake = setTimeout(rvWait, clamp(next - Date.now(), 1000, 60000));
}
function rvCounts(q: ReturnType<typeof rvQueue>) {
  $('#rv-due')!.textContent = String(q.dueNow.length); $('#rv-new')!.textContent = String(q.list.filter(x => !x.st && !x.skip).length);
  $('#rv-learnt')!.textContent = String(q.list.filter(x => x.st && x.st.s >= 21).length); $('#rv-done')!.textContent = String(RV.done);
}
export async function renderReview(preserve = false, reload = false, deck?: string) {
  clearTimeout(wake);
  const generation = ++renderGeneration, focus = viewFocusIntent, nav = viewNavigation;
  await rvLoad(reload);
  if (generation !== renderGeneration || nav !== viewNavigation || VIEW !== 'review' || !viewById('review')) return;
  let missingDeck = false;
  if (deck !== undefined) {
    const id = rvDeckId(deck);
    missingDeck = id === undefined;
    if (id !== undefined && id !== RV.deck) {
      $<HTMLSelectElement>('#rv-deck')!.value = RV.deck = id;
      rvClearEntry();
    }
  }
  const q = rvQueue();
  rvCounts(q);
  $('#rv-source')!.textContent = !RV.cards.length && RV.problem ? RV.problem
    : `Brain · ${RV.cards.length} card${RV.cards.length === 1 ? '' : 's'}${RV.truncated ? ' (Brain gave only the first ones)' : ''}${[RV.problem, RV.history].filter(Boolean).map(x => ` · ${x}`).join('')}`;
  rvShowPending();
  const arrived = nav !== shownVisit; shownVisit = nav;
  const previous = RV.cur, wanted = preferredCard ?? previous?.id;
  // The card on the screen stays until it is graded, also when the retention slider makes it not due.
  const still = !RV.history ? q.list.find(x => x.c.id === previous?.id && !x.skip && x.st?.last === shownLast) : undefined;
  const entry = still ?? q.dueNow.find(x => x.c.id === wanted) ?? q.dueNow[0], c = RV.cur = entry?.c ?? null;
  shownLast = entry?.st?.last;
  preferredCard = undefined;
  const same = preserve && c?.id === previous?.id;
  if (c !== previous && c?.id !== previous?.id) rvResetClock();
  if (c && same) {
    if (RV.mode === 'pen') rvResizeInk();
  } else {
    RV.revealed = false;
    ['#rv-answer', '#rv-diff', '#rv-ai', '#rv-done-box', '#rv-typebox', '#rv-inkwrap'].forEach(s => { $(s)!.hidden = true; });
    $('#rv-grades')!.hidden = true; $('#rv-reveal')!.hidden = false;
    if (!c) { $('#rv-face')!.textContent = ''; $('#rv-cdeck')!.textContent = $<HTMLSelectElement>('#rv-deck')!.selectedOptions[0]?.textContent || ''; $('#rv-ckind')!.textContent = ''; rvDoneText(); $('#rv-done-box')!.hidden = false; $('#rv-reveal')!.hidden = true; }
    else {
      if (!RV.touched && (c.kind === 'type' || c.kind === 'pen')) rvSetMode(c.kind, true);
      $('#rv-cdeck')!.textContent = rvDeckNames(c); $('#rv-ckind')!.textContent = `${c.kind} · ${c.id}`;
      const face = $('#rv-face')!; face.replaceChildren(c.kind === 'cloze' ? rvCloze(c, false) : el('div', 'q', null));
      if (c.kind !== 'cloze') $('.q', face)!.textContent = c.front;
      if (RV.mode === 'type') { $('#rv-typebox')!.hidden = false; ($('#rv-typein') as HTMLInputElement).value = ''; }
      if (RV.mode === 'pen') { $('#rv-inkwrap')!.hidden = false; $('#rv-ghost')!.hidden = true; RV.ink = []; rvResizeInk(); }
    }
  }
  rvSide(c);
  rvResumeClock();
  rvWait();
  if (missingDeck) throw new Error('No single review deck named ' + deck);
  // Not where the card on the screen is only drawn again, as after Brain's answer to a grade.
  if (c && (!same || arrived) && RV.mode === 'type' && !RV.revealed && focus === viewFocusIntent && document.activeElement === $('#v-review')) {
    $('#rv-typein')!.focus({ preventScroll: true });
  }
}
function rvSide(c: RvCard | null | undefined) {
  $('#rv-src')!.textContent = c ? [c.title, `front: ${c.front}`, c.kind === 'cloze' ? `cloze: ${c.cloze ?? 'all'}` : `back: ${c.back}`, c.extra && `extra: ${c.extra}`, `decks: ${rvDeckNames(c)}`, c.tags.length && `tags: ${c.tags.join(', ')}`].filter(Boolean).join('\n') : '';
  $('#rv-srcfile')!.textContent = c ? c.id : '';
  ($<HTMLButtonElement>('#rv-open')!).disabled = !c;
  const kv = $('#rv-state')!; kv.replaceChildren();
  if (c) {
    const st = FSRS.state(rvReviewsFor(c.id)); const rows: [string, string][] = [];
    if (!st) rows.push(['state', 'new'], ['reviews', '0']);
    else { const r = FSRS.R((Date.now() - st.last) / FSRS.DAY, st.s); rows.push(['difficulty D', st.d.toFixed(2) + ' / 10'], ['stability S', st.s.toFixed(2) + ' d'], ['retrievability R', (r * 100).toFixed(1) + ' %'], ['interval @' + RV.ret.toFixed(2), fmtIv(FSRS.interval(st, RV.ret))], ['reviews', st.n + (st.lapses ? ` (${st.lapses} lapses)` : '')], ['last', new Date(st.last).toLocaleString()]); }
    for (const [k, v] of rows) { const a = el('span'); a.textContent = k; const b = el('span'); b.textContent = v; kv.append(a, b); }
  }
  const lg = $('#rv-log')!; lg.replaceChildren(...RV.log.slice(-12).reverse().map(l => { const p = el('pre'); p.textContent = (l.cursor ? '' : 'waiting · ') + JSON.stringify(wire(l)); return p; }));
  if (!RV.log.length) lg.innerHTML = '<pre class="muted">(empty: grade a card)</pre>';
  $('#rv-logfile')!.textContent = 'Brain, through edwind';
}
export function rvReveal() {
  const c = RV.cur; if (!c || RV.revealed) return; RV.revealed = true;
  if (c.kind === 'cloze') $('#rv-face')!.replaceChildren(rvCloze(c, true));
  const a = $('#rv-answer')!; a.hidden = false; a.replaceChildren(); const b = el('div'); b.textContent = rvAnswer(c); a.append(b);
  if (c.extra) { const e = el('div', 'extra'); e.textContent = c.extra; a.append(e); }
  if (RV.mode === 'type') rvDiff(($('#rv-typein') as HTMLInputElement).value, rvAnswer(c));
  if (RV.mode === 'pen') { $('#rv-ghost')!.hidden = false; $('#rv-ghost')!.textContent = rvAnswer(c); }
  const pv = FSRS.preview(FSRS.state(rvReviewsFor(c.id)), Date.now(), RV.ret);
  for (const [i, days] of pv.entries()) $('#rv-iv' + (i + 1))!.textContent = fmtIv(days);
  $('#rv-reveal')!.hidden = true; $('#rv-grades')!.hidden = false;
}
const rvNorm: (s: string) => string = s => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^\p{L}\p{N} ]/gu, '').trim();
function rvDiff(typed: string, truth: string) {
  const d = $('#rv-diff')!; d.hidden = false; d.replaceChildren();
  const a = rvNorm(typed).split(/\s+/).filter(Boolean), b = rvNorm(truth).split(/\s+/).filter(Boolean);
  if (!a.length) { d.textContent = '(no answer given)'; return; }
  const bset = new Set(b), aset = new Set(a);
  for (const w of a) { const s = el('span', bset.has(w) ? 'ok' : 'no'); s.textContent = w + ' '; d.append(s); }
  for (const w of b) if (!aset.has(w)) { const s = el('span', 'miss'); s.textContent = '+' + w + ' '; d.append(s); }
  if (rvNorm(typed) === rvNorm(truth)) { const s = el('span', 'ok'); s.textContent = ' ✓ exact (accents ignored)'; d.append(s); }
}
export async function rvGrade(g: number) {
  const c = RV.cur; if (!c || !RV.revealed || RV.history) return;
  const ms = elapsed + (shownAt === undefined ? 0 : performance.now() - shownAt);
  rvAct({ card: c.id, grade: g, duration_ms: Math.round(ms), mode: RV.mode });
  RV.done++; rvClearEntry(); void renderReview();
}
/* Brain's undo takes back the last event of a card, whoever made it: so only while that is the act to undo. */
function rvUndo() {
  const act = RV.undo.at(-1);
  if (RV.history || !act) return;
  rvRebuild(); // Another tab's waiting reviews count too.
  if (RV.hist.get(act.card)?.last?.id !== act.id) { toast('That card was reviewed elsewhere since, so nothing was undone.'); return; }
  RV.undo.pop();
  const id = rvRecord({ card: act.card, grade: 0, undoes: act.id });
  if (act.grade > 0) { RV.done--; undone.add(id); }
  rvClearEntry(act.card); void renderReview();
}
function rvFlag(g: number) { if (!RV.cur || RV.history) return; rvAct({ card: RV.cur.id, grade: g }); rvClearEntry(); void renderReview(); }
function rvReload() { rvClearEntry(); void renderReview(false, true); }
function rvSetMode(m: RvMode, auto?: boolean) {
  RV.mode = m; if (!auto) RV.touched = true;
  ($$('#rv-modes button') as HTMLButtonElement[]).forEach(b => b.setAttribute('aria-pressed', String(b.dataset.mode === m)));
  $('#rv-modenote')!.textContent = { basic: 'Grade from memory.', type: 'Diff ignores accents and case.', pen: 'Write the answer, then reveal the back to compare.' }[m];
}
function rvResizeInk() { const cv = $('#rv-ink') as HTMLCanvasElement; const r = cv.getBoundingClientRect(); if (!r.width) return; const dpr = devicePixelRatio || 1; cv.width = r.width * dpr; cv.height = r.height * dpr; cv.getContext('2d')!.setTransform(dpr, 0, 0, dpr, 0, 0); rvRedraw(); }
function rvRedraw() { const cv = $('#rv-ink') as HTMLCanvasElement, g = cv.getContext('2d')!; g.clearRect(0, 0, cv.width, cv.height); g.lineCap = g.lineJoin = 'round'; g.strokeStyle = cssVar('--accent') || '#0031a9'; for (const s of RV.ink) { g.beginPath(); s.forEach((p, i) => { g.lineWidth = 2 + p.p * 3; i ? g.lineTo(p.x, p.y) : g.moveTo(p.x, p.y); }); g.stroke(); } }
function rvClearInk() { RV.ink = []; rvRedraw(); }
function rvSetRetention(value: number) {
  const slider = $<HTMLInputElement>('#rv-ret')!;
  slider.valueAsNumber = value;
  RV.ret = slider.valueAsNumber; $('#rv-retv')!.textContent = RV.ret.toFixed(2);
  if (RV.cur && RV.revealed) {
    const pv = FSRS.preview(FSRS.state(rvReviewsFor(RV.cur.id)), Date.now(), RV.ret);
    for (const [i, days] of pv.entries()) $('#rv-iv' + (i + 1))!.textContent = fmtIv(days);
  }
  rvSide(RV.cur);
  rvCounts(rvQueue());
  rvWait();
}
export function mountReview({ commands, signal, onDispose, open }: ViewContext) {
  const typein = $<HTMLInputElement>('#rv-typein')!;
  const command = (name: `wb-review-${string}`, doc: string, action: () => void | Promise<void>, ...keys: string[]) => {
    commands.register(name, `Review: ${doc}`, action, undefined, undefined, 'review');
    for (const key of keys) commands.bind('review', key, name);
  };
  const button = (selector: string, name: `wb-review-${string}`, doc: string, action: () => void | Promise<void>, ...keys: string[]) => {
    command(name, doc, action, ...keys);
    $(selector)!.addEventListener('click', e => { e.preventDefault(); runCommand(name); }, { signal });
  };
  const cv = $('#rv-ink') as HTMLCanvasElement;
  const pt: (e: PointerEvent) => RvInkPoint = e => { const r = cv.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top, p: e.pressure || 0.5 }; };
  let pointer: number | undefined;
  cv.addEventListener('pointerdown', e => {
    RV.drawing = true; pointer = e.pointerId; cv.setPointerCapture(pointer); RV.ink.push([pt(e)]);
  }, { signal });
  cv.addEventListener('pointermove', e => {
    if (RV.drawing && e.pointerId === pointer) { RV.ink[RV.ink.length - 1].push(pt(e)); rvRedraw(); }
  }, { signal });
  const endDrawing = () => { RV.drawing = false; pointer = undefined; };
  for (const event of ['pointerup', 'pointercancel', 'lostpointercapture'] as const) {
    cv.addEventListener(event, e => { if (e.pointerId === pointer) endDrawing(); }, { signal });
  }
  onDispose(() => {
    if (pointer !== undefined && cv.hasPointerCapture(pointer)) cv.releasePointerCapture(pointer);
    endDrawing();
  });
  button('#rv-clearink', 'wb-review-clear-ink', 'clear the ink answer', rvClearInk);
  window.addEventListener('resize', () => { if (VIEW === 'review') rvResizeInk(); }, { signal });
  document.addEventListener('visibilitychange', () => { if (document.hidden) { clearTimeout(wake); rvPauseClock(); } else { rvResumeClock(); rvWait(); } }, { signal });
  button('#rv-reveal', 'wb-review-reveal', 'show the answer', () => {
    rvReveal();
    if (document.activeElement === typein) typein.blur();
  }, 'SPC', 'RET');
  commands.bind('review-typein', 'RET', 'wb-review-reveal');
  for (const [i, grade] of ['again', 'hard', 'good', 'easy'].entries()) {
    const g = i + 1;
    button(`#rv-grades [data-g="${g}"]`, `wb-review-grade-${grade}`, `grade the card ${grade}`, () => rvGrade(g), String(g));
  }
  for (const [mode, label] of [['basic', 'thinking'], ['type', 'typing'], ['pen', 'drawing']] as const) {
    button(`#rv-modes [data-mode="${mode}"]`, `wb-review-mode-${mode}`, `answer by ${label}`, () => {
      rvSetMode(mode); void renderReview();
    });
  }
  button('#rv-undo', 'wb-review-undo', 'undo the latest grade, suspend or bury', rvUndo, 'u');
  button('#rv-suspend', 'wb-review-suspend', 'suspend the current card', () => rvFlag(-1), 's');
  button('#rv-bury', 'wb-review-bury', 'bury the current card', () => rvFlag(-2), 'b');
  button('#rv-ask', 'wb-review-ask', 'ask the assistant about the current card', rvAsk, '?');
  button('#rv-reload', 'wb-review-reload', 'reload cards and reviews from Brain', rvReload, 'r');
  button('#rv-open', 'wb-review-open-source', 'open the Brain record of the current card', () => {
    if (RV.cur) return open('records', { kind: 'brain', id: RV.cur.id });
  }, 'o');
  commands.register('wb-review-deck', 'Review: select a deck', id => open('review', { kind: 'deck', id }), { string: 'Review deck: ', initial: () => RV.deck }, undefined, 'review');
  $<HTMLSelectElement>('#rv-deck')!.addEventListener('change', e => runCommand('wb-review-deck', (e.currentTarget as HTMLSelectElement).value), { signal });
  commands.register('wb-review-retention', 'Review: set desired retention', rvSetRetention, 'Desired retention: ', undefined, 'review');
  $<HTMLInputElement>('#rv-ret')!.addEventListener('input', e => runCommand('wb-review-retention', (e.currentTarget as HTMLInputElement).valueAsNumber), { signal });
}
async function rvAsk() {
  const c = RV.cur; if (!c) return; const box = $('#rv-ai')!; box.hidden = false;
  const sample = await getSample(); if (!sample) { box.textContent = SAMPLE_OFF; return; }
  box.textContent = 'Thinking…';
  try { await sample(`You are helping someone review a flashcard. Give context, one example and, if useful, a mnemonic, in at most 80 words. Plain text.\nFront: ${rvFront(c)}\nBack: ${rvAnswer(c)}\nExtra: ${c.extra}\nTitle: ${c.title}`, { modelTier: 'quick', onText: ({ text }: { text: string }) => { box.textContent = text; } }); }
  catch (e) { box.textContent = `Assistant unavailable (${e?.code || 'error'}).`; }
}
export function registerReview(): void {
  // Reviews left from an earlier page go to Brain now, and whenever the browser is back online.
  window.addEventListener('online', () => void rvSend(true));
  if (outboxList().length) void rvSend(true);
  AGENT_TOOLS.push(
    { name: 'list_due', description: 'Flashcards due now (FSRS-6 over the review log), with their state. deck (an id or a title; :all every card, the default, :none those in no deck) filters; limit defaults to 20.',
      inputSchema: { type: 'object', properties: { deck: { type: 'string' }, limit: { type: 'number' } } },
      run: async ({ deck, limit }: { deck?: string; limit?: number }) => {
        await rvLoad();
        if (RV.history) return `Brain's review history cannot be read: ${RV.history}`;
        const id = deck ? rvDeckId(deck) : ALL;
        if (id === undefined) return `no single deck named ${deck}`;
        const q = rvQueue(id).dueNow.slice(0, +limit! || 20);
        return q.map(x => `${x.c.id} [${rvDeckNames(x.c)}] ${rvFront(x.c).slice(0, 80)} → ${rvAnswer(x.c).slice(0, 60)}${x.st ? ` (D ${x.st.d.toFixed(1)}, S ${x.st.s.toFixed(1)}d)` : ' (new)'}`).join('\n') || 'nothing due';
      } },
  );
}
