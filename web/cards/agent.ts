import { backoff, NET, netKick, SESS, sessPut, TOMBS, WAKE } from '../board/connection';
import { dirty } from '../board/persistence';
import { INFO } from '../board/rpc';
import { notifyAsk } from '../board/shell-tools';
import { badgeOf, updateTitle } from '../canvas/cards';
import { addNode, jumpNode, newAt, viewCenterWorld } from '../canvas/nodes';
import { $, $$, clamp, el } from '../core/dom';
import { activeId, FR, live, nodeList, S } from '../core/state';
import { type AcpNavigationAction, acpReaderActions, FR_FONT, frPromptAvailable, registerAcpEditorCommands } from '../pages/edwin';
import { freeSpot } from '../pages/links';
import { hWs } from '../places/filesystem';
import { toast } from '../shell/chrome';
import { nativeConfirm } from '../shell/confirm';
import { passKey } from '../shell/host-keys';
import { askName, openPicker } from '../shell/palette';
import { runCommand, viewCommands } from '../shell/view-commands';
import { meshRender } from '../views/agents';
import type { SessionRef } from '../views/sessions';
import { setView, VIEW, viewNavigation } from '../views/switch';

// ------------------------------------------------------------------ agent cards: the `acp` kind (30 §1, DESIGN §3.5.2)
// Agent output is untrusted. Every string from the agent, its tool calls and its requests reaches the page through
// textContent (el()), never innerHTML. URLs stay text; only an https: one opens, and only on an explicit click (F-A19).
/* Items keep the sequence of their first journal event, including across updates to their text. */
interface AcpItemBase { seq: number; el?: HTMLElement }
interface AcpChunkStamp { through: number; ts: number; text: string }
interface AcpFirstChunk extends AcpChunkStamp { sessionId?: string; joined?: AcpChunkStamp }
interface AcpChunkItem extends AcpItemBase { k: 'user' | 'asst' | 'thought'; text: string; mid?: string | null; closed?: boolean; journalKey?: string; first?: AcpFirstChunk }
interface AcpNoteItem extends AcpItemBase { k: 'note'; text: string; cls?: string; host?: string; request?: 'Permission' | 'Elicitation' }
interface AcpSepItem extends AcpItemBase { k: 'sep' }
interface AcpToolItem extends AcpItemBase { k: 'tool'; id: string; status: JsonValue; title?: JsonValue; kind?: JsonValue; content?: JsonValue; locations?: JsonValue; rawInput?: JsonValue; rawOutput?: JsonValue; bodyVersion?: number }
interface AcpStatusItem extends AcpItemBase { k: 'status'; plan: string; settings: string }
type AcpItem = AcpChunkItem | AcpNoteItem | AcpSepItem | AcpToolItem | AcpStatusItem;
type AcpItemSeed<T = AcpItem> = T extends AcpItem ? Omit<T, 'seq'> : never;
/* A permission or elicitation request waiting for its answer, keyed by its journal seq (AcpBackend.pending). */
interface AcpPermPending { kind: 'permission'; toolCall: JsonObject; options: JsonObject[]; request?: undefined; sent?: boolean }
interface AcpElicitPending { kind: 'elicitation'; request: JsonObject; toolCall?: undefined; options?: undefined; sent?: boolean }
type AcpPending = (AcpPermPending | AcpElicitPending) & { item?: AcpNoteItem };
/* What a request sent with a rid was, so its error can be reported (AcpBackend.rids). */
interface AcpReqCtx { t: 'prompt' | 'set_mode' | 'revive' | 'authenticate' | 'kill' | 'end' | 'permission' | 'elicitation'; req?: number; epoch?: number | null; submissionId?: string }
// The state panel labels ordinary commands; agent-supplied logins remain explicit controls.
type AcpStateAct = [string, 'wb-agent-restart' | 'wb-agent-reconnect', string];
interface AcpStateSpec { key: string; text: string; hint?: string; auth?: boolean; acts?: AcpStateAct[] }
/* A tool call's diff content (lineDiff) and one of its locations, as the agent sent them. */
interface AcpDiffContent { type?: JsonValue; path?: JsonValue; oldText?: JsonValue; newText?: JsonValue }
interface AcpToolLocation { path?: JsonValue; line?: JsonValue }
/* An agent card's live entry once mountNode and mountAcp have filled it. */
type AcpLive = LiveEntry & { el: HTMLElement; hdr: HTMLElement; body: HTMLElement; logEl: HTMLElement; ta: HTMLTextAreaElement };
interface AcpEditor { buf: EdwinBuffer; frame: EdwinFrame; root: HTMLElement }
export interface AcpComposerDraft { text: string; submissionId?: string }
export const ACP_COMPOSERS = new Map<string, AcpBackend>(), ACP_DRAFTS = new WeakMap<EdwinBuffer, AcpBackend>();
export const ACP_READERS = new WeakMap<EdwinBuffer, AcpBackend>();
let presentationSerial = 0, disclosureSerial = 0;
const disclosures = new WeakMap<HTMLButtonElement, HTMLPreElement | string>();
const PROMPT_MAX = 8388608;   // bytes of UTF-8 in one prompt's blocks (F-A17)
const ACP_STATES = new Set<SessionState | undefined>(['idle', 'running', 'waiting_permission', 'waiting_input', 'done', 'error', 'exited', 'detached']);
export const ACP_BAD = new Set<SessionState | undefined>(['waiting_permission', 'waiting_input', 'error']);
const CHUNK_KIND: Record<string, AcpChunkItem['k']> = { user_message_chunk: 'user', agent_message_chunk: 'asst', agent_thought_chunk: 'thought' };
const TOOL_GLYPH: Record<string, string> = { pending: '○', in_progress: '◐', completed: '✓', failed: '✗' };
const PLAN_GLYPH: Record<string, string> = { pending: '○', in_progress: '◐', completed: '●' };
export const agentLabel = (name: string | undefined): string => (INFO?.agents || []).find(a => a.name === name)?.label || name || 'agent';
export const vtext = (v: unknown): string => (v == null ? '' : typeof v === 'string' ? v : typeof v === 'object' ? JSON.stringify(v) : String(v));
const blockText = (b: any): string => !b || typeof b !== 'object' ? '' : b.type === 'text' ? vtext(b.text) : b.type === 'image' ? '[image]' : b.type === 'audio' ? '[audio]'   // any: an ACP content block from the agent, read by duck typing
  : b.type === 'resource_link' ? vtext(b.name || b.uri) : b.type === 'resource' ? vtext(b.resource?.uri) : '';
const urlHost = (u: JsonValue | undefined): string => { try { return new URL(u as string).host || 'the page'; } catch { return 'the page'; } };

type AcpSplice = [pos: number, remove: number, insert: string];
interface AcpRange {
  item: AcpItem; key: string; index: number; length: number; chars: number;
  heading: number; toolHeader: number; bodyVersion?: number;
}
interface AcpReplayAnchor { key: string; offset: number; range?: AcpRange }
interface AcpReplayPlace {
  point?: AcpReplayAnchor; mark?: AcpReplayAnchor; start?: AcpReplayAnchor;
  expectedPoint: number; expectedMark: number | null;
}
// The Agents detail pane keeps its most recent 16 non-default sessions (including the mounted one).
// Panel readers keep their own folds on the mounted reader, never in the Agents cache.
const ACP_FOLD_LIMIT = 16;
type AcpOverrides = Map<string, true | AcpFirstChunk>;
export const ACP_FOLD_CHOICES = new Map<string, { epoch: number; items: AcpOverrides }>();
function acpItemKey(item: AcpItem) {
  if (item.k === 'tool') return 'tool:' + item.id;
  return ('journalKey' in item && item.journalKey) || item.k + ':' + item.seq;
}
// Preserve the wire content, not the projection (which renders every image as "[image]").
// For text, keep metadata before the text so that two differently coalesced runs can be compared.
function acpTextBlock(block: JsonValue): block is JsonObject & { type: 'text'; text: string } {
  return !!block && typeof block === 'object' && !Array.isArray(block) && block.type === 'text' && typeof block.text === 'string';
}
function acpJournalBlock(block: JsonValue): string {
  if (!acpTextBlock(block)) return 'j' + JSON.stringify(block);
  if (Object.keys(block).length === 2) return 't' + block.text;
  const { text, ...metadata } = block;
  return 'm' + JSON.stringify(metadata) + '\n' + text;
}
function acpSameChoice(choice: true | AcpFirstChunk | undefined, item: AcpItem) {
  if (choice === true) return true;
  if (!choice || item.k !== 'thought' || !item.first) return false;
  const now = item.first;
  // A coalesced event exposes only its terminal timestamp. Match its entire covered
  // payload and timestamp against a run we actually received, never just a common prefix.
  const known = choice.through === now.through ? choice : choice.joined;
  return choice.sessionId === now.sessionId && !!known && known.through === now.through && known.ts === now.ts && known.text === now.text;
}
const ACP_PAINT_BATCH = 128, ACP_PAINT_CHARS = 64 * 1024, ACP_PAINT_MS = 5;
function acpReaderField(text: string): string {
  return text.replace(/\r\n|[\u0000-\u0008\u000b-\u001f\u007f\u2028\u2029]/g, c =>
    c === '\r\n' ? '\n' : c === '\x7f' ? '␡' : c === '\u2028' ? '\\u2028' : c === '\u2029' ? '\\u2029' : String.fromCharCode(0x2400 + c.charCodeAt(0)));
}
const acpIndent = (text: string) => acpReaderField(text).replaceAll('\n', '\n  ');

