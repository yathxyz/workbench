import { SAMPLE_OFF } from '../board/rpc';
import { AGENT_TOOLS, getSample, str } from '../board/tools';
import { $, $$, clamp, cssVar, el } from '../core/dom';
import { appPath } from '../core/urls';
import { toast } from '../shell/chrome';
import { runCommand } from '../shell/view-commands';
import { followFile } from './file-links';
import { viewById, type ViewContext } from './registry';
import { VIEW, viewFocusIntent, viewNavigation } from './switch';

// ------------------------------------------------------------------ flashcards: a review view over cards from notes
// Cards are blocks in notes (card:: basic|reverse|cloze|type|pen; back::; deck::), read through the daemon's index.
// Scheduling is FSRS-6 computed from the append-only review log (.reviews/<host>.jsonl). No scheduling data is written into a note.
/* A flashcard: a block of a note (/api/cards), or one of the sample deck. Cloze cards carry text and cloze, the others front and back. */
interface RvCard { id: string; file: string; line?: number; deck?: string; kind: string; front?: string; back?: string; text?: string; cloze?: number; extra?: string; src: string; status?: string; title?: string; props?: Record<string, string>; body?: string }
/* A line of the review log as the review view writes it: a grade (1-4), an undo (0), a suspend (-1) or a bury (-2). */
type RvLogLine = ReviewLine;
/* A card's FSRS memory state after its reviews. */
interface FsrsState { d: number; s: number; last: number; n: number; lapses: number }
/* How the answer is produced before grading. */
type RvMode = 'basic' | 'type' | 'pen';
interface RvInkPoint { x: number; y: number; p: number }
/* The review view's state. */
interface RvState { cards: RvCard[]; log: RvLogLine[]; mode: RvMode; cur: RvCard | null; revealed: boolean; ret: number; undo: string[]; deck: string; done: number; ink: RvInkPoint[][]; drawing: boolean; loaded: boolean; touched: boolean; source: string }
const FSRS_W = [0.212, 1.2931, 2.3065, 8.2956, 6.4133, 0.8334, 3.0194, 0.001, 1.8722, 0.1666, 0.796, 1.4835, 0.0614, 0.2629, 1.6483, 0.6014, 1.8729, 0.5425, 0.0912, 0.0658, 0.1542];
export const FSRS = (() => {
  const W = FSRS_W, DECAY = -W[20], FACTOR = Math.pow(0.9, 1 / DECAY) - 1, DAY = 86400000;
  const R = (t: number, s: number): number => (s <= 0 ? 0 : Math.pow(1 + FACTOR * t / s, DECAY));
  const ivl = (s: number, r: number): number => Math.max(1, Math.round(s / FACTOR * (Math.pow(r, 1 / DECAY) - 1)));
  const initS: (g: number) => number = g => W[g - 1], initD: (g: number) => number = g => clamp(W[4] - Math.exp(W[5] * (g - 1)) + 1, 1, 10);
  const nextD = (d: number, g: number): number => clamp(W[7] * initD(4) + (1 - W[7]) * (d + (-W[6] * (g - 3)) * (10 - d) / 9), 1, 10);
  const nextS = (d: number, s: number, r: number, g: number, sameDay: boolean): number => {
    if (sameDay) return s * Math.exp(W[17] * (g - 3 + W[18])) * Math.pow(s, -W[19]);
    if (g === 1) return Math.min(W[11] * Math.pow(d, -W[12]) * (Math.pow(s + 1, W[13]) - 1) * Math.exp(W[14] * (1 - r)), s);
    return s * (Math.exp(W[8]) * (11 - d) * Math.pow(s, -W[9]) * (Math.exp(W[10] * (1 - r)) - 1) * (g === 2 ? W[15] : 1) * (g === 4 ? W[16] : 1) + 1);
  };
  const state: (reviews: RvLogLine[]) => FsrsState | null = reviews => {
    let st: FsrsState | null = null;
    for (const r of reviews) {
      const t = Date.parse(r.t);
      if (!st) { st = { d: initD(r.g), s: initS(r.g), last: t, n: 1, lapses: r.g === 1 ? 1 : 0 }; continue; }
      const el: number = (t - st.last) / DAY, sd: boolean = el < 1, r0: number = sd ? 1 : R(el, st.s);
      st = { d: nextD(st.d, r.g), s: nextS(st.d, st.s, r0, r.g, sd), last: t, n: st.n + 1, lapses: st.lapses + (r.g === 1 ? 1 : 0) };
    }
    return st;
  };
  const preview = (st: FsrsState | null, now: number, ret: number) => { const o: Record<number, number> = {}; for (const g of [1, 2, 3, 4]) { let s: number; if (!st) s = initS(g); else { const el = (now - st.last) / DAY, sd = el < 1; s = nextS(st.d, st.s, sd ? 1 : R(el, st.s), g, sd); } o[g] = s < 1 ? 0 : ivl(s, ret); } return o; };
  return { R, ivl, state, preview, DAY };
})();
const SAMPLE_CARDS: RvCard[] = [
  { id: 'c4f2a#^k3m9x2#fwd', file: 'roam/grc/vocab.md', line: 12, deck: 'grc/vocab', kind: 'basic', front: 'ἀρετή', back: 'excellence, virtue', extra: 'Aristotle, EN 1103a. Pen answer in Greek script is the point of this deck.', src: '## ἀρετή ^k3m9x2\ncard:: reverse\ndeck:: grc/vocab\nback:: excellence, virtue\nAristotle, EN 1103a. See [[Nicomachean Ethics notes#^q81ab]].' },
  { id: 'c4f2a#^k3m9x2#rev', file: 'roam/grc/vocab.md', line: 12, deck: 'grc/vocab', kind: 'reverse', front: 'excellence, virtue', back: 'ἀρετή', extra: 'Reverse card of the same block.', src: '## ἀρετή ^k3m9x2\ncard:: reverse          ; one block, two cards: #fwd and #rev\ndeck:: grc/vocab\nback:: excellence, virtue' },
  { id: 'c4f2a#^p01x7', file: 'roam/grc/vocab.md', line: 20, deck: 'grc/vocab', kind: 'basic', front: 'λόγος', back: 'word, reason, account', extra: '', src: '## λόγος ^p01x7\ncard:: basic\ndeck:: grc/vocab\nback:: word, reason, account' },
  { id: 'c4f2a#^a0r1s', file: 'roam/grc/grammar.md', line: 4, deck: 'grc/grammar', kind: 'type', front: 'aorist of λύω, 1 sg. active indicative', back: 'ἔλυσα', extra: 'Augment ε + stem λυ + σ + α.', src: '- aorist of λύω, 1 sg. active indicative ^a0r1s\n  card:: type\n  deck:: grc/grammar\n  back:: ἔλυσα\n  Augment ε + stem λυ + σ + α.' },
  { id: '7d3e5#^nx0m1#c1', file: 'roam/nixos/modules.md', line: 9, deck: 'nixos', kind: 'cloze', text: 'In a NixOS module, {{c1::mkIf}} guards a config block on a condition, and {{c2::mkEnableOption}} declares a boolean `enable` option.', cloze: 1, extra: 'From the anki-sync-server module notes.', src: '## NixOS module helpers ^nx0m1\ncard:: cloze\ndeck:: nixos\nIn a NixOS module, {{c1::mkIf}} guards a config block on a\ncondition, and {{c2::mkEnableOption}} declares a boolean\n`enable` option. Source: [[anki-sync-server module notes]]' },
  { id: '7d3e5#^nx0m1#c2', file: 'roam/nixos/modules.md', line: 9, deck: 'nixos', kind: 'cloze', text: 'In a NixOS module, {{c1::mkIf}} guards a config block on a condition, and {{c2::mkEnableOption}} declares a boolean `enable` option.', cloze: 2, extra: 'Second cloze of the same block.', src: '## NixOS module helpers ^nx0m1\ncard:: cloze            ; one block, two cards: #c1 and #c2' },
  { id: 'b8a2e#^fsrs1', file: 'roam/fsrs.md', line: 7, deck: 'workbench', kind: 'basic', front: 'FSRS: what does stability S mean?', back: 'The interval (days) at which the probability of recall falls to 90 %.', extra: 'R(t) = (1 + F·t/S)^(−w20)', src: '## FSRS: what does stability S mean? ^fsrs1\ncard:: basic\ndeck:: workbench\nback:: The interval (days) at which the probability of recall falls to 90 %.\nR(t) = (1 + F·t/S)^(−w20)' },
  { id: 'b8a2e#^rvlg0', file: 'roam/fsrs.md', line: 14, deck: 'workbench', kind: 'basic', front: 'Which Anki table holds the review history?', back: 'revlog', extra: 'Columns: id (ms), cid, usn, ease 1–4, ivl, lastIvl, factor, time, type.', src: '## Which Anki table holds the review history? ^rvlg0\ncard:: basic\ndeck:: workbench\nback:: revlog' },
  { id: 'e07f3#^bx9dy', file: 'roam/rust/ownership.md', line: 30, deck: 'rust', kind: 'basic', front: 'Rust: what does `Box<dyn Trait>` give you that `impl Trait` does not?', back: 'Dynamic dispatch and a single concrete type: heterogeneous collections and runtime choice of implementation.', extra: '', src: '## Rust: what does `Box<dyn Trait>` give you that `impl Trait` does not? ^bx9dy\ncard:: basic\ndeck:: rust\nback:: Dynamic dispatch and a single concrete type: heterogeneous collections and runtime choice of implementation.' },
  { id: 'f912a#^csw01', file: 'roam/maths/analysis.md', line: 3, deck: 'maths', kind: 'pen', front: 'State the Cauchy–Schwarz inequality', back: '|⟨u, v⟩| ≤ ‖u‖ · ‖v‖', extra: 'Equality iff u and v are linearly dependent. Write it by hand.', src: '## State the Cauchy–Schwarz inequality ^csw01\ncard:: pen              ; default answer mode for this card\ndeck:: maths\nback:: |⟨u, v⟩| ≤ ‖u‖ · ‖v‖\nEquality iff u and v are linearly dependent.' },
];
export const RV: RvState = { cards: [], log: [], mode: 'basic', cur: null, revealed: false, ret: 0.9, undo: [], deck: 'all', done: 0, ink: [], drawing: false, loaded: false, touched: false, source: '' };
let renderGeneration = 0, preferredCard: string | undefined;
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
  rvPauseClock();
}
const rvAnswer: (c: RvCard) => string = c => (c.kind === 'cloze' ? ([...String(c.text || '').matchAll(/\{\{c(\d+)::(.*?)\}\}/g)].find(m => +m[1] === c.cloze)?.[2] || '') : c.back || '');
const rvFront: (c: RvCard) => string = c => (c.kind === 'cloze' ? c.text! : c.front!);
function rvReviewsFor(id: string): RvLogLine[] { const out: RvLogLine[] = []; for (const r of RV.log) { if (r.card !== id) continue; if (r.g === 0) { out.pop(); continue; } if (r.g < 0) continue; out.push(r); } return out; }
function rvFlags(id: string) { let f: { suspended?: boolean; buried?: string } = {}; for (const r of RV.log) { if (r.card !== id) continue; if (r.g === -1) f.suspended = true; if (r.g === -2) f.buried = r.t; if (r.g === 0) f = {}; } return f; }
let loading: Promise<void> | undefined;
function rvLoad(force = false) {
  if (loading) return loading;
  if (!RV.loaded || force) loading = rvFetch().finally(() => { loading = undefined; });
  return loading;
}
async function rvFetch() {
  let cards = SAMPLE_CARDS, log: RvLogLine[] = [], source: string;
  try {
    const [c, r] = await Promise.all([fetch(appPath('/api/cards')).then(x => x.json()), fetch(appPath('/api/reviews')).then(x => x.json())]);
    if (c.error) source = `sample deck (${c.error})`;
    else if (c.cards?.length) { cards = c.cards.filter((x: RvCard) => x.status !== 'retired').map((x: RvCard) => ({ ...x, src: x.src || `${x.title}\n${Object.entries(x.props || {}).map(([k, v]) => `${k.toLowerCase()}:: ${v}`).join('\n')}\n${x.body || ''}`.trim() })); source = c.root; }
    else source = `sample deck (no cards under ${c.root}${c.exists ? '' : ', which does not exist'})`;
    log = r.reviews || [];
  } catch { source = 'sample deck (daemon unreachable)'; }
  RV.cards = cards; RV.log = log; RV.source = source;
  RV.loaded = true;
  const sel = $('#rv-deck') as HTMLSelectElement; const decks = ['all', ...new Set(RV.cards.map(c => c.deck || 'none'))];
  sel.replaceChildren(...decks.map(d => { const o = el('option') as HTMLOptionElement; o.value = d; o.textContent = d; return o; })); sel.value = decks.includes(RV.deck) ? RV.deck : 'all';
}
export function rvQueue() {
  const now = Date.now();
  const list = RV.cards.filter(c => RV.deck === 'all' || (c.deck || 'none') === RV.deck).map(c => {
    const st = FSRS.state(rvReviewsFor(c.id)), fl = rvFlags(c.id);
    const due = st ? (st.s < 1 ? st.last + 600000 : st.last + FSRS.ivl(st.s, RV.ret) * FSRS.DAY) : 0;
    return { c, st, due, skip: fl.suspended || (fl.buried && now - Date.parse(fl.buried) < FSRS.DAY) };
  });
  return { list, dueNow: list.filter(x => !x.skip && (!x.st || x.due <= now)).sort((a, b) => (a.due || 0) - (b.due || 0)) };
}
const fmtIv: (d: number) => string = d => (d === 0 ? '<10 min' : d < 30 ? d + 'd' : d < 365 ? (d / 30).toFixed(1) + 'mo' : (d / 365).toFixed(1) + 'y');
function rvCloze(c: RvCard, show: boolean): DocumentFragment {
  const frag = document.createDocumentFragment(); const re = /\{\{c(\d+)::(.*?)\}\}/g; let last = 0, m: RegExpExecArray | null;
  while ((m = re.exec(c.text!))) { frag.append(c.text!.slice(last, m.index)); const s = el('span'); if (+m[1] === c.cloze) { s.className = show ? 'cloze' : 'blank'; s.textContent = m[2]; } else s.textContent = m[2]; frag.append(s); last = re.lastIndex; }
  frag.append(c.text!.slice(last)); return frag;
}
export async function renderReview(preserve = false, reload = false, deck?: string) {
  const generation = ++renderGeneration, focus = viewFocusIntent, nav = viewNavigation;
  await rvLoad(reload);
  if (generation !== renderGeneration || nav !== viewNavigation || VIEW !== 'review' || !viewById('review')) return;
  let missingDeck = false;
  if (deck !== undefined) {
    const select = $<HTMLSelectElement>('#rv-deck')!;
    missingDeck = !Array.prototype.some.call(select.options, (option: HTMLOptionElement) => option.value === deck);
    if (!missingDeck && deck !== RV.deck) {
      select.value = RV.deck = deck;
      rvClearEntry();
    }
  }
  const q = rvQueue();
  $('#rv-due')!.textContent = q.dueNow.length as unknown as string; $('#rv-new')!.textContent = q.list.filter(x => !x.st && !x.skip).length as unknown as string;
  $('#rv-learnt')!.textContent = q.list.filter(x => x.st && x.st.s >= 21).length as unknown as string; $('#rv-done')!.textContent = RV.done as unknown as string;
  $('#rv-source')!.textContent = RV.source;
  const previous = RV.cur, wanted = preferredCard ?? previous?.id;
  const c = RV.cur = q.dueNow.find(x => x.c.id === wanted)?.c ?? q.dueNow[0]?.c ?? null;
  preferredCard = undefined;
  if (c !== previous) rvResetClock();
  if (preserve && c && c === previous) {
    if (RV.mode === 'pen') rvResizeInk();
  } else {
    RV.revealed = false;
    ['#rv-answer', '#rv-diff', '#rv-ai', '#rv-done-box', '#rv-typebox', '#rv-inkwrap'].forEach(s => { $(s)!.hidden = true; });
    $('#rv-grades')!.hidden = true; $('#rv-reveal')!.hidden = false;
    if (!c) { $('#rv-face')!.textContent = ''; $('#rv-cdeck')!.textContent = RV.deck; $('#rv-ckind')!.textContent = ''; $('#rv-done-box')!.hidden = false; $('#rv-reveal')!.hidden = true; }
    else {
      if (!RV.touched && (c.kind === 'type' || c.kind === 'pen')) rvSetMode(c.kind, true);
      $('#rv-cdeck')!.textContent = `${c.file} · ${c.deck || 'no deck'}`; $('#rv-ckind')!.textContent = `${c.kind} · ${c.id}`;
      const face = $('#rv-face')!; face.replaceChildren(c.kind === 'cloze' ? rvCloze(c, false) : el('div', 'q', null));
      if (c.kind !== 'cloze') $('.q', face)!.textContent = c.front!;
      if (RV.mode === 'type') { $('#rv-typebox')!.hidden = false; ($('#rv-typein') as HTMLInputElement).value = ''; }
      if (RV.mode === 'pen') { $('#rv-inkwrap')!.hidden = false; $('#rv-ghost')!.hidden = true; RV.ink = []; rvResizeInk(); }
    }
  }
  rvSide(c);
  rvResumeClock();
  if (missingDeck) throw new Error('No review deck named ' + deck);
  if (c && RV.mode === 'type' && !RV.revealed && focus === viewFocusIntent && document.activeElement === $('#v-review')) {
    $('#rv-typein')!.focus({ preventScroll: true });
  }
}
function rvSide(c: RvCard | null | undefined) {
  $('#rv-src')!.textContent = c ? c.src : ''; $('#rv-srcfile')!.textContent = c ? `${c.file}${c.line ? ':' + c.line : ''}` : '';
  ($<HTMLButtonElement>('#rv-open')!).disabled = !c || SAMPLE_CARDS.includes(c);
  const kv = $('#rv-state')!; kv.replaceChildren();
  if (c) {
    const st = FSRS.state(rvReviewsFor(c.id)); const rows: [string, string][] = [];
    if (!st) rows.push(['state', 'new'], ['reviews', '0']);
    else { const r = FSRS.R((Date.now() - st.last) / FSRS.DAY, st.s); rows.push(['difficulty D', st.d.toFixed(2) + ' / 10'], ['stability S', st.s.toFixed(2) + ' d'], ['retrievability R', (r * 100).toFixed(1) + ' %'], ['interval @' + RV.ret.toFixed(2), fmtIv(FSRS.ivl(st.s, RV.ret))], ['reviews', st.n + (st.lapses ? ` (${st.lapses} lapses)` : '')], ['last', new Date(st.last).toLocaleString()]); }
    for (const [k, v] of rows) { const a = el('span'); a.textContent = k; const b = el('span'); b.textContent = v; kv.append(a, b); }
  }
  const lg = $('#rv-log')!; lg.replaceChildren(...RV.log.slice(-12).reverse().map(l => { const p = el('pre'); p.textContent = JSON.stringify(l); return p; }));
  if (!RV.log.length) lg.innerHTML = '<pre class="muted">(empty: grade a card)</pre>';
  $('#rv-logfile')!.textContent = '.reviews/<host>.jsonl via wb-web';
}
export function rvReveal() {
  const c = RV.cur; if (!c || RV.revealed) return; RV.revealed = true;
  if (c.kind === 'cloze') $('#rv-face')!.replaceChildren(rvCloze(c, true));
  const a = $('#rv-answer')!; a.hidden = false; a.replaceChildren(); const b = el('div'); b.textContent = rvAnswer(c); a.append(b);
  if (c.extra) { const e = el('div', 'extra'); e.textContent = c.extra; a.append(e); }
  if (RV.mode === 'type') rvDiff(($('#rv-typein') as HTMLInputElement).value, rvAnswer(c));
  if (RV.mode === 'pen') { $('#rv-ghost')!.hidden = false; $('#rv-ghost')!.textContent = rvAnswer(c); }
  const pv = FSRS.preview(FSRS.state(rvReviewsFor(c.id)), Date.now(), RV.ret);
  for (const g of [1, 2, 3, 4]) $('#rv-iv' + g)!.textContent = fmtIv(pv[g]);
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
async function rvAppend(lines: RvLogLine[]) {
  try { await fetch(appPath('/api/reviews'), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ reviews: lines }) }); } catch { toast('Could not write the review log; the daemon is unreachable.'); }
  RV.log.push(...lines);
}
export async function rvGrade(g: number) {
  const c = RV.cur; if (!c || !RV.revealed) return;
  const st = FSRS.state(rvReviewsFor(c.id));
  const ms = elapsed + (shownAt === undefined ? 0 : performance.now() - shownAt);
  const line: RvLogLine = { t: new Date().toISOString(), card: c.id, g, ms: Math.round(ms), mode: RV.mode };
  if (st) line.pre = { d: +st.d.toFixed(2), s: +st.s.toFixed(2), r: +FSRS.R((Date.now() - st.last) / FSRS.DAY, st.s).toFixed(3) };
  if (RV.mode === 'pen' && RV.ink.length) line.ink = { strokes: RV.ink.length, points: RV.ink.reduce((n, s) => n + s.length, 0) };
  await rvAppend([line]); RV.done++; RV.undo.push(c.id); rvClearEntry(); void renderReview();
}
async function rvUndo() { const id = RV.undo.pop(); if (!id) return; await rvAppend([{ t: new Date().toISOString(), card: id, g: 0, note: 'retract previous' }]); RV.done = Math.max(0, RV.done - 1); rvClearEntry(id); void renderReview(); }
async function rvFlag(g: number) { if (!RV.cur) return; await rvAppend([{ t: new Date().toISOString(), card: RV.cur.id, g, note: g === -1 ? 'suspend' : 'bury' }]); rvClearEntry(); void renderReview(); }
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
    for (const g of [1, 2, 3, 4]) $('#rv-iv' + g)!.textContent = fmtIv(pv[g]);
  }
  rvSide(RV.cur);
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
  document.addEventListener('visibilitychange', () => { if (document.hidden) rvPauseClock(); else rvResumeClock(); }, { signal });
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
  button('#rv-undo', 'wb-review-undo', 'undo the latest grade', rvUndo, 'u');
  button('#rv-suspend', 'wb-review-suspend', 'suspend the current card', () => rvFlag(-1), 's');
  button('#rv-bury', 'wb-review-bury', 'bury the current card', () => rvFlag(-2), 'b');
  button('#rv-ask', 'wb-review-ask', 'ask the assistant about the current card', rvAsk, '?');
  button('#rv-reload', 'wb-review-reload', 'reload cards from notes', rvReload, 'r');
  button('#rv-open', 'wb-review-open-source', 'open the source of the current card', () => {
    if (RV.cur && !SAMPLE_CARDS.includes(RV.cur)) void followFile(RV.cur.file, RV.cur.line);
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
  try { await sample(`You are helping someone review a flashcard. Give context, one example and, if useful, a mnemonic, in at most 80 words. Plain text.\nFront: ${rvFront(c)}\nBack: ${rvAnswer(c)}\nExtra: ${c.extra || ''}\nSource: ${c.file}`, { modelTier: 'quick', onText: ({ text }: { text: string }) => { box.textContent = text; } }); }
  catch (e) { box.textContent = `Assistant unavailable (${e?.code || 'error'}).`; }
}
export function registerReview(): void {
  AGENT_TOOLS.push(
    { name: 'list_due', description: 'Flashcards due now (FSRS-6 over the review log), with their state. deck filters; limit defaults to 20.',
      inputSchema: { type: 'object', properties: { deck: { type: 'string' }, limit: { type: 'number' } } },
      run: async ({ deck, limit }: { deck?: string; limit?: number }) => { await rvLoad(); const q = rvQueue().dueNow.filter(x => !deck || x.c.deck === deck).slice(0, +limit! || 20); return q.map(x => `${x.c.id} [${x.c.deck}] ${rvFront(x.c).slice(0, 80)} → ${rvAnswer(x.c).slice(0, 60)}${x.st ? ` (D ${x.st.d.toFixed(1)}, S ${x.st.s.toFixed(1)}d)` : ' (new)'}`).join('\n') || 'nothing due'; } },
    { name: 'create_flashcard', description: 'Write a flashcard as a block in a note: "## front ^anchor" with card::, deck::, back:: fields and the extra as body. It is appended to roam/inbox/cards.md (or path) and indexed. Use it after suggesting cards and getting agreement.',
      inputSchema: { type: 'object', properties: { front: { type: 'string' }, back: { type: 'string' }, deck: { type: 'string' }, kind: { type: 'string', enum: ['basic', 'reverse', 'cloze', 'type', 'pen'] }, extra: { type: 'string' }, source: { type: 'string', description: 'a [[link]] to the note it came from' }, path: { type: 'string' } }, required: ['front'] },
      run: async ({ front, back, deck, kind, extra, source, path }: { front: string; back?: string; deck?: string; kind?: string; extra?: string; source?: string; path?: string }) => {
        const anchor = Math.random().toString(36).slice(2, 8);
        const block = `## ${str(front)} ^${anchor}\ncard:: ${kind || 'basic'}${deck ? `\ndeck:: ${deck}` : ''}${back ? `\nback:: ${str(back)}` : ''}${extra ? `\n${str(extra)}` : ''}${source ? `\nSource: ${source}` : ''}\n`;
        const r = await fetch(appPath('/api/notes/append'), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: path || 'roam/inbox/cards.md', text: block, by: 'assistant' }) }); const j = await r.json(); RV.loaded = false; return `written to ${j.path} as ^${anchor}`;
      } },
  );
}