// Append-only item order. A prefix-sum tree maps item index -> Edwin offset without walking the
// suffix of the journal when an early message grows. Text lives in the journal and Edwin's rope.
export class AcpTranscript {
  private ranges = new Map<AcpItem, AcpRange>();
  private sums = [0];
  private sections: AcpRange[] = [];
  private turns: AcpRange[] = [];
  private tools: AcpRange[] = [];
  private preferences?: AcpOverrides;
  private candidates: AcpRange[] = []; // includes closed children currently hidden inside a closed turn
  private owners: AcpRange[] = []; // parallel to the exact, disjoint pairs supplied to Edwin
  private folds: { s: number; e: number }[] = [];
  private foldFrom = 0; // first item whose published offsets may have changed
  private warnedFolds = false;
  private epoch: number | null = null;
  private place?: AcpReplayPlace;
  private remainder: { range: AcpRange; text: string; offset: number; lastNewline: number; more?: Generator<string, string> } | null = null;
  private replacement: Generator<void, void> | null = null;
  readonly buf: EdwinBuffer;
  readonly frame: EdwinFrame;
  private readonly sid: string;
  private scrollPaused = false;
  private readonly persistChoices: boolean;
  constructor(sid: string, buf: EdwinBuffer, frame: EdwinFrame, persistChoices: boolean) {
    this.sid = sid; this.buf = buf; this.frame = frame; this.persistChoices = persistChoices;
    this.wireScroll();
  }
  // Edwin virtualizes lines, not scrollTop. Its wheel moves point only in the selected frame,
  // and a touch drag does not scroll its window. Use the same shown-line motion for both
  // inputs without selecting the frame (the composer may have focus). All listeners are
  // owned by the disposable reader root, never by the document or a shared Edwin hook.
  private wireScroll() {
    const { frame, buf } = this, Ed = FR.Ed!, root = frame.root;
    const view = (e: Event) => frame.buffer === buf && e.target instanceof Node && frame.sel.view?.contains(e.target);
    let pixels = 0;
    const scroll = (dy: number, mode: number) => {
      const w = frame.sel, lh = parseFloat(getComputedStyle(w.view).lineHeight), rows = Ed.windowRows(w);
      pixels += dy * (mode === 1 ? lh : mode === 2 ? rows * lh : 1);
      const lines = Math.trunc(pixels / lh);
      if (!lines) return;
      pixels -= lines * lh;
      const tail = Math.max(0, buf.rope.length - 1), first = Ed.vLineNo(buf, w.start);
      const bottom = Math.max(1, Ed.vLineNo(buf, tail) - rows + 1);
      const next = clamp(first + lines, 1, Math.max(first, bottom));
      const pt = frame.point(), line = Ed.vLineNo(buf, pt);
      if (next !== first) { this.place = undefined; w.start = Ed.vLineStart(buf, next); }
      if (lines > 0 && next >= bottom) {
        this.scrollPaused = false; frame.setPoint(tail);
      } else if (next !== first) {
        const visible = clamp(line, next, next + rows - 1);
        this.scrollPaused = visible === line && pt >= tail;
        frame.setPoint(visible === line ? pt : Ed.vLineStart(buf, visible));
      } else return;
      ACP_READERS.get(buf)?.scheduleSeen();
    };
    root.addEventListener('wheel', e => {
      if (!view(e) || !e.deltaY) return;
      e.preventDefault(); e.stopPropagation(); // do not also apply Edwin's native wheel step
      scroll(e.deltaY, e.deltaMode);
    }, { capture: true, passive: false });
    let finger: Touch | null = null;
    root.addEventListener('touchstart', e => {
      finger = e.touches.length === 1 && view(e) ? e.touches[0] : null; pixels = 0;
    }, { passive: true });
    root.addEventListener('touchmove', e => {
      if (!finger || e.touches.length !== 1) return;
      const to = e.touches[0], dy = finger.clientY - to.clientY;
      if (!dy || Math.abs(to.clientX - finger.clientX) > Math.abs(dy)) return;
      e.preventDefault(); finger = to; scroll(dy, 0);
    }, { passive: false });
    const end = () => { finger = null; };
    root.addEventListener('touchend', end); root.addEventListener('touchcancel', end);
  }
  private readingPoint(pt: number) {
    // A short scroll can leave point on the empty tail sentinel. At the next edit anchor
    // to the last item's terminator instead: appending *before* the sentinel must not drag
    // point (and therefore Edwin's viewport) through all the new rows.
    return this.scrollPaused ? Math.min(pt, Math.max(0, this.buf.rope.length - 2)) : pt;
  }
  afterCommand(cmd: unknown, failed: boolean) {
    // A short scroll can leave G targeting the very same point. Counted G into history
    // and unrelated commands at the sentinel are not requests to follow.
    if (!failed && this.scrollPaused && this.frame.buffer === this.buf && this.buf.rope.length - this.frame.point() <= 1) {
      const name = FR.L!.cmdName(cmd);
      if (name === 'evil-goto-line' || name === 'end-of-buffer') this.scrollPaused = false;
    }
    this.readFolds();
    ACP_READERS.get(this.buf)?.scheduleSeen();
  }
  get canFold() { return !!(FR.Ed!.setBufferFolds && FR.Ed!.getBufferFolds); }
  get painting() { return !!(this.remainder || this.replacement); }
  showsResult(item: AcpItem) {
    const r = this.ranges.get(item), { frame, buf } = this, w = frame.sel;
    if (!r?.length || frame.buffer !== buf || this.scrollPaused || !w.view.clientHeight) return false;
    // The final blank lines are tail sentinels, not the result. Check the last
    // content line of this item against Edwin's actual, virtualized viewport.
    const start = this.start(r.index), pos = start + Math.max(0, r.length - 2);
    const Ed = FR.Ed!, row = Ed.vLineNo(buf, pos) - Ed.vLineNo(buf, w.start);
    return row >= 0 && row < Ed.windowRows(w) && frame.lineTop(pos) != null;
  }
  private start(index: number) {
    let sum = 0;
    for (; index > 0; index &= index - 1) sum += this.sums[index];
    return sum;
  }
  private grow(range: AcpRange, n: number) {
    range.length += n;
    for (let i = range.index + 1; i < this.sums.length; i += i & -i) this.sums[i] += n;
    this.invalidateFolds(range);
  }
  private register(item: AcpItem, text: string, toolHeader: number): AcpRange {
    const key = acpItemKey(item);
    const index = this.ranges.size, range: AcpRange = { item, key, index, length: 0, chars: 'mid' in item ? item.text.length : 0,
      heading: text.indexOf('\n'), toolHeader, bodyVersion: item.k === 'tool' ? item.bodyVersion : undefined };
    this.sums.push(this.start(index) - this.start(index & (index + 1)));
    this.ranges.set(item, range);
    if (this.isTurn(item)) this.turns.push(range);
    if (item.k === 'tool') this.tools.push(range);
    if (this.isTurn(item) || item.k === 'tool' || item.k === 'thought') {
      this.sections.push(range); this.indexChoice(item, this.folded(item));
    }
    if (this.place) {
      for (const a of [this.place.point, this.place.mark, this.place.start]) if (a?.key === key) a.range = range;
    }
    return range;
  }
  private isTurn(it: AcpItem) { return it.k === 'user' && it.closed; }
  private folded(item: AcpItem) {
    const closed = !this.isTurn(item);
    if (!this.preferences) return closed;
    return acpSameChoice(this.preferences.get(this.ranges.get(item)?.key ?? acpItemKey(item)), item) ? !closed : closed;
  }
  private choose(item: AcpItem, closed: boolean) {
    this.storeChoice(item, closed);
    this.indexChoice(item, closed);
  }
  private storeChoice(item: AcpItem, closed: boolean) {
    const key = this.ranges.get(item)?.key ?? acpItemKey(item);
    if (closed === !this.isTurn(item)) {
      if (this.preferences?.delete(key)) this.dropEmptyChoices();
    } else {
      if (!this.preferences) {
        this.preferences = new Map();
        const s = this.persistChoices ? SESS[this.sid] : undefined;
        if (this.persistChoices && this.epoch !== null && (!s || s.createdAt === this.epoch) && !ACP_READERS.get(this.buf)?.gone && !TOMBS.has(this.sid + ' ' + this.epoch)) {
          ACP_FOLD_CHOICES.set(this.sid, { epoch: this.epoch, items: this.preferences });
          if (ACP_FOLD_CHOICES.size > ACP_FOLD_LIMIT) ACP_FOLD_CHOICES.delete(ACP_FOLD_CHOICES.keys().next().value!);
        }
      }
      this.preferences.set(key, item.k === 'thought' && item.first || true);
    }
  }
  private dropEmptyChoices() {
    if (!this.preferences || this.preferences.size) return;
    if (this.persistChoices && ACP_FOLD_CHOICES.get(this.sid)?.items === this.preferences) ACP_FOLD_CHOICES.delete(this.sid);
    this.preferences = undefined;
  }
  forgetChoices() {
    this.preferences = undefined;
    this.candidates = this.sections.filter(r => !this.isTurn(r.item));
    this.foldFrom = 0;
    this.publishFolds();
  }
  finishReplay() {
    if (!this.preferences?.size) return;
    const absent = new Set(this.preferences.keys());
    for (const { key, item } of this.sections) if (acpSameChoice(this.preferences.get(key), item)) absent.delete(key);
    for (const key of absent) this.preferences.delete(key);
    this.dropEmptyChoices();
  }
  private bound(rows: AcpRange[], pos: number, inclusive: boolean) {
    let lo = 0, hi = rows.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1, at = this.start(rows[mid].index);
      if (at < pos || inclusive && at === pos) lo = mid + 1; else hi = mid;
    }
    return lo;
  }
  private lowerIndex(rows: AcpRange[], index: number) {
    let lo = 0, hi = rows.length;
    while (lo < hi) { const m = (lo + hi) >>> 1; if (rows[m].index < index) lo = m + 1; else hi = m; }
    return lo;
  }
  private invalidateFolds(r: AcpRange) {
    const parent = this.turns[this.lowerIndex(this.turns, r.index + 1) - 1];
    const first = parent && this.candidates[this.lowerIndex(this.candidates, parent.index)] === parent ? parent : r;
    this.foldFrom = Math.min(this.foldFrom, first.index);
  }
  private indexChoice(item: AcpItem, closed: boolean) {
    const r = this.ranges.get(item);
    if (!r) return; // received but not painted; register will pick up the choice
    const i = this.lowerIndex(this.candidates, r.index);
    if ((this.candidates[i] === r) === closed) return;
    if (closed) this.candidates.splice(i, 0, r); else this.candidates.splice(i, 1);
    this.invalidateFolds(r);
  }
  private publishFolds() {
    const set = FR.Ed!.setBufferFolds;
    if (!set) return;
    const keep = this.lowerIndex(this.owners, this.foldFrom);
    this.folds.length = this.owners.length = keep;
    for (let i = this.lowerIndex(this.candidates, this.foldFrom); i < this.candidates.length;) {
      const r = this.candidates[i++], turn = this.isTurn(r.item);
      const after = turn ? this.turns[this.lowerIndex(this.turns, r.index + 1)]?.index ?? this.ranges.size : r.index + 1;
      const s = this.start(r.index) + r.heading;
      const end = this.remainder && after === this.ranges.size
        ? this.start(this.remainder.range.index) + this.remainder.lastNewline : this.start(after) - 1;
      if (end <= s) continue;
      this.folds.push({ s, e: end }); this.owners.push(r);
      if (turn) i = this.lowerIndex(this.candidates, after);
    }
    this.foldFrom = Infinity;
    // Edwin invalidates *all* supplied ranges on edit, so the setter still needs the full list.
    try { set(this.buf, this.folds); }
    catch (e) {
      this.folds.length = this.owners.length = this.foldFrom = 0;
      if (!this.warnedFolds) { this.warnedFolds = true; console.warn('agent transcript: fold publication rejected', e); }
      try { set(this.buf, []); } catch { /* The reader still works if the fold API is unavailable. */ }
    }
  }
  // A foreign range is not evidence about any item, even if it shares a header newline.
  readFolds(republish = true) {
    if (!this.folds.length) return;
    const closed = FR.Ed!.getBufferFolds!(this.buf);
    let i = 0, opened = false;
    for (let j = 0; j < this.folds.length; j++) {
      const { s, e } = this.folds[j];
      while (i < closed.length && closed[i].s < s) i++;
      if (closed[i]?.s === s && closed[i].e === e) i++;
      else { this.choose(this.owners[j].item, false); opened = true; }
    }
    if (opened && republish) this.publishFolds(); // reveal individually folded children of an opened turn
  }
  navigate(action: AcpNavigationAction, desired?: boolean, nativeOpen?: string) {
    this.place = undefined;
    const frame = this.frame, backend = ACP_READERS.get(this.buf)!;
    if (action === 'follow') {
      this.scrollPaused = false; frame.setPoint(Math.max(0, this.buf.rope.length - 1)); backend.scheduleSeen(); return;
    }
    const tools = action.endsWith('tool');
    if (action === 'fold' || action === 'fold-all' || tools) {
      // Before the scheduled first/reset paint, point and preferences can still belong to
      // the old generation. Use the normal render transition before acting on the new one.
      if (this.epoch !== backend.epoch || backend.cleared) {
        backend.render();
        if (backend.transcript !== this) return;
      }
      this.readFolds(); // an unfinished native command may have opened another item
    }
    const pt = frame.point();
    if (action === 'fold' || action === 'fold-all') {
      if (!this.canFold) return;
      const r = this.sections[this.bound(this.sections, pt, true) - 1];
      const turn = this.turns[this.bound(this.turns, pt, true) - 1];
      const target = r && pt < this.start(r.index + 1) ? r : turn;
      if (action === 'fold-all') {
        const items = backend.items; // includes journal records queued for a later paint
        const section = (it: AcpItem) => this.isTurn(it) || it.k === 'tool' || it.k === 'thought';
        const fold = desired ?? items.some(it => section(it) && !this.folded(it));
        for (const it of items) if (section(it)) this.storeChoice(it, fold);
        this.candidates = fold ? this.sections.slice() : [];
        this.foldFrom = 0;
        if (fold && (turn || target)) frame.setPoint(this.start((turn || target).index));
      } else if (target) {
        const fold = desired ?? !this.folded(target.item);
        const i = this.lowerIndex(this.owners, target.index);
        if (!fold && nativeOpen && this.owners[i] === target) {
          // The native catalogue is disjoint and only includes the last supplied closed targets.
          // Point can be on a message inside this turn; address its visible semantic header.
          if (pt > this.folds[i].s) frame.setPoint(this.start(target.index));
          FR.L!.call(nativeOpen, []);
          this.readFolds();
          return;
        }
        this.choose(target.item, fold);
        if (fold) frame.setPoint(this.start(target.index));
      }
      this.publishFolds(); return;
    }
    const rows = tools ? this.tools : this.turns;
    const next = action.startsWith('next'), r = rows[this.bound(rows, pt, next) - (next ? 0 : 1)];
    if (!r) return;
    const pos = this.start(r.index);
    if (tools && this.canFold) {
      const parent = this.turns[this.bound(this.turns, pos, true) - 1];
      if (parent && this.folded(parent.item)) { this.choose(parent.item, false); this.publishFolds(); }
    }
    frame.setPoint(pos);
  }
  private rememberPlace() {
    const expectedPoint = this.frame.point(), point = this.readingPoint(expectedPoint), mark = this.buf.mark;
    const w = FR.Ed!.leaves(this.frame.wroot).find(w => w.buffer === this.buf), tail = this.buf.rope.length - point <= 1;
    const place: AcpReplayPlace = { expectedPoint, expectedMark: mark };
    let at = 0;
    for (const r of this.ranges.values()) {
      const anchor = (p: number) => ({ key: r.key, offset: p - at });
      if (!tail && point >= at && point < at + r.length) place.point = anchor(point);
      if (!tail && w && w.start >= at && w.start < at + r.length) place.start = anchor(w.start);
      if (mark != null && mark >= at && mark < at + r.length) place.mark = anchor(mark);
      at += r.length;
    }
    this.place = place;
  }
  private restorePlace(done: boolean) {
    const p = this.place;
    if (!p) return;
    const pos = (a?: AcpReplayAnchor) => a?.range ? this.start(a.range.index) + Math.min(a.offset, a.range.length - 1) : undefined;
    const ready = (a?: AcpReplayAnchor) => !a || a.range && (a.range !== this.remainder?.range || a.offset < a.range.length);
    if (done || ready(p.point) && ready(p.mark) && ready(p.start)) {
      const pt = pos(p.point), mark = pos(p.mark), start = pos(p.start);
      if (mark != null) this.buf.mark = mark;
      const w = FR.Ed!.leaves(this.frame.wroot).find(w => w.buffer === this.buf);
      if (w && start != null) w.start = start;
      if (pt != null) this.frame.setPoint(pt);
      this.place = undefined;
    } else {
      p.expectedPoint = this.frame.point(); p.expectedMark = this.buf.mark;
    }
  }
  render(dirty: Set<AcpItem>, reset: boolean, epoch: number | null, replayed: boolean) {
    const buf = this.buf;
    // A pending editor command may already have opened a fold but not yet run its post-command hook.
    // Read before an epoch switch or the first splice: the splice invalidates every owner range.
    if (reset || dirty.size || this.painting) this.readFolds(false);
    if (epoch !== this.epoch) {
      const saved = this.persistChoices ? ACP_FOLD_CHOICES.get(this.sid) : undefined;
      this.preferences = saved?.epoch === epoch ? saved.items : undefined;
      if (saved && this.preferences) { ACP_FOLD_CHOICES.delete(this.sid); ACP_FOLD_CHOICES.set(this.sid, saved); }
      this.place = undefined; this.epoch = epoch;
    } else if (reset && this.ranges.size) this.rememberPlace();
    else if (this.place && (this.frame.point() !== this.place.expectedPoint || buf.mark !== this.place.expectedMark)) this.place = undefined;
    if (!reset && buf.rope.length && !this.painting && !dirty.size) { this.restorePlace(replayed); return; }
    // runCallback renders in its finally. Never let it draw between a splice and its folds.
    // Its undo transaction belongs to the Lisp current buffer. Do not finish a draft's undo
    // group if the reader streams in the background; set-buffer selects no frame or window.
    const L = FR.L!, saved = L.call('current-buffer') as EdwinBuffer;
    if (saved !== buf) L.call('set-buffer', [buf]);
    try {
      if (!FR.Ed!.runCallback(() => { this.paint(dirty, reset, replayed); return true; }))
        throw new Error('Edwin could not update the transcript');
    } finally {
      if (saved !== buf) L.call('set-buffer', [saved]);
      buf.undo.length = buf.redo.length = 0; buf.pendingUndo = null;
    }
  }
  private paint(dirty: Set<AcpItem>, reset: boolean, replayed: boolean) {
    const buf = this.buf, ops: AcpSplice[] = [];
    if (reset || !buf.rope.length) {
      // An empty final line is the tail target for Evil's G.
      ops.push([0, buf.rope.length, '\n']); this.ranges.clear(); this.sums = [0];
      this.turns = []; this.tools = []; this.sections = []; this.remainder = this.replacement = null;
      this.candidates.length = this.owners.length = this.folds.length = this.foldFrom = 0;
    }
    const deadline = performance.now() + ACP_PAINT_MS;
    let chars = 0, count = 0, from = this.start(this.ranges.size);
    const parts: string[] = [];
    const flush = () => {
      if (parts.length) { ops.push([from, 0, parts.join('')]); parts.length = 0; }
      if (ops.length) { this.splice(ops); ops.length = 0; }
      from = this.start(this.ranges.size);
    };
    const queue = dirty.values();
    while (count < ACP_PAINT_BATCH && chars < ACP_PAINT_CHARS && (!count || performance.now() < deadline)) {
      count++;
      if (this.replacement) {
        // Only the final step edits Edwin. The old body and its fold remain valid while preparing.
        if (this.replacement.next().done) { this.replacement = null; from = this.start(this.ranges.size); }
        continue;
      }
      if (!this.remainder) {
        const entry = queue.next();
        if (entry.done) break;
        const it = entry.value, r = this.ranges.get(it);
        dirty.delete(it);
        if (r) {
          flush();   // the rope now agrees with every offset in the index
          chars += this.patch(r);
          from = this.start(this.ranges.size);
          continue;
        }
        if (it.k === 'tool') {
          const header = acpToolHeader(it), body = acpToolBody(it), first = body.next();
          this.remainder = { range: this.register(it, header, header.length), text: header + first.value,
            more: first.done ? undefined : body, offset: 0, lastNewline: -1 };
        } else {
          const text = acpReaderText(it);
          this.remainder = { range: this.register(it, text, 0), text, offset: 0, lastNewline: -1 };
        }
      }
      const pending = this.remainder;
      if (pending.more && pending.offset === pending.text.length) {
        const next = pending.more.next();
        pending.text = next.value; pending.offset = 0;
        if (next.done) pending.more = undefined;
      }
      const { text, offset } = pending;
      let end = Math.min(text.length, offset + ACP_PAINT_CHARS - chars);
      if (end < text.length && /[\ud800-\udbff]/.test(text[end - 1])) end++;
      const part = text.slice(offset, end);
      parts.push(part);
      if (pending.more || end < text.length) {
        const newline = part.lastIndexOf('\n'); // inspect only this batch, never rescan a long unterminated line
        if (newline >= 0) pending.lastNewline = pending.range.length + newline;
      }
      this.grow(pending.range, end - offset); chars += end - offset;
      if (!pending.more && end === text.length) this.remainder = null; else pending.offset = end;
    }
    flush();
    if (this.canFold && (count || reset)) this.publishFolds();
    this.restorePlace(replayed && !this.painting && !dirty.size);
  }
  private patch(r: AcpRange): number {
    const it = r.item, at = this.start(r.index);
    let pos = at, remove = r.length, text: string;
    if ('mid' in it) {
      // CRLF can straddle chunks: replace the CR picture with the single newline.
      const back = it.text[r.chars - 1] === '\r' && it.text[r.chars] === '\n' ? 1 : 0;
      pos += r.length - 1 - back; remove = back;
      text = acpIndent(it.text.slice(r.chars - back)); r.chars = it.text.length;
    } else {
      if (it.k === 'tool') {
        const header = acpToolHeader(it);
        if (r.bodyVersion === it.bodyVersion) { remove = r.toolHeader; text = header; }
        else {
          const body = acpToolBody(it), first = body.next();
          if (!first.done) {
            this.replacement = this.replaceTool(r, header, it.bodyVersion, first.value, body);
            return 0;
          }
          text = header + first.value; r.bodyVersion = it.bodyVersion;
        }
        r.toolHeader = header.length; r.heading = header.indexOf('\n');
      } else text = acpReaderText(it);
      const old = this.buf.rope.slice(at, at + remove);
      if (text === old) return 0;
      let pre = 0, suf = 0;
      while (pre < old.length && pre < text.length && old[pre] === text[pre]) pre++;
      while (suf < old.length - pre && suf < text.length - pre && old[old.length - suf - 1] === text[text.length - suf - 1]) suf++;
      pos += pre; remove -= pre + suf; text = text.slice(pre, text.length - suf);
    }
    if (remove || text.length) {
      this.splice([[pos, remove, text]]);
      this.grow(r, text.length - remove);
    }
    return Math.max(remove, text.length);
  }
  private *replaceTool(r: AcpRange, header: string, version: number | undefined, first: string, body: Generator<string, string>) {
    const parts = [header, first];
    for (;;) {
      const next = body.next(); parts.push(next.value);
      if (next.done) break;
      yield;
    }
    const text = parts.join(''), at = this.start(r.index), rope = this.buf.rope, limit = Math.min(text.length, r.length);
    // Compare rope windows rather than materializing a second multi-MiB string; trim both
    // ends so point/mark/viewport on the unchanged suffix keep following the same text.
    let pre = 0, suf = 0;
    while (pre < limit) {
      const end = Math.min(limit, pre + ACP_PAINT_CHARS), old = rope.slice(at + pre, at + end);
      if (old !== text.slice(pre, end)) {
        const start = pre;
        while (old[pre - start] === text[pre]) pre++;
        break;
      }
      pre = end; yield;
    }
    while (suf < limit - pre) {
      const end = Math.min(limit - pre, suf + ACP_PAINT_CHARS), old = rope.slice(at + r.length - end, at + r.length - suf);
      if (old !== text.slice(text.length - end, text.length - suf)) {
        const start = suf;
        while (old[old.length - 1 - (suf - start)] === text[text.length - 1 - suf]) suf++;
        break;
      }
      suf = end; yield;
    }
    r.heading = header.indexOf('\n'); r.toolHeader = header.length; r.bodyVersion = version;
    if (pre + suf !== text.length || pre + suf !== r.length) {
      this.splice([[at + pre, r.length - pre - suf, text.slice(pre, text.length - suf)]]);
      this.grow(r, text.length - r.length);
    }
  }
  private splice(ops: AcpSplice[]) {
    const buf = this.buf;

    // Edwin shifts point like an after-marker and does not shift window start. Keep the reader on the old text,
    // except at EOF. Positions inside a replaced span retain their offset as far as the replacement permits.
    const Ed = FR.Ed!, frame = this.frame, w = Ed.leaves(frame.wroot).find(w => w.buffer === buf);
    let pt = this.readingPoint(frame.buffer === buf ? frame.point() : buf.pt), mark = buf.mark, start = w?.start ?? 0;
    this.scrollPaused = false; // point now has before-gravity on the old text; normal motion to EOF resumes follow
    const tail = buf.rope.length - pt, follow = !this.place?.point && tail <= 1;
    for (const [pos, n, text] of ops) {
      const move = (p: number, after = false) => p < pos || (p === pos && !after) ? p
        : p >= pos + n ? p + text.length - n : pos + Math.min(p - pos, text.length);
      pt = move(pt); if (mark != null) mark = move(mark);
      start = move(start, !follow && !n && text.endsWith('\n'));
    }
    Ed.applyOps(buf, ops, 'agent');
    buf.mark = mark;
    if (w) w.start = start;
    if (frame.buffer === buf) frame.setPoint(follow ? buf.rope.length - tail : pt);
  }
}

export class AcpBackend implements CardBackend {
  declare n: AcpNode; declare L: AcpLive; declare spawn: boolean;
  declare seq: number; declare epoch: number | null; declare sum: SessionSummary | null; declare session: AcpSessionInfo;
  private replayFrom = 0;
  private replacingJournal = false;
  declare tries: number; declare rid: number; declare rids: Map<number, AcpReqCtx>;
  declare items: AcpItem[]; declare changed: Set<AcpItem>; declare byMsg: Map<string, AcpChunkItem>; declare byTool: Map<string, AcpToolItem>;
  declare pending: Map<number, AcpPending>; declare waiting: Map<string, AcpNoteItem>; declare panels: Map<number, HTMLElement>;
  readonly unheld = new Map<number, AcpPending>();   // unanswerable since hello; retain metadata for the replayed outcome
  statusItem?: AcpStatusItem;
  private submission?: { id: string; text: string };
  private sending = false;
  declare seenSent: number;
  declare ws: WebSocket | null; declare timer: number | undefined; declare raf: number | undefined;
  declare waitHub: boolean; declare final: boolean; declare opened: boolean; declare helloSeen: boolean; declare replayed: boolean;
  declare gone?: boolean; declare missing?: boolean; declare failed?: string | null; declare restarting?: boolean; declare disposed?: boolean;
  declare ended?: number | null; declare cleared?: boolean; declare authNeeded?: boolean;
  declare modeSeen?: string; declare modeWanted?: string | null; declare planKey?: string; declare stateKey?: string;
  editor: AcpEditor | null = null;
  transcript: AcpTranscript | null = null;
  transcriptTried = false;
  readonly commandTarget: string;
  private readonly viewer?: SessionRef;
  get agents(): boolean { return this.viewer !== undefined; }
  constructor(n: AcpNode, L: AcpLive, viewer?: SessionRef, saved?: AcpComposerDraft) {
    this.viewer = viewer;
    this.commandTarget = `agent-presentation:${++presentationSerial}`;
    this.n = n; this.L = L; this.spawn = !this.agents && !!n._spawn; delete n._spawn;
    this.seq = 0; this.epoch = viewer?.epoch ?? null; this.sum = null; this.session = {}; this.tries = 0; this.rid = 0; this.rids = new Map();
    this.items = []; this.changed = new Set(); this.byMsg = new Map(); this.byTool = new Map(); this.pending = new Map(); this.waiting = new Map();
    this.panels = new Map(); this.seenSent = 0;
    if (saved) {
      L.ta.value = saved.text;
      if (saved.submissionId) this.submission = { id: saved.submissionId, text: saved.text };
    }
    this.L.el.dataset.acpPresentation = this.commandTarget;
    ACP_COMPOSERS.set(this.commandTarget, this); this.editorAvailability();
    this.mountTranscript();
    this.connect();
  }
  get dead() { return this.gone || this.missing || !this.sum?.alive; }
  get parked() { return this.L.viewerVisible?.() === false; }
  private get heldSubmission() { return this.L.viewerVisible ? this.submission : undefined; }
  private get composerLocked() { return this.sending || !!this.heldSubmission; }
  get canDiscardDraft() { return !this.parked && !this.disposed && !this.sending && !!this.heldSubmission; }
  state(): SessionState | '' { return this.gone || this.missing ? 'exited' : ACP_STATES.has(this.sum?.state) ? this.sum!.state : ''; }
  stateText(): string { return this.restarting ? 'ending…' : this.gone ? 'ended' : this.missing ? 'no session' : (this.sum?.state || '…').replace(/_/g, ' '); }
  promptable(): boolean { return !this.parked && !this.dead && !this.sum!.fault && this.sum!.acp?.activity === 'none' && !this.sending && this.replayed && this.ws?.readyState === 1; }
  modeNow(): string { return this.modeSeen ?? (this.sum?.acp?.modeId || this.session.modes?.currentModeId || ''); }   // the agent's latest word wins
  mode(): string { return this.modeWanted ?? this.modeNow(); }
  private matchesViewer(s?: SessionSummary): boolean {
    return !this.viewer || s?.createdAt === this.viewer.epoch && s.host === this.viewer.source;
  }
  connect() {
    if (this.disposed) return;
    if (this.L.viewerVisible && !this.matchesViewer(SESS[this.n.id])) return this.goneElsewhere();
    clearTimeout(this.timer); WAKE.delete(this);
    this.waitHub = false; this.final = false; this.opened = false; this.helloSeen = false; this.replayed = false;   // per connection (F-A4)
    const n = this.n, ws = this.ws = new WebSocket(hWs(null, '/acp'));
    ws.onopen = () => {
      if (this.disposed || ws !== this.ws || ws.readyState !== 1) return;
      if (this.L.viewerVisible && !this.matchesViewer(SESS[n.id])) return this.goneElsewhere();
      ws.send(JSON.stringify({ t: 'open', id: n.id, since: this.seq, ...(this.spawn ? { agent: n.agent, cwd: n.cwd } : this.epoch != null ? { epoch: this.epoch } : {}) }));
      this.opened = true;
    };
    ws.onmessage = ev => { if (ws !== this.ws) return; let m; try { m = JSON.parse(ev.data); } catch { return; } this.onMessage(m); };
    ws.onclose = ev => { if (ws === this.ws) this.onClose(ev); };
    this.schedule();
  }
  onMessage(m: AcpServerMsg) {
    if (this.disposed || this.agents && this.gone) return;
    const summary = m.t === 'hello' || m.t === 'info';
    if (summary && !this.matchesViewer(m.info) || (summary || this.L.viewerVisible) && !this.matchesViewer(SESS[this.n.id])) {
      this.goneElsewhere(); return;
    }
    if (m.t === 'hello') {
      const info = m.info || {} as AcpInfo;
      if (m.status === 'new' && this.n.adopted) { delete this.n.adopted; dirty(); }
      this.helloSeen = true; this.tries = 0; this.spawn = false; this.missing = false; this.gone = false; this.failed = null;
      this.L.el.classList.remove('net-wait');
      if (m.reset) this.clear();   // F-A1: transcript, pending and cursor, before the replay
      this.replayed = false; this.replayFrom = m.from;
      if (!this.seq) this.replacingJournal = true; // fresh attach or reset, not a since-cursor catch-up
      if (info.createdAt !== this.epoch) { this.seenSent = 0; this.draftEdited(); }
      this.epoch = info.createdAt ?? null;   // F-A2: sent on reopen, permission and elicitation
      if (m.from > this.seq + 1) this.add({ k: 'note', text: '… earlier messages not shown (replay truncated)' });
      // An answer may have been lost with the old socket: what the hub still holds can be answered again, the rest is gone
      const held = new Set((Array.isArray(info.acp?.pending) ? info.acp.pending : []).map(x => Number(x?.req)));
      for (const [req, p] of this.pending) if (held.has(req)) p.sent = false; else this.retireRequest(req);
      this.setInfo(info);
    } else if (m.t === 'ev') this.fold(m.ev);
    else if (m.t === 'replayed') {
      this.seq = Math.max(this.seq, m.head || 0); this.replayed = true; this.unheld.clear(); this.syncStatus();
      this.sending = false; this.schedule(); // replay ending without an echo does not resolve a submission
    }
    else if (m.t === 'info') this.setInfo(m.info || {} as AcpInfo);
    else if (m.t === 'error') this.onError(m);
    else if (m.t === 'gone') this.goneElsewhere(m.epoch);
  }
  onError(m: Extract<AcpServerMsg, { t: 'error' }>) {
    const ctx = m.rid != null ? this.rids.get(m.rid) : null, name = this.n.name, why = vtext(m.error) || vtext(m.code);
    if (ctx) this.rids.delete(m.rid!);
    if (!this.helloSeen && !ctx) {   // a failed open: the web closes 1000 and nothing reconnects (F-A4)
      this.final = true;
      if (m.code === 'not_found' || this.spawn) this.missing = true;   // a spawning open that failed left no session either
      this.failed = m.code === 'not_found' ? null : why;
      return this.schedule();
    }
    if (ctx?.t === 'kill' && this.restarting) {
      if (m.code === 'not_found') return this.renew();   // already forgotten: start the new session straight away
      this.restarting = false;
    }
    if (m.code === 'stale') toast(name + ': this request belongs to an ended session');
    else if (m.code === 'already_resolved') toast(name + ': already answered elsewhere');
    else if (ctx) toast(name + ': ' + why);
    else this.add({ k: 'note', cls: 'err', text: why });
    const p = ctx?.req != null && ctx.epoch === this.epoch ? this.pending.get(ctx.req) : null;
    if (p) { if (m.code === 'stale' || m.code === 'already_resolved') this.retireRequest(ctx!.req!); else p.sent = false; }
    if (ctx?.t === 'prompt' && ctx.submissionId === this.submission?.id) {
      if (this.heldSubmission && m.code === 'receipt_unavailable') this.sending = false;
      else this.draftEdited();
    }
    if (ctx?.t === 'set_mode') this.modeWanted = null;
    this.schedule();
  }
  onClose(ev: CloseEvent) {
    if (this.disposed) return;
    if (this.restarting && ev.code === 1000) return this.renew();   // the kill-forget finished: a new session (F-A3)
    this.restarting = false; this.replayed = false;
    // §3.5.4: 1000/1008/1009 are final and keep the card's state; 1013 waits for the hub; the rest back off.
    if (this.final || this.gone || [1000, 1008, 1009].includes(ev.code)) {
      this.final = true; WAKE.delete(this); this.L.el.classList.remove('net-wait');
      if (ev.code === 1008 || ev.code === 1009) this.failed = 'connection closed: ' + (ev.code === 1009 ? 'message too big' : 'protocol error') + ' (' + ev.code + ')';
      else if (!this.missing && !this.gone && !this.failed) this.failed = 'connection closed';
      this.sending = false;
      return this.schedule();
    }
    this.L.el.classList.add('net-wait'); WAKE.add(this); this.schedule();
    if (ev.code === 1013) { this.waitHub = true; this.timer = setTimeout(() => this.wake(), 30000); return; }
    netKick();
    if (NET.state !== 'signed_out' && NET.state !== 'forbidden') this.timer = setTimeout(() => this.connect(), backoff(this.tries++));
  }
  wake() { if (!this.disposed && !this.final && this.ws?.readyState! > 1) { this.tries = 0; this.connect(); } }
  reconnect() { if (!this.parked && !this.disposed && this.ws?.readyState! > 1) { this.tries = 0; this.failed = null; this.connect(); } }
  // /rpc or /acp `gone`: the session was forgotten in another tab or by wb; never respawn on our own (ROB-19)
  goneElsewhere(epoch?: number | null) {
    if (!this.L.viewerVisible && epoch != null && ACP_FOLD_CHOICES.get(this.n.id)?.epoch === epoch) ACP_FOLD_CHOICES.delete(this.n.id);
    if (this.disposed || this.restarting || this.gone) return;
    if (epoch != null && (epoch === this.ended || (this.epoch != null && epoch !== this.epoch))) return;   // F-A3: our own restart's old epoch
    this.gone = true; this.final = true; clearTimeout(this.timer); WAKE.delete(this); this.L.el.classList.remove('net-wait');
    try { this.ws?.close(); } catch {}
    this.sending = false;
    this.schedule();
  }
  setInfo(info: AcpInfo) {
    const { session, ...sum } = info;
    if (session) this.session = session;
    this.sum = sum; if (!this.L.viewerVisible) sessPut(sum); this.schedule();
  }
  refresh() {   // sessChanged: /rpc may carry a fresher summary of the same incarnation
    const s = SESS[this.n.id]; if (s && s.createdAt === this.epoch && this.matchesViewer(s)) this.sum = s;
    this.schedule();
    if (!this.L.viewerVisible) this.maybeSeen();
  }
  send(m: AcpClientMsg, ctx?: AcpReqCtx, early?: boolean): boolean {   // early: also before this connection's hello, for requests the epoch guards
    const viewer = this.viewer;
    if (this.parked || viewer && (this.disposed || this.gone || !this.helloSeen || this.epoch !== viewer.epoch || !this.matchesViewer(SESS[this.n.id]))) return false;
    if (!this.opened || this.ws?.readyState !== 1 || !(early || this.helloSeen)) return false;
    if (ctx) { m.rid = ++this.rid; this.rids.set(m.rid, ctx); if (this.rids.size > 100) this.rids.delete(this.rids.keys().next().value!); }
    this.ws!.send(JSON.stringify(m)); return true;
  }
  private sendPrompt(text: string, submissionId?: string) {
    if (this.parked) throw new Error(this.n.name + ': the session viewer is hidden');
    if (!this.promptable()) {
      const s = this.sum!;
      throw new Error(this.n.name + (this.dead ? ' is not running' : s.fault ? ' has a fault: ' + vtext(s.fault.message) : s.acp?.activity !== 'none' || this.sending ? ' is busy' : ' is not connected'));
    }
    const blocks: JsonObject[] = [{ type: 'text', text }];
    if (new TextEncoder().encode(JSON.stringify(blocks)).length > PROMPT_MAX) throw new Error(this.n.name + ': the prompt is over 8 MiB');
    const epoch = this.viewer?.epoch ?? (submissionId ? this.epoch! : undefined);
    if (!this.send({ t: 'prompt', blocks, epoch, submissionId },
      { t: 'prompt', submissionId })) throw new Error(this.n.name + ' is not connected');
  }
  submit() {
    const text = this.L.ta.value;
    if (this.parked || !text.trim() || this.composerLocked || this.editor) return;
    // Only the composer needs a replayable acknowledgement. Plain HTTP may not expose randomUUID.
    const id = crypto.randomUUID?.() ??
      Array.from(crypto.getRandomValues(new Uint32Array(4)), x => x.toString(16).padStart(8, '0')).join('');
    try { this.sendPrompt(text, id); } catch (e) { toast(e.message); return; }
    this.submission = { id, text };
    this.sending = this.L.ta.readOnly = true;
    this.schedule();
  }
  retrySubmission() {
    const submission = this.heldSubmission;
    if (!submission || !this.promptable()) return;
    // The hub deduplicates this exact submission. If it already accepted it,
    // the retry won't produce another journal echo; keep the draft unconfirmed.
    try { this.sendPrompt(submission.text, submission.id); } catch (e) { toast(e.message); }
  }
  discardSubmission() {
    if (!this.canDiscardDraft) return;
    this.L.ta.value = '';
    this.draftEdited();
  }
  editorAvailability() {
    const b = $('.ag-edit', this.L.body) as HTMLButtonElement | null; if (!b) return;
    b.hidden = !frPromptAvailable();
    b.disabled = this.parked || !!this.disposed || this.L.ta.disabled || this.composerLocked || !!this.editor;
  }
  mountTranscript() {
    if (!this.agents || this.transcriptTried || this.disposed || this.parked || !frPromptAvailable()) return;
    this.transcriptTried = true;   // decide on the first ready transition, never after the user leaves a control
    if (this.L.el.contains(document.activeElement) || this.editor
        || [...this.pending.values()].some(p => p.kind === 'elicitation' && p.request.mode !== 'url')) return;
    const Ed = FR.Ed!, L = FR.L!, host = el('div', 'ag-reader');
    let buf: EdwinBuffer | null = null, frame: EdwinFrame | null = null;
    let reader: AcpTranscript;
    try {
      buf = L.call('get-buffer-create', [L.call('generate-new-buffer-name', [' *agent-transcript ' + this.n.id + '*'])]) as EdwinBuffer;
      buf.mode = 'wb-agent-transcript-mode';
      Object.defineProperty(buf, 'readOnly', { value: true, writable: false });
      host.setAttribute('role', 'region'); host.setAttribute('aria-label', 'Agent transcript');
      frame = Ed.makeFrame(host, { buffer: buf, kind: 'card', fontSize: FR_FONT });
      $('.ed-input', host)!.setAttribute('aria-label', 'Agent transcript keyboard input');
      reader = new AcpTranscript(this.n.id, buf, frame, !this.L.viewerVisible);
    } catch (e) {
      this.destroyTranscript(buf, frame ?? Ed.E.frames.find(f => f.root === host) ?? null);
      console.warn('agent transcript: Edwin frame not loaded', e);
      return;
    }
    this.transcript = reader;
    ACP_READERS.set(buf, this);
    this.L.logEl.replaceWith(acpReaderActions(reader), host);
    this.L.logEl.replaceChildren();
    for (const it of this.items) delete it.el;
    this.changed = new Set(this.items);
    this.schedule();
  }
  destroyTranscript(buf: EdwinBuffer | null, frame: EdwinFrame | null) {
    $('.ag-reader-actions', this.L.body)?.remove();
    try { frame?.destroy(); } catch (e) { console.warn('agent transcript: could not destroy frame', e); }
    if (buf) {
      ACP_READERS.delete(buf);
      try { if (FR.Ed!.E.buffers.includes(buf)) FR.L!.call('kill-buffer', [buf]); } catch (e) { console.warn('agent transcript: could not kill buffer', e); }
    }
  }
  fallbackTranscript(reader: AcpTranscript) {
    this.transcript = null;
    this.destroyTranscript(reader.buf, reader.frame);
    reader.frame.root.replaceWith(this.L.logEl);
    this.changed = new Set(this.items);
  }
  editPrompt() {
    if (this.parked) return;
    if (this.editor) { this.editor.frame.focus(); return; }
    if (!frPromptAvailable() || this.disposed || this.L.ta.disabled || this.composerLocked) return;
    const Ed = FR.Ed!, L = FR.L!, root = el('div', 'ag-editor'), head = el('div', 'ag-editor-head'), host = el('div', 'ag-editor-host');
    const send = el('button', '', 'Send'), back = el('button', '', 'Back');
    send.type = back.type = 'button';
    const finish = (name: 'wb-agent-prompt-send' | 'wb-agent-prompt-back') => {
      const editor = this.editor;
      if (!this.parked && editor?.root === root) Ed.withFrame(editor.frame, () => runCommand(name));
    };
    send.onclick = () => finish('wb-agent-prompt-send'); back.onclick = () => finish('wb-agent-prompt-back');
    head.append(el('span', '', 'Prompt · local, unsaved'), send, back); root.append(head, host);
    let buf: EdwinBuffer | null = null, frame: EdwinFrame | null = null;
    try {
      buf = L.call('get-buffer-create', [L.call('generate-new-buffer-name', [' *agent-prompt*'])]) as EdwinBuffer;
      buf.mode = 'wb-agent-prompt-mode'; buf.text = this.L.ta.value; buf.pt = buf.text.length; buf.modified = false;
      $('.ag-transcript', this.L.body)!.append(root);
      frame = Ed.makeFrame(host, { buffer: buf, kind: 'card', fontSize: FR_FONT });
      this.editor = { buf, frame, root }; ACP_DRAFTS.set(buf, this);
      frame.focus(); Ed.withFrame(frame, () => L.call('evil-insert-state'));
      this.L.ta.readOnly = true; this.editorAvailability(); this.schedule();
    } catch (e) {
      this.editor = null;
      try { frame?.destroy(); } finally { if (buf) { ACP_DRAFTS.delete(buf); L.call('kill-buffer', [buf]); } root.remove(); }
      toast('Prompt editor: ' + (e?.message || e));
    }
  }
  finishPrompt(send: boolean, focus = true) {
    const ed = this.editor; if (!ed || !this.disposed && this.parked) return;
    this.editor = null; ACP_DRAFTS.delete(ed.buf);
    const text = ed.buf.text;
    if (ed.buf.modified || text !== this.L.ta.value) this.draftEdited();
    this.L.ta.value = text; this.L.ta.readOnly = this.composerLocked;
    try { ed.frame.destroy(); } finally {
      try { FR.L!.call('kill-buffer', [ed.buf]); } finally { ed.root.remove(); this.editorAvailability(); }
    }
    if (!this.disposed) { if (send) this.submit(); if (focus) this.L.ta.focus(); this.schedule(); }
  }
  composerDraft(): AcpComposerDraft {
    const editor = this.editor?.buf, text = editor?.text ?? this.L.ta.value;
    return { text, submissionId: !editor?.modified && this.submission?.text === text ? this.submission.id : undefined };
  }
  draftEdited() {
    if (!this.submission) return;
    this.submission = undefined; this.sending = false; this.schedule();
  }
  input(d: string) {   // duck typing: a trailing \r prompts (or throws); anything else drafts into the composer
    if (this.parked || this.heldSubmission) return;
    if (!d.endsWith('\r')) { this.draftEdited(); this.L.ta.value += d; return; }
    this.sendPrompt(d.slice(0, -1));
  }
  private echoed(text: string) {
    this.draftEdited();
    const editor = this.editor;
    if (editor?.buf.modified || (editor?.buf.text ?? this.L.ta.value) !== text) return;
    this.L.ta.value = '';
    if (editor) { editor.buf.text = ''; editor.frame.setPoint(0); }
  }
  cancel() { this.send({ t: 'cancel' }); }
  setMode(modeId: string) { if (this.send({ t: 'set_mode', modeId }, { t: 'set_mode' })) this.modeWanted = modeId; else toast(this.n.name + ': not connected'); this.schedule(); }
  revive() { if (!this.send({ t: 'revive' }, { t: 'revive' })) toast(this.n.name + ': not connected'); }
  authenticate(methodId: string) { if (!this.send({ t: 'authenticate', methodId }, { t: 'authenticate' })) toast(this.n.name + ': not connected'); }
  answer(req: number, t: 'permission' | 'elicitation', body: { outcome: JsonValue } | { response: JsonValue }, p: AcpPending, ep: number | null) {   // p, ep: the request and the incarnation its panel was rendered from (ROB-2)
    if (this.pending.get(req) !== p || ep !== this.epoch || p.sent) return;
    if (this.gone || this.missing) { this.pending.delete(req); this.schedule(); return toast(this.n.name + ': this request belongs to an ended session'); }
    if (!this.send({ t, req, epoch: ep, ...body } as AcpClientMsg, { t, req, epoch: ep }, true)) return toast(this.n.name + ': not connected');
    p.sent = true; this.schedule();
  }
  answerPermission(req: number, optionId: string, p: AcpPending, ep: number | null) { this.answer(req, 'permission', { outcome: optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' } }, p, ep); }
  answerElicitation(req: number, response: JsonObject, p: AcpPending, ep: number | null) { this.answer(req, 'elicitation', { response }, p, ep); }
  get killEpoch(): number | undefined { return this.epoch ?? SESS[this.n.id]?.createdAt; }
  private processSerial = 0;
  get processVersion(): number { return this.processSerial; }
  private connectedEpoch(): number | undefined {
    const s = SESS[this.n.id], ep = this.epoch;
    if (ep != null && !this.disposed && !this.gone && !this.missing && !this.parked && !this.restarting &&
      this.helloSeen && this.ws?.readyState === 1 && (!s || s.createdAt === ep) && this.matchesViewer(s)) return ep;
  }
  endEpoch(): number | undefined { return this.sum?.alive ? this.connectedEpoch() : undefined; }
  // Start new session: forget this one, wait for the close 1000, then spawn.
  restart() {
    if (this.agents || this.restarting || this.disposed) return;
    if (this.gone || this.missing) return this.renew();
    const epoch = this.connectedEpoch(), process = this.processVersion, navigation = viewNavigation, alive = !!this.sum?.alive;
    if (epoch === undefined) return toast(this.n.name + ': not connected; reconnect first');
    nativeConfirm({
      title: 'Start a new session?', confirm: 'Start new session',
      message: this.n.name + (alive ? ' · this ends the current process and starts a new session.' : ' · this replaces the previous session and transcript.'),
    }, () => {
      if (viewNavigation !== navigation || S.nodes[this.n.id] !== this.n || live[this.n.id]?.backend !== this ||
        this.connectedEpoch() !== epoch || this.processVersion !== process || !!this.sum?.alive !== alive)
        return toast('The session changed. Request a new session again.');
      if (!this.send({ t: 'kill', forget: true, epoch }, { t: 'kill' })) return;
      this.restarting = true; this.ended = epoch; this.schedule();
    });
  }
  renew() {
    const old = this.ws; this.ws = null; try { old?.close(); } catch {}
    this.restarting = false; this.missing = false; this.gone = false; this.failed = null; this.sum = null; this.session = {}; this.draftEdited();
    this.clear(); this.spawn = true; this.tries = 0; this.connect();
  }
  end() {
    const epoch = this.endEpoch();
    if (epoch !== undefined) this.send({ t: 'kill', forget: false, epoch }, { t: 'end' });
  }
  // The card goes: forget the session. Without an open socket the kill waits for the server (as for PTY cards).
  kill() {
    if (this.agents) return this.dispose();
    if (this.disposed) return;
    const ws = this.ws, epoch = this.killEpoch, ended = this.gone || this.missing;
    if (!ended && this.opened && ws?.readyState === 1 && (epoch !== undefined || this.spawn)) {
      this.stop();
      if (epoch !== undefined && !this.spawn) {
        ws.send(JSON.stringify({ t: 'kill', forget: true, epoch }));
        setTimeout(() => ws.close(), 5000);   // close 1000 normally follows the kill acknowledgement
      } else {
        // The spawn has gone out but its identity is not known yet. Reap only what this open created.
        ws.onmessage = ev => {
          let m: AcpServerMsg; try { m = JSON.parse(ev.data); } catch { return; }
          if (m.t !== 'hello') return;
          ws.onmessage = null;
          if (m.status === 'new') ws.send(JSON.stringify({ t: 'kill', forget: true, epoch: m.info.createdAt }));
          setTimeout(() => ws.close(), 5000);
        };
      }
      return;
    }
    this.dispose();
    if (!ended && epoch !== undefined) new Reap('/acp', { t: 'open', id: this.n.id, since: this.seq, epoch },
      { t: 'kill', forget: true, epoch }, (m: Extract<AcpServerMsg, { t: 'hello' }>) => m.info?.createdAt === epoch);
  }
  stop() {
    this.disposed = true;
    ACP_COMPOSERS.delete(this.commandTarget); clearTimeout(this.timer); WAKE.delete(this); cancelAnimationFrame(this.raf!);
    try { this.finishPrompt(false, false); } finally {
      const reader = this.transcript;
      if (reader) { this.transcript = null; this.destroyTranscript(reader.buf, reader.frame); reader.frame.root.remove(); }
    }
  }
  dispose() { this.stop(); try { this.ws?.close(); } catch {} }   // the card went in another tab: close here, the session is not ours to end
  reveal() {
    if (this.disposed || this.parked) return;
    this.mountTranscript(); this.schedule();
  }
  private unreadResult() {
    const s = this.sum, a = s?.acp;
    if (a && (s.state === 'done' || s.state === 'error') && a.headSeq > a.seenSeq && a.headSeq > this.seenSent) return a.headSeq;
  }
  scheduleSeen() {
    if (this.L.viewerVisible && this.unreadResult() !== undefined) this.schedule(true);
  }
  private resultVisible() {
    for (let i = this.items.length - 1; i >= 0; i--) {
      const item = this.items[i];
      if (item.k === 'sep' || item.k === 'status') continue;
      if (this.transcript) return this.transcript.showsResult(item);
      if (!item.el) return false;
      const log = this.L.logEl, bottom = item.el.getBoundingClientRect().bottom, box = log.getBoundingClientRect();
      return bottom > box.top && bottom <= box.bottom;
    }
    return false;
  }
  maybeSeen() {   // seen only when the user can see the result (§3.4.6)
    const head = this.unreadResult();
    if (head === undefined || document.visibilityState !== 'visible' || !document.hasFocus()) return;
    if (this.L.viewerVisible) {
      if (this.parked || this.editor || !this.L.el.contains(document.activeElement) ||
          !this.replayed || this.seq < head || this.changed.size || this.transcript?.painting || !this.resultVisible()) return;
    } else if (this.agents
      ? VIEW !== 'agents' || live.$agents !== this.L || this.L.el.hidden || !this.L.el.getClientRects().length
      : VIEW !== 'canvas' || activeId !== this.n.id) return;
    if (this.send({ t: 'seen', seq: head })) this.seenSent = head;
  }
  text(max = 40): string {   // the transcript's last lines as plain text: read_node, snapshots, the navigator
    const out: string[] = [];
    for (let i = this.items.length - 1; i >= 0 && out.length < max; i--) {
      const it = this.items[i], t = it.k === 'user' ? '› ' + it.text : it.k === 'asst' ? it.text : it.k === 'note' ? '· ' + it.text
        : it.k === 'tool' ? '⚙ ' + (vtext(it.kind) || 'tool') + ' ' + vtext(it.title) + ' [' + vtext(it.status) + ']' : '';
      if (t) out.unshift(...t.split('\n').slice(-(max - out.length)));
    }
    return out.join('\n');
  }
  clear() {   // the panels go at once: no button of the old incarnation survives until the next frame
    this.items = []; this.changed.clear(); this.byMsg.clear(); this.byTool.clear(); this.pending.clear(); this.waiting.clear();
    this.unheld.clear(); this.statusItem = undefined;
    for (const P of this.panels.values()) P.remove();
    this.panels.clear();
    this.seq = 0; this.cleared = true; this.authNeeded = false; this.modeSeen = undefined;
  }
  add<T extends AcpItemSeed>(seed: T, seq = this.seq): T & { seq: number } {
    const it = Object.assign(seed, { seq }); this.items.push(it); this.changed.add(it); return it;
  }
  holdRequest(req: number, p: AcpPending, title: string) {
    this.pending.set(req, p);
    if (this.agents) p.item = this.add({ k: 'note', cls: 'held', request: p.kind === 'permission' ? 'Permission' : 'Elicitation', text: 'waiting' + (title ? ' — ' + title : '') }, req);
  }
  retireRequest(req: number) {
    const p = this.pending.get(req);
    this.pending.delete(req);
    if (p?.item) { this.unheld.set(req, p); p.item.text = 'no longer pending'; delete p.item.cls; this.changed.add(p.item); }
  }
  resolveRequest(req: number, label: 'Permission' | 'Elicitation', p: AcpPending | undefined, outcome: string): AcpNoteItem {
    this.pending.delete(req); this.unheld.delete(req);
    if (!p?.item) return this.add({ k: 'note', text: outcome, request: this.agents ? label : undefined }, req);
    p.item.text = outcome; delete p.item.cls; this.changed.add(p.item); return p.item;
  }
  fold(ev: JournalEvent | undefined) {
    if (!ev || !(ev.seq > this.seq)) return;   // the cursor: an event never applies twice
    // The hub stamps a coalesced text run with its last event's seq and timestamp; hello.from
    // is the first covered seq of the retained suffix, even when pinned requests precede it.
    const from = this.replayed ? ev.seq : Math.min(ev.seq, Math.max(this.seq + 1, this.replayFrom));
    this.seq = ev.seq;
    try { this.apply(ev, from); } catch (e) { console.warn('acp: event ' + ev.seq + ' not shown', e); }
    const update = ev.e === 'update' && ev.update?.sessionUpdate;
    this.schedule(typeof update === 'string' && (Object.hasOwn(CHUNK_KIND, update) || update === 'tool_call' || update === 'tool_call_update'));
  }
  apply(ev: JournalEvent, from: number) {
    switch (ev.e) {
      case 'prompt': {
        this.byMsg.clear();
        const blocks = Array.isArray(ev.prompt) ? ev.prompt : [], text = blocks.map(blockText).join('');
        this.add({ k: 'user', text, closed: true, journalKey: this.agents
          ? 'prompt:' + ev.seq + ':' + ev.ts + ':' + (blocks.length === 1 ? acpJournalBlock(blocks[0]) : JSON.stringify(blocks)) : undefined });
        const submission = this.submission;
        if (submission && ev.submissionId === submission.id) this.echoed(submission.text);
        break;
      }
      case 'update': this.update(ev.update || {}, from, ev.ts, ev.sessionId); break;
      case 'turn_end': this.add(ev.stopReason === 'end_turn' ? { k: 'sep' } : { k: 'note', text: 'stopped: ' + vtext(ev.stopReason) }); break;
      case 'turn_error': this.add({ k: 'note', cls: 'err', text: 'turn failed: ' + vtext(ev.message) }); break;
      case 'setup_error':
        this.add({ k: 'note', cls: 'err', text: (ev.code === 'revive_failed' ? 'could not revive: ' : 'setup failed: ') + vtext(ev.message) });
        if (ev.code === 'auth_required') this.authNeeded = true;
        break;
      case 'permission': {
        const toolCall = ev.toolCall && typeof ev.toolCall === 'object' ? ev.toolCall : {};
        if (toolCall.toolCallId != null) this.tool(toolCall);
        this.holdRequest(ev.seq, { kind: 'permission', toolCall, options: Array.isArray(ev.options) ? ev.options : [] }, vtext(toolCall.title));
        break;
      }
      case 'permission_resolved': {
        const req = Number(ev.req), p = this.pending.get(req) ?? this.unheld.get(req), o = ev.outcome as JsonObject | null;
        const opt = p?.options?.find(x => x?.optionId === o?.optionId), by = ev.by && ev.by !== 'user' ? ' (by ' + vtext(ev.by) + ')' : '';
        const verb = /^allow/.test(vtext(opt?.kind)) ? 'allowed' : /^reject/.test(vtext(opt?.kind)) ? 'rejected' : 'answered';
        this.resolveRequest(req, 'Permission', p, o?.outcome === 'selected' ? verb + ': ' + vtext(opt?.name || o.optionId) + by : 'permission cancelled' + by);
        break;
      }
      case 'elicitation': {
        const request = ev.request && typeof ev.request === 'object' ? ev.request : {};
        this.holdRequest(ev.seq, { kind: 'elicitation', request }, vtext(request.message)); break;
      }
      case 'elicitation_resolved': {
        const req = Number(ev.req), p = this.pending.get(req) ?? this.unheld.get(req), q = p?.request, r = ev.response as JsonObject | null;
        const by = ev.by && ev.by !== 'user' ? ' (by ' + vtext(ev.by) + ')' : '';
        if (q?.mode === 'url' && r?.action === 'accept') {
          const host = urlHost(q.url), it = this.resolveRequest(req, 'Elicitation', p, 'waiting for ' + host + '…');
          it.host = host; this.waiting.set(vtext(q.elicitationId), it);
        } else {
          const action = r?.action === 'decline' ? 'declined' : r?.action === 'cancel' ? 'cancelled' : 'answered';
          this.resolveRequest(req, 'Elicitation', p, 'question ' + action + by);
        }
        break;
      }
      case 'elicitation_complete': {
        const id = vtext(ev.elicitationId), it = this.waiting.get(id);
        if (it) { this.waiting.delete(id); it.text = it.host + ': completed'; this.changed.add(it); } else this.add({ k: 'note', text: 'completed' });
        break;
      }
      case 'spawn': this.processSerial++; this.authNeeded = false; this.add({ k: 'note', text: ev.via === 'revive' ? 'agent restarted to revive the session' : 'agent started' }); break;
      case 'session': {
        const mode = (ev.modes as JsonObject | null)?.currentModeId;
        this.session.configOptions = ev.configOptions;
        this.modeSeen = typeof mode === 'string' ? mode : undefined;
        this.syncStatus();
        this.authNeeded = false; this.add({ k: 'note', text: ev.via === 'load' ? 'resumed via load' : ev.via === 'resume' ? 'resumed' : 'session ready' }); break;
      }
      case 'authenticate': this.add({ k: 'note', text: 'authenticating…' }); break;
      case 'mode':
        this.modeSeen = vtext(ev.modeId);
        if (this.agents) this.syncStatus();
        else this.add({ k: 'note', text: 'mode: ' + vtext((this.session.modes?.availableModes || []).find(x => x?.id === ev.modeId)?.name || ev.modeId) });
        break;
      case 'config': this.session.configOptions = ev.configOptions; this.syncStatus(); break;
      case 'notice': this.add({ k: 'note', cls: ev.level === 'error' ? 'err' : ev.level === 'warn' ? 'warn' : '', text: vtext(ev.text) }); break;
      case 'exit': this.processSerial++; this.add({ k: 'note', text: 'agent exited' + (ev.reason ? ' (' + vtext(ev.reason) + ')' : '') }); break;
    }
  }
  update(u: JsonObject, from: number, ts: number, sessionId?: string) {
    const tag = u.sessionUpdate, k = typeof tag === 'string' && Object.hasOwn(CHUNK_KIND, tag) ? CHUNK_KIND[tag] : undefined;
    if (k) {   // a chunk joins the open item of its kind and messageId, else the last item when neither has one
      const mid = u.messageId == null ? null : vtext(u.messageId), key = k + '\n' + mid, last = this.items[this.items.length - 1];
      let it = mid != null ? this.byMsg.get(key) : last?.k === k && last.mid == null && !last.closed ? last : null;
      const text = blockText(u.content);
      if (!it) {
        it = this.add({ k, text: '', mid });
        if (this.agents) {
          it.journalKey = k + ':' + from + (mid == null ? '' : ':msg:' + mid);
          if (k === 'thought') it.first = { through: this.seq, ts, sessionId, text: acpJournalBlock(u.content) };
        }
        if (mid != null) this.byMsg.set(key, it);
      } else if (it.first && it.first.sessionId === sessionId && it.first.text[0] !== 'j'
          && from === (it.first.joined ?? it.first).through + 1 && acpTextBlock(u.content)) {
        // Only adjacent text chunks can be one hub replay event. A messageId can also
        // join chunks across intervening records on screen; those are not a replay run.
        const run = it.first.joined ??= { through: this.seq, ts, text: it.first.text };
        run.through = this.seq; run.ts = ts; run.text += text;
      }
      it.text += text; this.changed.add(it);
      return;
    }
    if (u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update') this.tool(u);
    else if (u.sessionUpdate === 'plan') { this.session.plan = { entries: Array.isArray(u.entries) ? u.entries : [] }; this.syncStatus(); }
    else if (u.sessionUpdate === 'current_mode_update') { this.modeSeen = vtext(u.currentModeId); this.syncStatus(); }
    else if (u.sessionUpdate === 'config_option_update') { this.session.configOptions = u.configOptions; this.syncStatus(); }
  }
  tool(u: JsonObject) {   // tool_call and tool_call_update merge into one item per toolCallId; content replaces (ACP)
    const id = vtext(u.toolCallId); let it = this.byTool.get(id);
    if (!it) { it = this.add({ k: 'tool', id, status: 'pending' }); this.byTool.set(id, it); }
    for (const f of ['title', 'kind', 'status'] as const) if (u[f] != null) it[f] = u[f];
    for (const f of ['content', 'locations', 'rawInput', 'rawOutput'] as const) if (u[f] != null && it[f] !== u[f]) {
      it[f] = u[f]; it.bodyVersion = (it.bodyVersion ?? 0) + 1;
    }
    this.changed.add(it);
  }
  private controlsDirty = true;
  schedule(textOnly = false) {
    if (!textOnly) this.controlsDirty = true;
    if (!this.raf && !this.disposed && !this.parked) this.raf = requestAnimationFrame(() => { this.raf = 0; this.render(); });
  }
  render() {
    const L = this.L, log = L.logEl; if (this.disposed || this.parked || !log) return;
    const reader = this.transcript;
    if (reader) {
      if (reader.frame.buffer !== reader.buf || !FR.Ed!.E.buffers.includes(reader.buf)) this.fallbackTranscript(reader);
      else try {
        reader.render(this.changed, !!this.cleared, this.epoch, !!this.replayed);
        this.cleared = false;
        if (this.changed.size || reader.painting) this.schedule(true);
        else if (this.replacingJournal && this.replayed) { reader.finishReplay(); this.replacingJournal = false; }
      } catch (e) {
        this.fallbackTranscript(reader);
        console.warn('agent transcript: Edwin paint failed', e);
      }
    }
    if (!this.transcript) {
      const stick = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
      if (this.cleared) { this.cleared = false; log.replaceChildren(); }
      for (const it of this.changed) { if (!it.el) log.append(it.el = acpItemEl(it)); acpFill(it); }
      this.changed.clear();
      if (stick) log.scrollTop = log.scrollHeight;
    }
    if (this.controlsDirty) {
      this.controlsDirty = false;
      this.renderPlan(); this.renderPending(); this.paint();
      if (live.$agents === L) meshRender();
    }
    if (L.viewerVisible) this.maybeSeen();
  }
  syncStatus() {
    if (!this.agents) return;   // canvas cards keep their existing DOM plan and mode picker
    const entries = acpPlanEntries(this.session);
    const active = entries.find(e => e?.status === 'in_progress')?.content;
    const plan = entries.length ? entries.filter(e => e?.status === 'completed').length + '/' + entries.length + ' completed' + (active ? ' · ' + vtext(active) : '') : '';
    const mode = this.modeNow(), fields = mode ? ['Mode=' + mode] : [];
    for (const o of Array.isArray(this.session.configOptions) ? this.session.configOptions : []) {
      if (!o || typeof o !== 'object' || Array.isArray(o) || o.currentValue == null || !(o.name || o.id)) continue;
      fields.push(vtext(o.name || o.id) + '=' + vtext(o.currentValue));
    }
    const settings = fields.join(' · ');
    if (this.statusItem) {
      if (this.statusItem.plan === plan && this.statusItem.settings === settings) return;
      this.statusItem.plan = plan; this.statusItem.settings = settings; this.changed.add(this.statusItem);
    } else if (plan || settings) this.statusItem = this.add({ k: 'status', plan, settings });
  }
  renderPlan() {
    const box = $('.ag-plan', this.L.body)!;
    if (this.transcript) { box.hidden = true; this.planKey = undefined; return; }
    const es = acpPlanEntries(this.session), key = JSON.stringify(es);
    if (key === this.planKey) return; this.planKey = key;
    box.hidden = !es.length;
    let d = box.firstChild as HTMLDetailsElement | null; if (!d) { d = el('details'); d.open = true; box.append(d); }
    const st = (e: JsonObject | null) => Object.hasOwn(PLAN_GLYPH, vtext(e?.status)) ? vtext(e?.status) : 'pending';
    d.replaceChildren(el('summary', '', 'Plan ' + es.filter(e => e?.status === 'completed').length + '/' + es.length), ...es.map(e => el('div', 'pe ' + st(e), PLAN_GLYPH[st(e)] + ' ' + vtext(e?.content))));
  }
  renderPending() {
    const box = $('.ag-pend', this.L.body)!, sp = this.stateSpec(), key = sp ? sp.key : '';
    if (key !== this.stateKey) { this.stateKey = key; acpStatePanel($('.ag-state', box)!, sp, this); }
    for (const [req, P] of this.panels) if (!this.pending.has(req)) { P.remove(); this.panels.delete(req); }
    for (const [req, p] of this.pending) {   // one panel per request, in req order; a kept panel keeps a half-filled form
      let P = this.panels.get(req);
      if (!P) {
        P = p.kind === 'permission' ? this.permPanel(req, p) : this.elicitPanel(req, p); this.panels.set(req, P);
        const next = [...this.panels].filter(([r]) => r > req).sort((a, b) => a[0] - b[0])[0];
        box.insertBefore(P, next ? next[1] : null);
      }
      P.classList.toggle('sent', !!p.sent);
    }
  }
  stateSpec(): AcpStateSpec | null {
    const s = this.sum, a = s?.acp, renew: AcpStateAct = ['Start new session', 'wb-agent-restart', 'go'];
    const restart = this.agents ? {} : { hint: 'Start new session runs ' + agentLabel(this.n.agent) + ' in ' + (vtext(this.n.cwd) || '(no folder)') + '.', acts: [renew] };
    if (this.restarting) return { key: 'ending', text: 'Ending the session…' };
    if (this.gone) return { key: 'gone', text: 'This session was ended elsewhere.', ...restart };
    if (this.missing) return { key: 'missing ' + this.failed, text: this.failed ? 'Could not open the session: ' + this.failed : this.agents ? 'No session found.' : 'No session for this card.', ...restart };
    if (this.failed) return { key: 'failed ' + this.failed, text: this.failed[0].toUpperCase() + this.failed.slice(1) + '.', acts: [['Reconnect', 'wb-agent-reconnect', 'go']] };
    if (!s) return null;
    if (s.fault) {
      const ended = !s.alive && !a?.revivable;   // F-A16, e.g. a quarantined load_failed session
      return { key: 'fault ' + ended + ' ' + s.fault.message, text: 'Fault: ' + vtext(s.fault.message), ...(ended ? restart : {}) };
    }
    if (!s.alive && !a?.revivable) return { key: 'ended', text: 'The session ended and cannot be revived.', ...restart };   // F-A16
    if (this.authNeeded && s.alive && a?.activity === 'none') return { key: 'auth ' + JSON.stringify(this.session.authMethods), auth: true, text: agentLabel(this.n.agent) + ' needs a login.', acts: restart.acts };
    return null;
  }
  permPanel(req: number, p: AcpPermPending): HTMLElement {
    const tc = p.toolCall, d = el('div', 'ag-perm'), h = el('div', 'ph'), ep = this.epoch;
    h.append(el('b', '', 'Permission'), el('span', 'tt', vtext(tc.title) || 'tool call')); if (tc.kind) h.append(el('span', 'kind', vtext(tc.kind)));
    d.append(h);
    const diff = Array.isArray(tc.content) ? tc.content.find(c => (c as JsonObject | null)?.type === 'diff') : null;
    if (diff) d.append(lineDiff(diff as AcpDiffContent));
    else if (tc.rawInput != null) { const j = JSON.stringify(tc.rawInput, null, 1) || ''; d.append(el('pre', 'raw', j.length > 2048 ? j.slice(0, 2048) + '…' : j)); }
    const row = el('div', 'acts');
    for (const o of p.options) {   // a pending permission's explicit native button, never a command or shortcut
      const kind = vtext(o?.kind), always = kind === 'allow_always' || kind === 'reject_always';
      const b = el('button', kind.startsWith('allow') ? 'go' : '', vtext(o?.name || o?.optionId) + (always ? ' · remembered by ' + agentLabel(this.n.agent) : ''));
      b.type = 'button'; b.dataset.kind = kind;
      if (always) b.title = 'The agent stores this rule and applies it to its future sessions on this server';
      b.onclick = () => this.answerPermission(req, vtext(o?.optionId), p, ep);
      row.append(b);
    }
    d.append(row); return d;
  }
  elicitPanel(req: number, p: AcpElicitPending): HTMLElement {
    // An answer belongs to this exact request and session epoch. Keep form approval and URL opening
    // on their native controls, not on a Scheme command that could act on a different pending request.
    const q = p.request, ep = this.epoch, answer = (r: JsonObject) => this.answerElicitation(req, r, p, ep), btn = (label: string, cls: string, fn: () => void) => { const b = el('button', cls, label); b.type = 'button'; b.onclick = fn; return b; };
    const decline = btn('Decline', '', () => answer({ action: 'decline' })), cancel = btn('Cancel', '', () => answer({ action: 'cancel' })), row = el('div', 'acts');
    if (q.mode === 'url') {   // F-A19: the full origin, never auto-opened, only https:
      const d = el('div', 'ag-url'), code = el('code', 'u');
      let u: URL | null = null; try { u = new URL(vtext(q.url)); } catch {}
      const ok = u?.protocol === 'https:' && !!u.host, open = btn(ok ? 'Open ' + u!.host : 'Open', 'go open', () => {
        if (!this.parked) { window.open(u!.href, '_blank', 'noopener,noreferrer'); answer({ action: 'accept' }); }
      });
      if (ok) { code.append('https://', el('b', '', u!.host), u!.pathname + u!.search + u!.hash); open.title = 'Opens ' + u!.origin + ' in a new tab'; }
      else { code.textContent = vtext(q.url); open.disabled = true; open.title = 'Only https: addresses open from an agent card'; }
      d.append(el('div', 'msg', vtext(q.message)), ok ? el('div', 'org', 'Origin: ' + u!.origin) : el('div', 'warn', 'Not an https: address: it cannot be opened from here.'), code);
      row.append(open, decline, cancel); d.append(row); return d;
    }
    const d = el('div', 'ag-form'); d.append(el('div', 'msg', vtext(q.message)));
    if (q.mode !== 'form' && !q.requestedSchema) { d.append(el('div', 'warn', 'This kind of question is not supported here (' + vtext(q.mode) + ').')); row.append(decline, cancel); d.append(row); return d; }
    const f = elicitForm(q.requestedSchema), err = el('div', 'err'), accept = btn('Accept', 'go', () => { const r = check(); if (r.ok) answer({ action: 'accept', content: r.content }); });
    const check = () => { const r = f.check(); accept.disabled = !r.ok; err.textContent = r.ok ? '' : r.err; return r; };
    f.el.addEventListener('input', check); f.el.addEventListener('change', check);
    row.append(accept, decline, cancel); d.append(f.el, err, row); check(); return d;
  }
  paint() {
    const L = this.L, s = this.sum, a = s?.acp, ta = L.ta, go = $('.ag-row .go', L.body) as HTMLButtonElement, sel = $('.ag-mode', L.body) as HTMLSelectElement;   // .ag-row: the state panel has a .go too
    const off = this.restarting || this.gone || this.missing || !s || !s.alive || a?.activity === 'setup';
    ta.disabled = off; ta.readOnly = this.composerLocked || !!this.editor; this.editorAvailability();
    ta.placeholder = this.agents && (this.gone || this.missing || s && !s.alive) ? 'Session unavailable' : this.restarting ? 'Ending the session…' : this.gone || this.missing ? 'No session: Start new session, or ⑂ for a new card'
      : !s ? 'Connecting…' : !s.alive ? (a?.revivable ? 'Detached: ↻ revive to continue' : 'Ended: Start new session, or ⑂ for a new card')
      : a?.activity === 'setup' ? 'Starting…' : 'Message ' + agentLabel(this.n.agent) + ' (Enter sends, Shift+Enter is a new line)';
    const available = !off && this.promptable();
    go.disabled = !available || this.composerLocked || !!this.editor;
    go.textContent = this.sending ? 'Sending…' : 'Send';
    if (L.viewerVisible) {
      $('.ag-submission', L.body)!.hidden = this.sending || !this.heldSubmission;
      ($('.ag-retry', L.body) as HTMLButtonElement).disabled = !available;
    }
    $('.ag-row .stop', L.body)!.hidden = !(s?.alive && a?.activity === 'turn');
    const modes = acpModes(this.session);
    sel.hidden = modes.length < 2;
    const mk = JSON.stringify(modes.map(m => [m.id, m.name]));
    if (sel.dataset.key !== mk) { sel.dataset.key = mk; sel.replaceChildren(...modes.map(m => { const o = el('option', '', vtext(m.name || m.id)); o.value = vtext(m.id); o.title = vtext(m.description); return o; })); }
    if (this.modeWanted != null && this.modeWanted === this.modeNow()) this.modeWanted = null;
    if (sel.value !== this.mode()) sel.value = this.mode();
    if (L.revive) L.revive.hidden = !(s && !s.alive && a?.revivable && !this.gone && !this.missing && !this.restarting);
    const st = this.state(), badge = $('.badge', L.hdr)!;
    $('.dot', L.hdr)!.className = 'dot' + (st ? ' st-' + st : '');
    // Checked against the DOM: sessChanged writes the badge too, from a /rpc summary that may be older than this one.
    if (live[this.n.id] === L) { if (badge.textContent !== badgeOf(this.n)) updateTitle(this.n); }
    else badge.textContent = this.stateText();
    badge.className = 'badge' + (st ? ' st-' + st : '');
  }
}
// The kill of a card removed while its socket was down (§3.5.1): attach without spawning once the server is back, then end
// the session, but only when `mine(hello)` says it is still the one the card had. It lives in this page only, so a reload
// before the server returns leaves the session running.
/* A message Reap sends: the open of /acp or /pty, then the kill. */
type ReapMsg = { t: string; [k: string]: unknown };
/* The hello of either socket, which `mine` checks. */
type ReapHello = Extract<AcpServerMsg | PtyServerMsg, { t: 'hello' }>;
export class Reap<H extends ReapHello = ReapHello> implements Wakeable {
  declare path: string; declare open: ReapMsg; declare kill: ReapMsg; declare mine: (hello: H) => boolean; declare h: Host | null; declare tries: number;
  declare ws: WebSocket; declare timer: number | undefined; declare waitHub: boolean; declare done?: boolean;
  constructor(path: string, open: ReapMsg, kill: ReapMsg, mine: (hello: H) => boolean = () => true, h: Host | null = null) { Object.assign(this, { path, open, kill, mine, h, tries: 0 }); this.connect(); }
  connect() {
    clearTimeout(this.timer); WAKE.delete(this); this.waitHub = false;
    const ws = this.ws = new WebSocket(hWs(this.h, this.path));
    ws.onopen = () => ws.send(JSON.stringify(this.open));
    ws.onmessage = ev => {
      let m: AcpServerMsg | PtyServerMsg; try { m = JSON.parse(ev.data); } catch { return; }
      if (m.t === 'hello') { this.done = true; if (this.mine(m as H)) ws.send(JSON.stringify(this.kill)); setTimeout(() => ws.close(), 50); }
      else if (m.t === 'error' || m.t === 'gone') { this.done = true; ws.close(); }   // no session left to end
    };
    ws.onclose = ev => {
      if (this.done || [1000, 1008, 1009].includes(ev.code)) return;
      WAKE.add(this);
      if (ev.code === 1013) { this.waitHub = true; this.timer = setTimeout(() => this.wake(), 30000); return; }
      netKick();
      if (NET.state !== 'signed_out' && NET.state !== 'forbidden') this.timer = setTimeout(() => this.connect(), backoff(this.tries++));
    };
  }
  wake() { if (this.ws?.readyState > 1) { this.tries = 0; this.connect(); } }
}
function acpItemEl(it: AcpItem): HTMLElement {
  if (it.k === 'thought') { const d = el('details', 'ag-thought'); d.append(el('summary', '', 'thinking'), el('div', 'ag-msg')); return d; }
  return el('div', ({ user: 'ag-msg ag-user', asst: 'ag-msg ag-asst', tool: 'ag-tool', sep: 'ag-sep' } as Record<string, string>)[it.k] || 'ag-note');
}
function acpPlanEntries(session: AcpSessionInfo): (JsonObject | null)[] {
  const entries = (session.plan as JsonObject | null)?.entries;
  return Array.isArray(entries) ? entries as (JsonObject | null)[] : [];
}
function acpToolStatus(it: AcpToolItem) {
  const status = vtext(it.status);
  return Object.hasOwn(TOOL_GLYPH, status) ? status : 'pending';
}
function acpToolLocations(locations: AcpToolItem['locations']) {
  const locs = Array.isArray(locations) ? locations as (AcpToolLocation | null)[] : [];
  return locs.length ? locs.map(l => vtext(l?.path) + (l?.line != null ? ':' + vtext(l.line) : '')).join('  ') : null;
}
function acpToolText(item: JsonValue) {
  const c = item as JsonObject | null;
  return c?.type === 'terminal' ? '[terminal output not available]' : blockText(c?.content);
}

function acpReaderText(it: Exclude<AcpItem, AcpToolItem>): string {
  if (it.k === 'user') return (it.closed ? 'Prompt: ' : 'User:\n  ') + acpIndent(it.text) + '\n';
  if (it.k === 'asst' || it.k === 'thought') return (it.k === 'asst' ? 'Assistant:' : 'Thinking:') + '\n  ' + acpIndent(it.text) + '\n';
  if (it.k === 'note') return (it.request ? it.request + ' #' + it.seq + ': ' : '· ') + acpIndent(it.text) + '\n';
  if (it.k === 'status') return (it.plan ? 'Plan: ' + acpIndent(it.plan) + '\n' : '') + (it.settings ? 'Settings: ' + acpIndent(it.settings) + '\n' : '');
  return '\n';   // normal turn end
}
function acpToolHeader(it: AcpToolItem): string {
  return 'Tool: ' + acpIndent(vtext(it.kind) || 'tool') + ' [' + acpIndent(vtext(it.status) || 'pending') + '] ' + acpIndent(vtext(it.title)) + '\n';
}
// The reducer replaces fields on the same item between paints. Capture the header's body
// revision by reference before yielding; formatting can still proceed one field at a time.
function* acpToolFields({ locations, rawInput, content, rawOutput }: AcpToolItem): Generator<[string, string]> {
  const locs = acpToolLocations(locations);
  if (locs != null) yield ['  Location: ', locs];
  if (rawInput != null) yield ['  Input:\n  ', vtext(rawInput)];
  for (const c of Array.isArray(content) ? content : []) {
    if ((c as AcpDiffContent | null)?.type === 'diff') {
      const { title, lines, large } = acpDiff(c as AcpDiffContent, acpReaderField);
      if (large == null) yield ['  Diff: ', title];
      for (const [, line] of lines) yield ['  ', line];
    } else {
      const output = acpToolText(c);
      if (output) yield ['  Output:\n  ', output];
    }
  }
  if (rawOutput != null) yield ['  Output:\n  ', vtext(rawOutput)];
}
// Format long fields as the paint cursor consumes them; never flatten a multi-MiB
// indented string before yielding the first piece.
function* acpToolBody(it: AcpToolItem): Generator<string, string> {
  let text = '';
  for (const [label, field] of acpToolFields(it)) {
    text += label;
    for (let i = 0; i < field.length;) {
      let j = Math.min(i + ACP_PAINT_CHARS, field.length);
      // CRLF must normalize together; never split a surrogate pair between rope pieces.
      if (j < field.length && (field[j - 1] === '\r' && field[j] === '\n' || /[\ud800-\udbff]/.test(field[j - 1]))) j++;
      text += acpIndent(field.slice(i, j)); i = j;
      if (text.length >= ACP_PAINT_CHARS) { yield text; text = ''; }
    }
    text += '\n';
  }
  return text;
}
function acpFill(it: AcpItem) {
  const e = it.el!;
  if (it.k === 'user' || it.k === 'asst') e.textContent = it.text;
  else if (it.k === 'thought') e.lastChild!.textContent = it.text;
  else if (it.k === 'note') {
    e.hidden = it.cls === 'held';   // the pending panel already displays the request in the DOM fallback
    e.textContent = it.text; e.classList.toggle('err', it.cls === 'err'); e.classList.toggle('warn', it.cls === 'warn');
  }
  else if (it.k === 'status') e.hidden = true;   // the DOM fallback has its own plan and settings
  else if (it.k === 'tool') {
    const st = acpToolStatus(it), h = el('div', 'th'), locs = acpToolLocations(it.locations);
    h.append(el('span', 'tg ' + st, TOOL_GLYPH[st]), el('b', '', vtext(it.kind) || 'tool'), el('span', 'tt', vtext(it.title)));
    const parts: HTMLElement[] = [h];
    if (locs != null) parts.push(el('div', 'tl', locs));
    for (const c of Array.isArray(it.content) ? it.content : []) parts.push(toolContent(c));
    e.replaceChildren(...parts); e.dataset.status = st;
  }
}
function toolContent(item: JsonValue): HTMLElement {
  const c = item as JsonObject | null;
  if (c?.type === 'diff') return lineDiff(c);
  const t = acpToolText(item);
  if (c?.type === 'terminal') return el('div', 'ag-note', t);
  const lines = t.split('\n').length, pre = el('pre', lines > 20 ? 'clip' : '', t);
  if (lines <= 20) return pre;
  const box = el('div');
  box.append(pre, acpDisclosure('show all ' + lines + ' lines', pre)); return box;
}
function acpStatePanel(box: HTMLElement, sp: AcpStateSpec | null, b: AcpBackend) {
  box.hidden = !sp; box.replaceChildren(); if (!sp) return;
  box.append(el('div', 'msg', sp.text));
  if (sp.auth) {   // agent-handled methods are buttons; the others need a shell (§1.4)
    for (const m of Array.isArray(b.session.authMethods) ? b.session.authMethods as (JsonObject | null)[] : []) {
      if (!m || typeof m !== 'object') continue;
      if (!m.type || m.type === 'agent') { const x = el('button', 'go', 'Log in: ' + vtext(m.name || m.id)); x.type = 'button'; x.title = vtext(m.description); x.onclick = () => b.authenticate(vtext(m.id)); box.append(x); }
      else box.append(el('div', 'hint', vtext(m.name || m.id) + (m.description ? ': ' + vtext(m.description) : '') + '. Log in from a shell card on this server, then Start new session.'));
    }
  }
  if (sp.hint) box.append(el('div', 'hint', sp.hint));
  if (sp.acts) {
    const row = el('div', 'acts');
    for (const [label, command, cls] of sp.acts) {
      const x = el('button', cls, label); x.type = 'button';
      x.onclick = () => runCommand(command, b.commandTarget); row.append(x);
    }
    box.append(row);
  }
}
// A tool call's diff content (30 §1.2): common prefix and suffix trimmed, an LCS over the middle when it is small enough,
// 3 lines of context around each change.
function acpDiff(d: AcpDiffContent, format?: (text: string) => string): { title: string; lines: [string, string][]; large?: string } {
  const path = vtext(d.path), oldT = d.oldText == null ? null : vtext(d.oldText), newT = vtext(d.newText), title = path + (oldT == null ? ' (new file)' : '');
  if ((oldT || '').length + newT.length > 200000) {
    const count = (text: string) => { let n = 1; for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) n++; return n; };
    return { title, lines: [['gap', 'diff too large: ' + path + ' (' + (oldT == null ? 0 : count(oldT)) + ' → ' + count(newT) + ' lines)']], large: newT };
  }
  const split = (text: string) => (format ? format(text) : text).split('\n');
  const a = oldT == null ? [] : split(oldT), b = split(newT);
  let p = 0; while (p < a.length && p < b.length && a[p] === b[p]) p++;
  let s = 0; while (s < a.length - p && s < b.length - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++;
  const am = a.slice(p, a.length - s), bm = b.slice(p, b.length - s), ops = a.slice(0, p).map(x => ['=', x]), m = am.length, n = bm.length;
  if (m * n <= 1e6) {
    const T = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
    for (let i = m - 1; i >= 0; i--) for (let j = n - 1; j >= 0; j--) T[i][j] = am[i] === bm[j] ? T[i + 1][j + 1] + 1 : Math.max(T[i + 1][j], T[i][j + 1]);
    let i = 0, j = 0;
    while (i < m && j < n) { if (am[i] === bm[j]) { ops.push(['=', am[i]]); i++; j++; } else if (T[i + 1][j] >= T[i][j + 1]) ops.push(['-', am[i++]]); else ops.push(['+', bm[j++]]); }
    while (i < m) ops.push(['-', am[i++]]);
    while (j < n) ops.push(['+', bm[j++]]);
  } else { for (const x of am) ops.push(['-', x]); for (const x of bm) ops.push(['+', x]); }
  for (const x of a.slice(a.length - s)) ops.push(['=', x]);
  const keep = ops.map(() => false);
  ops.forEach(([o], i) => { if (o !== '=') for (let k = Math.max(0, i - 3); k <= Math.min(ops.length - 1, i + 3); k++) keep[k] = true; });
  const lines: [string, string][] = [];
  for (let i = 0; i < ops.length;) {
    if (keep[i]) { const [o, t] = ops[i++]; lines.push([o === '+' ? 'add' : o === '-' ? 'del' : 'ctx', (o === '=' ? ' ' : o) + ' ' + t]); continue; }
    let j = i; while (j < ops.length && !keep[j]) j++;
    lines.push(['gap', '… ' + (j - i) + ' unchanged line' + (j - i === 1 ? '' : 's')]); i = j;
  }
  return { title, lines };
}
export function lineDiff(d: AcpDiffContent): HTMLElement {
  const { title, lines, large } = acpDiff(d), box = el('div', 'ag-diff');
  box.append(el('div', 'dp', title));
  if (large != null) {
    box.append(el('div', 'gap', lines[0][1]));
    box.append(acpDisclosure('show new text', large));
  } else {
    const pre = el('pre');
    for (const [cls, text] of lines) pre.append(el('div', cls, text));
    box.append(pre);
  }
  return box;
}
// An elicitation form from requestedSchema (30 §1.4): one control per property, in object order.
/* A field of an elicitation form: its schema, its control and how to read its value; and what the form's check says. */
type AcpFormValue = string | number | boolean | string[];
interface AcpFormField { key: string; p: any; req: boolean; ctl?: HTMLElement; get?: () => AcpFormValue | undefined; bad?: boolean }   // any: the property's JSON Schema from the agent
type AcpFormCheck = { ok: true; content: JsonObject } | { ok: false; err: string };
export function elicitForm(schema: any): { el: HTMLElement; check: () => AcpFormCheck } {   // any: requestedSchema from the agent, a JSON Schema read by duck typing
  const props = schema && typeof schema.properties === 'object' && schema.properties ? schema.properties : {};
  const need = new Set<string>(Array.isArray(schema?.required) ? schema.required : []), box = el('div', 'fields'), fields: AcpFormField[] = [];
  const choices = (p: any): { v: string; t: string }[] | null => {   // any: an enum's schema from the agent
    if (Array.isArray(p.enum)) return p.enum.map((v: JsonValue, i: number) => ({ v: vtext(v), t: vtext(Array.isArray(p.enumNames) ? p.enumNames[i] ?? v : v) }));
    const alt = p.oneOf || p.anyOf;
    return Array.isArray(alt) && alt.length && alt.every(o => o && typeof o === 'object' && 'const' in o) ? alt.map(o => ({ v: vtext(o.const), t: vtext(o.title ?? o.const) })) : null;
  };
  for (const [key, raw] of Object.entries(props)) {
    const p: any = raw && typeof raw === 'object' ? raw : {}, req = need.has(key), row = el('div', 'fld'), f: AcpFormField = { key, p, req };   // any: the property's JSON Schema from the agent
    row.dataset.key = key;
    row.append(el('span', 'lbl', vtext(p.title || key) + (req ? ' *' : '')));
    const opts = p.type === 'string' ? choices(p) : null, items = p.type === 'array' && p.items && typeof p.items === 'object' ? choices(p.items) : null;
    if (opts) {
      const s = f.ctl = el('select'); if (!req) s.append(Object.assign(el('option', '', ''), { value: '' }));
      for (const o of opts) s.append(Object.assign(el('option', '', o.t), { value: o.v }));
      if (p.default != null) s.value = vtext(p.default);
      f.get = () => s.value || undefined;
    } else if (p.type === 'string') {
      const type = ({ email: 'email', uri: 'url', date: 'date', 'date-time': 'datetime-local' } as Record<string, string>)[p.format] || 'text';
      const i = f.ctl = p.maxLength > 200 && type === 'text' ? el('textarea') : Object.assign(el('input'), { type });
      if (p.default != null) i.value = type === 'datetime-local' ? vtext(p.default).slice(0, 16) : vtext(p.default);
      f.get = () => (i.value === '' ? undefined : type === 'datetime-local' ? new Date(i.value).toISOString() : i.value);
    } else if (p.type === 'number' || p.type === 'integer') {
      const i = f.ctl = Object.assign(el('input'), { type: 'number' });
      if (p.minimum != null) i.min = vtext(p.minimum); if (p.maximum != null) i.max = vtext(p.maximum); i.step = p.type === 'integer' ? '1' : 'any';
      if (p.default != null) i.value = vtext(p.default);
      f.get = () => (i.value === '' ? undefined : Number(i.value));
    } else if (p.type === 'boolean') {
      const i = f.ctl = Object.assign(el('input'), { type: 'checkbox', checked: p.default === true });
      f.get = () => i.checked;
    } else if (items) {
      const g = f.ctl = el('div', 'multi'), def = Array.isArray(p.default) ? p.default.map(vtext) : [];
      for (const o of items) { const l = el('label'), c = Object.assign(el('input'), { type: 'checkbox', value: o.v, checked: def.includes(o.v) }); l.append(c, ' ' + o.t); g.append(l); }
      f.get = () => { const v = ($$('input:checked', g) as HTMLInputElement[]).map(c => c.value); return v.length ? v : undefined; };
    } else { f.ctl = el('span', 'warn', 'unsupported field (' + vtext(p.type || 'no type') + ')'); f.get = () => undefined; f.bad = true; }
    row.append(f.ctl); if (p.description) row.append(el('span', 'hint', vtext(p.description)));
    box.append(row); fields.push(f);
  }
  const check = (): AcpFormCheck => {
    const content: JsonObject = {};
    for (const { key, p, req, get, bad } of fields) {
      const v = get!(), name = vtext(p.title || key);
      if (bad) { if (req) return { ok: false, err: name + ' cannot be filled in here' }; continue; }
      if (v === undefined) { if (req) return { ok: false, err: name + ' is required' }; continue; }
      if (typeof v === 'string') {
        if (p.minLength != null && v.length < p.minLength) return { ok: false, err: name + ': at least ' + p.minLength + ' characters' };
        if (p.maxLength != null && v.length > p.maxLength) return { ok: false, err: name + ': at most ' + p.maxLength + ' characters' };
        if (typeof p.pattern === 'string') { let re = null; try { re = new RegExp(p.pattern, 'u'); } catch {} if (re && !re.test(v)) return { ok: false, err: name + ' does not have the expected form' }; }
      }
      if (typeof v === 'number') {
        if (!Number.isFinite(v) || (p.type === 'integer' && !Number.isInteger(v))) return { ok: false, err: name + ' must be ' + (p.type === 'integer' ? 'a whole number' : 'a number') };
        if (p.minimum != null && v < p.minimum) return { ok: false, err: name + ': at least ' + p.minimum };
        if (p.maximum != null && v > p.maximum) return { ok: false, err: name + ': at most ' + p.maximum };
      }
      if (Array.isArray(v)) {
        if (p.minItems != null && v.length < p.minItems) return { ok: false, err: name + ': pick at least ' + p.minItems };
        if (p.maxItems != null && v.length > p.maxItems) return { ok: false, err: name + ': pick at most ' + p.maxItems };
      }
      content[key] = v;
    }
    return { ok: true, content };
  };
  return { el: box, check };
}

function acpDisclosure(label: string, content: HTMLPreElement | string): HTMLButtonElement {
  const button = el('button', 'more', label);
  button.type = 'button'; button.id = `agent-output:${++disclosureSerial}`;
  disclosures.set(button, content);
  button.onclick = () => runCommand('wb-agent-reveal-output', button.id);
  return button;
}

function acpTarget(target?: string): AcpBackend | undefined {
  const focused = document.activeElement?.closest<HTMLElement>('[data-acp-presentation]')?.dataset.acpPresentation;
  const id = target ?? focused ?? (VIEW === 'agents' ? live.$agents?.el?.dataset.acpPresentation : VIEW === 'canvas' ? activeId : undefined);
  const b = id ? ACP_COMPOSERS.get(id) ?? live[id]?.backend : undefined;
  return b instanceof AcpBackend && !b.disposed && !b.parked ? b : undefined;
}

function acpModes(session: AcpSessionInfo) {
  const modes = session.modes?.availableModes;
  return Array.isArray(modes) ? modes.filter(m => m && m.id != null) : [];
}

export function registerAcpCommands() {
  const arg = { optional: 'string' } as const;
  const register = (name: `wb-agent-${string}`, title: string, act: (b: AcpBackend) => void, when = (_b: AcpBackend) => true) =>
    viewCommands.register(name, title, (id?: string) => {
      const b = acpTarget(id);
      if (b) act(b);
    }, arg, () => { const b = acpTarget(); return !!b && when(b); });
  viewCommands.register('wb-agent-new', 'New agent card…', () => {
    if (VIEW !== 'canvas') setView('canvas');
    newAgentCard();
  }, undefined, () => !!INFO?.agents?.length);
  register('wb-agent-restart', 'Agent: start a new session in the active card (ends the current one)', b => b.restart(), b => !b.agents);
  register('wb-agent-revive', 'Revive the agent session', b => b.revive(), b => !!b.sum?.acp?.revivable && !b.sum.alive);
  register('wb-agent-reconnect', 'Reconnect the agent viewer', b => b.reconnect(), b => !!b.failed);
  register('wb-agent-send', 'Send the agent prompt', b => b.submit(), b => b.promptable());
  register('wb-agent-edit-prompt', 'Edit the agent prompt in Edwin', b => {
    if (frPromptAvailable()) b.editPrompt();
    else passKey(); // with no draft editor available, keep the textarea’s native key
  }, frPromptAvailable);
  register('wb-agent-stop', 'Stop the agent’s current turn', b => b.cancel(), b => b.sum?.acp?.activity === 'turn');
  register('wb-agent-discard-draft', 'Discard the unconfirmed agent draft', b => b.discardSubmission(), b => b.canDiscardDraft);
  // Only Shift makes Enter a newline. Keep the existing modified-send aliases in Edwin too.
  for (const prefix of ['', 'C-', 'M-', 'C-M-']) {
    viewCommands.bind('agent-composer', `${prefix}RET`, 'wb-agent-send');
    viewCommands.bind('agent-composer', `${prefix}<super-ret>`, 'wb-agent-send');
  }
  viewCommands.bind('agent-composer', 'C-c C-e', 'wb-agent-edit-prompt');

  viewCommands.register('wb-agent-set-mode', 'Set agent mode…', (choice?: string) => {
    if (choice !== undefined) {
      const pair: unknown = JSON.parse(choice);
      if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string' || typeof pair[1] !== 'string') {
        throw new Error('Expected [agent presentation ID, mode ID]');
      }
      const b = acpTarget(pair[0]);
      if (b && acpModes(b.session).some(m => vtext(m.id) === pair[1])) b.setMode(pair[1]);
      return;
    }
    const b = acpTarget();
    if (b) openPicker('Agent mode', acpModes(b.session).map(m => ({
      l: vtext(m.name || m.id), s: vtext(m.description),
      name: 'wb-agent-set-mode', argument: JSON.stringify([b.commandTarget, vtext(m.id)]),
    })));
  }, arg, () => { const b = acpTarget(); return !!b && acpModes(b.session).length > 1; });

  viewCommands.register('wb-agent-reveal-output', 'Reveal the selected agent output', (id?: string) => {
    const button = id === undefined ? document.activeElement : document.getElementById(id);
    if (!(button instanceof HTMLButtonElement)) return;
    const content = disclosures.get(button);
    if (typeof content === 'string') button.replaceWith(el('pre', '', content));
    else if (content) { content.classList.remove('clip'); button.remove(); }
  }, arg, () => document.activeElement instanceof HTMLButtonElement && disclosures.has(document.activeElement));
  registerAcpEditorCommands();
}

export function newAgentCard() {
  const ag = INFO?.agents || [];
  if (!ag.length) return toast('No agents are configured on this server.');
  const go = (a: { name: string; label: string }) => askName('Folder for the agent', defaultCwd(), (cwd: string) => {
    if (!cwd.startsWith('/')) return toast('The folder must be an absolute path.');
    newAt('acp', { agent: a.name, cwd, w: 560, h: 520 }); notifyAsk();   // F-A12: the first card is the gesture that asks
  });
  if (ag.length === 1) return go(ag[0]);
  openPicker('Agent', ag.map(a => ({ k: 'agent', l: a.label || a.name, s: a.name, run: () => go(a) })));
}
export function acpButton() { const b = $('#add-acp') as HTMLButtonElement | null; if (b) b.disabled = !(INFO?.agents || []).length; }
function defaultCwd(): string {
  const a = (activeId && S.nodes[activeId]) as BoardNode | null | undefined;
  if (a && a.kind === 'term') { const c = a._cwdLive || SESS[a.id]?.cwd; if (c) return c; }
  if (a?.kind === 'acp' && a.cwd) return a.cwd;
  return INFO?.home || '';
}
// An alive session with no card on this board (a "load theirs" conflict, or a tab that missed a card): a card with the
// same id attaches to it and never spawns (N25).
export function adoptOrphan(s: SessionSummary) {
  if (String(s.sid).startsWith('ed-')) return toast('That session belongs to the editing server (edwind); it has no card.');   // R9.22
  if (S.nodes[s.sid]) return jumpNode(S.nodes[s.sid]);
  const acp = s.kind === 'acp', c = viewCenterWorld(), w = 560, h = acp ? 520 : 320;
  const base = acp ? { kind: 'acp' as const, agent: s.acp?.agent || '', cwd: s.cwd || '' } : { kind: 'term' as const, backend: 'pty' as const, env: {}, ...(s.cwd ? { cwd: s.cwd } : {}) };
  const n = addNode({ id: s.sid, name: (acp ? 'agent' : 'shell') + (nodeList().length + 1), ...base, ...freeSpot(c.x - w / 2, c.y - h / 2, w, h), w, h, adopted: true, _spawn: false });
  jumpNode(n);
}
export function mountAcp(n: AcpNode, L: LiveEntry, viewer?: SessionRef, saved?: AcpComposerDraft) {
  L.body!.innerHTML = '<div class="ag-plan" hidden></div><div class="ag-transcript"><div class="ag-log" aria-live="polite"></div></div><div class="ag-pend"><div class="ag-state" hidden></div></div>'
    + '<form class="ag-in"><textarea rows="2"></textarea>'
    + (L.viewerVisible ? '<div class="ag-submission" hidden><span role="status">Previous submission is unconfirmed.</span>'
      + '<div class="ag-row"><button type="button" class="ag-retry">Retry submission</button><button type="button" class="ag-discard">Discard draft</button></div></div>' : '')
    + '<div class="ag-row"><select class="ag-mode" title="Agent mode" hidden></select>'
    + '<button type="button" class="ag-edit" title="Edit prompt in Edwin" hidden>Edwin</button><button type="button" class="stop" hidden>Stop</button><button type="submit" class="go">Send</button></div></form>';
  L.logEl = $('.ag-log', L.body)!; L.ta = $('textarea', L.body) as HTMLTextAreaElement;
  const b = L.backend = new AcpBackend(n, L as AcpLive, viewer, saved);
  if (L.viewerVisible) {
    const check = () => b.scheduleSeen();
    L.el!.addEventListener('focusin', check);
    L.logEl.addEventListener('scroll', check, { passive: true });
    L.ro = new ResizeObserver(check);
    L.ro.observe($('.ag-transcript', L.body)!);
    // Retry must be an explicit opt-in and reuse the exact held submission, never a new command invocation.
    $('.ag-retry', L.body)!.onclick = () => b.retrySubmission();
    $('.ag-discard', L.body)!.onclick = () => runCommand('wb-agent-discard-draft', b.commandTarget);
  }
  $('.ag-in', L.body)!.addEventListener('submit', e => { e.preventDefault(); runCommand('wb-agent-send', b.commandTarget); });
  L.ta.addEventListener('input', () => { if (!b.parked) b.draftEdited(); });
  $('.ag-edit', L.body)!.onclick = () => runCommand('wb-agent-edit-prompt', b.commandTarget);
  $('.ag-row .stop', L.body)!.onclick = () => runCommand('wb-agent-stop', b.commandTarget);
  ($('.ag-mode', L.body) as HTMLSelectElement).onchange = e =>
    runCommand('wb-agent-set-mode', JSON.stringify([b.commandTarget, (e.target as HTMLSelectElement).value]));
}
