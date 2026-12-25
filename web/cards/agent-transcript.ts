import { SESS, TOMBS } from '../board/connection';
import { clamp, clipboardHeld } from '../core/dom';
import { FR } from '../core/state';
import type { AcpNavigationAction } from '../pages/edwin';
import { toast } from '../shell/chrome';
import { nativeConfirm } from '../shell/confirm';
import { viewNavigation } from '../views/switch';
import { ACP_FOLD_CHOICES, ACP_FOLD_LIMIT, ACP_PAINT_CHARS, acpChoice, type AcpIdentity, acpIdentity, acpIndent, type AcpItem, type AcpOverrides,
  acpReaderText, acpTextBlock, acpToolBody, acpToolHeader, type AcpToolItem, blockText, rememberChoice, sameIdentity } from './agent-items';

// The transcript of an agent session as a read-only Edwin buffer: painting, folds, reading place and copying.

type AcpSplice = [pos: number, remove: number, insert: string];
interface AcpRange {
  item: AcpItem; identity: AcpIdentity; index: number; length: number; chars: number;
  heading: number; toolHeader: number; bodyVersion?: number;
}
interface AcpReplayAnchor { identity: AcpIdentity; offset: number; range?: AcpRange }
interface AcpReplayPlace {
  point?: AcpReplayAnchor; mark?: AcpReplayAnchor; start?: AcpReplayAnchor;
  expectedPoint: number; expectedMark: number | null;
}
const ACP_PAINT_BATCH = 128, ACP_PAINT_MS = 5;

/* What a transcript needs of the backend that shows it, looked up by the reader's buffer. */
interface AcpReaderBackend {
  readonly transcript: AcpTranscript | null; readonly items: readonly AcpItem[]; readonly changed: ReadonlySet<AcpItem>;
  readonly presented: boolean; readonly replayed: boolean; readonly gone?: boolean;
  matchesReaderJournal(epoch: number | null, host: string | undefined): boolean;
  scheduleSeen(): void;
  render(): void;
}
interface AcpReaders { get(buf: EdwinBuffer): AcpReaderBackend | undefined }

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
  private readFoldVersion?: number;
  private warnedFolds = false;
  private epoch: number | null = null;
  private host?: string;
  private place?: AcpReplayPlace;
  private remainder: { range: AcpRange; text: string; offset: number; lastNewline: number; more?: Generator<string, string> } | null = null;
  private replacement: Generator<void, void> | null = null;
  readonly buf: EdwinBuffer;
  readonly frame: EdwinFrame;
  private readonly sid: string;
  private scrollPaused = false;
  private readonly persistChoices: boolean;
  private readonly readers: AcpReaders;
  constructor(sid: string, buf: EdwinBuffer, frame: EdwinFrame, persistChoices: boolean, readers: AcpReaders) {
    this.sid = sid; this.buf = buf; this.frame = frame; this.persistChoices = persistChoices; this.readers = readers;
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
      this.readers.get(buf)?.scheduleSeen();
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
    const name = failed ? '' : FR.L!.cmdName(cmd);
    if (this.scrollPaused && this.frame.buffer === this.buf && this.buf.rope.length - this.frame.point() <= 1 &&
      (name === 'evil-goto-line' || name === 'end-of-buffer')) this.scrollPaused = false;
    this.readFolds();
    if (name === 'isearch-forward' || name === 'isearch-backward' || name.startsWith('wb-agent-transcript-search-') ||
      name.startsWith('evil-search-')) this.revealSearchPoint();
    this.readers.get(this.buf)?.scheduleSeen();
  }
  get canFold() { return !!(FR.Ed!.setBufferFolds && FR.Ed!.getBufferFolds); }
  get painting() { return !!(this.remainder || this.replacement); }
  get mounted() {
    const b = this.readers.get(this.buf);
    return b?.transcript === this && b.presented &&
      this.frame.buffer === this.buf && this.frame.root.isConnected && this.frame.root.checkVisibility({ visibilityProperty: true });
  }
  private journalAtPoint() {
    const b = this.readers.get(this.buf);
    return b && this.mounted && b.matchesReaderJournal(this.epoch, this.host) ? b : undefined;
  }
  private rangeAtPoint(pt: number) {
    const b = this.journalAtPoint();
    if (!b) return;
    // Fenwick binary lifting finds the painted item containing PT. The tree and
    // backend items share journal order, including across replay resets.
    let i = 0, at = 0;
    for (let bit = 2 ** (31 - Math.clz32(this.ranges.size)); bit >= 1; bit /= 2) {
      const next = i + bit;
      if (next < this.sums.length && at + this.sums[next] <= pt) { i = next; at += this.sums[i]; }
    }
    return this.ranges.get(b.items[i]);
  }
  toolAtPoint(): Readonly<AcpToolItem> | undefined {
    const item = this.rangeAtPoint(this.frame.point())?.item;
    return item?.k === 'tool' ? item : undefined;
  }
  private textAtPoint() {
    const pt = this.frame.point(), range = this.rangeAtPoint(pt), item = range?.item;
    if (!range || (item?.k !== 'user' && item?.k !== 'asst' && item?.k !== 'thought')) return;
    const at = this.start(range.index), start = at + (this.isTurn(item) ? 'Prompt: '.length : range.heading + 3);
    const end = at + range.length - (this.remainder?.range === range ? 0 : 1);
    if (pt >= start && pt < end) return { item, range, start, end };
  }
  journalTokenAtPoint(limit: number) {
    const span = this.textAtPoint();
    if (!span) return;
    const { item, range, start, end } = span, { text } = item, length = text.length;
    // Neither a paint boundary nor the start of an unpainted append delimits a token.
    if (this.remainder?.range === range || !item.promptBlocks && range.chars !== length) return;
    const point = this.frame.point();
    let offset = point - start;
    if (end - start !== length) {
      // Invert the length-changing parts of acpIndent. Host indentation and
      // display escapes have no literal point.
      for (const match of text.matchAll(/\r\n|[\n\u2028\u2029]/g)) {
        if (match.index > offset) break;
        const width = match[0].endsWith('\n') ? 3 : 6;
        if (offset < match.index + width) return;
        offset -= width - match[0].length;
      }
    }
    const space = /\s/u;
    if (space.test(text[offset])) return;
    let a = offset, z = offset + 1;
    while (a > 0 && !space.test(text[a - 1]) && z - a <= limit) a--;
    while (z < length && !space.test(text[z]) && z - a <= limit) z++;
    if (z - a > limit) return;
    // A resource label or fallback for a non-text block isn't literal message
    // text. In a prompt, require the entire token to belong to one text block.
    if (item.promptBlocks) {
      let n = 0;
      if (!item.promptBlocks.some(block => {
        const from = n; n += blockText(block).length;
        return a >= from && z <= n && acpTextBlock(block);
      })) return;
    } else if (item.nonText) {
      for (let i = 0; i < item.nonText.length && item.nonText[i] < z; i += 2)
        if (item.nonText[i + 1] > a) return;
    }
    const token = text.slice(a, z), from = point - (offset - a), to = from + token.length, rope = this.buf.rope;
    if (rope.slice(from, to) !== token || from > start && !space.test(rope.slice(from - 1, from)) ||
        to < end && !space.test(rope.slice(to, to + 1))) return;
    return { token, current: () => item.text.length === length && this.ranges.get(item) === range &&
      this.journalAtPoint()?.items[range.index] === item };
  }
  promptAtPoint(): readonly JsonValue[] | undefined {
    if (!this.journalAtPoint()) return;
    const item = this.turns[this.bound(this.turns, this.frame.point(), true) - 1]?.item;
    if (item?.k === 'user') return item.promptBlocks;
  }
  copyTurn() {
    const b = this.journalAtPoint();
    if (!b || clipboardHeld()) return;
    if (!b.replayed || this.painting || b.changed.size || this.ranges.size < b.items.length)
      return toast('The transcript is still being drawn. Copy the turn again when ready.');
    const i = this.bound(this.turns, this.frame.point(), true) - 1, turn = this.turns[i];
    if (!turn) return toast('There is no turn at point.');
    const end = this.start(this.turns[i + 1]?.index ?? this.ranges.size);
    this.copyText(this.buf.rope.slice(this.start(turn.index), end), 'turn', turn);
  }
  copyCode() {
    if (!this.journalAtPoint() || clipboardHeld()) return;
    const span = this.textAtPoint(), pt = this.frame.point(), rope = this.buf.rope;
    if (span) {
      let fence = '', body = 0;
      for (let line = span.start; line <= span.end;) {
        const newline = rope.indexOf('\n', line);
        if (newline < 0 || newline > span.end) break;
        // Every subsequent display line has two host-added spaces.
        const from = line === span.start ? line : line + 2;
        if (/^ {0,3}(?:`{3}|~{3})/.test(rope.slice(from, Math.min(from + 6, newline)))) {
          const [, delim, rest] = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(rope.slice(from, newline))!;
          if (!fence) {
            if (line > pt) break;
            if (delim[0] !== '`' || !rest.includes('`')) { fence = delim; body = newline + 1; }
          } else if (delim[0] === fence[0] && delim.length >= fence.length && /^[ \t]*$/.test(rest)) {
            if (pt <= newline) {
              const text = rope.slice(body, line).replace(/^  /gm, '');
              this.copyText(text, 'code block', this.ranges.get(span.item)!);
              return;
            }
            fence = '';
          }
        }
        if (!fence && newline >= pt) break;
        line = newline + 1;
      }
    }
    toast('There is no complete fenced code block at point.');
  }
  private copyText(text: string, label: 'turn' | 'code block', range: AcpRange) {
    if (!navigator.clipboard?.writeText) return toast('The system clipboard is not available here.');
    const navigation = viewNavigation;
    const write = () => {
      if (viewNavigation !== navigation || !this.journalAtPoint() || this.ranges.get(range.item) !== range)
        return toast('The transcript changed. Request the copy again.');
      if (clipboardHeld()) return;
      void navigator.clipboard.writeText(text).then(() => toast(`Copied ${label}.`), () => toast('Could not write to the system clipboard.'));
    };
    if (label === 'turn' && navigator.userActivation?.isActive) write();
    else nativeConfirm({
      title: `Copy ${label}?`,
      message: label === 'code block' ? 'Copy the displayed code as text. It will not be run.' : 'Copy the displayed turn as plain text.',
      confirm: label === 'code block' ? 'Copy code' : 'Copy turn',
    }, write);
  }
  private revealSearchPoint() {
    if (!this.canFold || !this.journalAtPoint()) return;
    const pt = this.frame.point(), range = this.rangeAtPoint(pt);
    if (!range || (range.item.k !== 'tool' && range.item.k !== 'thought') ||
      !this.folded(range.item) || pt <= this.start(range.index) + range.heading) return;
    // Native search has already revealed the outer turn. The reader's fold
    // readback can restore its closed children; reveal the one containing the hit.
    this.choose(range.item, false);
    this.publishFolds();
  }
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
    const identity = acpIdentity(item);
    const index = this.ranges.size, range: AcpRange = { item, identity, index, length: 0, chars: 'mid' in item ? item.text.length : 0,
      heading: text.indexOf('\n'), toolHeader, bodyVersion: item.k === 'tool' ? item.bodyVersion : undefined };
    this.sums.push(this.start(index) - this.start(index & (index + 1)));
    this.ranges.set(item, range);
    if (this.isTurn(item)) this.turns.push(range);
    if (item.k === 'tool') this.tools.push(range);
    if (this.isTurn(item) || item.k === 'tool' || item.k === 'thought') {
      this.sections.push(range); this.indexChoice(item, this.folded(item));
    }
    if (this.place) {
      for (const a of [this.place.point, this.place.mark, this.place.start]) if (a && sameIdentity(a.identity, identity)) a.range = range;
    }
    return range;
  }
  private isTurn(it: AcpItem) { return it.k === 'user' && it.closed; }
  private folded(item: AcpItem) {
    const closed = !this.isTurn(item);
    if (!this.preferences) return closed;
    return acpChoice(this.preferences, this.ranges.get(item)?.identity ?? acpIdentity(item), item) ? !closed : closed;
  }
  private choose(item: AcpItem, closed: boolean) {
    this.storeChoice(item, closed);
    this.indexChoice(item, closed);
  }
  private storeChoice(item: AcpItem, closed: boolean) {
    const identity = this.ranges.get(item)?.identity ?? acpIdentity(item);
    const previous = acpChoice(this.preferences, identity, item);
    if (previous) for (const key of [previous.identity.key, previous.identity.occurrence]) {
      if (this.preferences!.get(key) === previous) this.preferences!.delete(key);
    }
    if (closed === !this.isTurn(item)) {
      this.dropEmptyChoices();
    } else {
      if (!this.preferences) {
        this.preferences = new Map();
        const s = this.persistChoices ? SESS[this.sid] : undefined;
        if (this.persistChoices && this.host !== undefined && this.epoch !== null && (!s || s.createdAt === this.epoch && s.host === this.host) &&
            !this.readers.get(this.buf)?.gone && !TOMBS.has(this.sid + ' ' + this.epoch)) {
          ACP_FOLD_CHOICES.set(this.sid, { host: this.host, epoch: this.epoch, items: this.preferences });
          if (ACP_FOLD_CHOICES.size > ACP_FOLD_LIMIT) ACP_FOLD_CHOICES.delete(ACP_FOLD_CHOICES.keys().next().value!);
        }
      }
      rememberChoice(this.preferences, !identity.process && previous ? previous.identity : identity, item.k === 'thought' ? item.first : undefined);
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
    const kept: AcpOverrides = new Map();
    for (const { identity, item } of this.sections) {
      const choice = acpChoice(this.preferences, identity, item);
      if (choice) rememberChoice(kept, identity.process ? identity : choice.identity, item.k === 'thought' ? item.first : undefined);
    }
    this.preferences.clear();
    for (const [k, choice] of kept) this.preferences.set(k, choice);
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
    try { set(this.buf, this.folds); this.readFoldVersion = this.edwinFoldVersion(); }
    catch (e) {
      this.folds.length = this.owners.length = this.foldFrom = 0;
      if (!this.warnedFolds) { this.warnedFolds = true; console.warn('agent transcript: fold publication rejected', e); }
      try { set(this.buf, []); } catch { /* The reader still works if the fold API is unavailable. */ }
    }
  }
  private edwinFoldVersion() {
    // Pinned Edwin advances this redisplay revision on every closed-list mutation, including
    // native commands and edits. Hosts without it still use the public, detached-fold readback.
    return (this.buf as EdwinBuffer & { _foldVer?: number })._foldVer;
  }
  // A foreign range is not evidence about any item, even if it shares a header newline.
  readFolds(republish = true) {
    if (!this.folds.length) return;
    const version = this.edwinFoldVersion();
    if (version !== undefined && version === this.readFoldVersion) return;
    const closed = FR.Ed!.getBufferFolds!(this.buf);
    let i = 0, opened = false;
    for (let j = 0; j < this.folds.length; j++) {
      const { s, e } = this.folds[j];
      while (i < closed.length && closed[i].s < s) i++;
      if (closed[i]?.s === s && closed[i].e === e) i++;
      else { this.choose(this.owners[j].item, false); opened = true; }
    }
    if (!opened) this.readFoldVersion = version;
    else if (republish) this.publishFolds(); // reveal individually folded children of an opened turn
  }
  navigate(action: AcpNavigationAction, desired?: boolean, nativeOpen?: string) {
    this.place = undefined;
    const frame = this.frame, backend = this.readers.get(this.buf)!;
    if (action === 'follow') {
      this.scrollPaused = false; frame.setPoint(Math.max(0, this.buf.rope.length - 1)); backend.scheduleSeen(); return;
    }
    const tools = action.endsWith('tool');
    if (action === 'fold' || action === 'fold-all' || tools) {
      // Before the scheduled first/reset paint, point and preferences can still belong to
      // the old generation. Use the normal render transition before acting on the new one.
      if (!backend.matchesReaderJournal(this.epoch, this.host)) {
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
      const anchor = (p: number) => ({ identity: r.identity, offset: p - at });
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
  render(dirty: Set<AcpItem>, reset: boolean, epoch: number | null, replayed: boolean, host?: string) {
    const buf = this.buf;
    // A pending editor command may already have opened a fold but not yet run its post-command hook.
    // Read before an epoch switch or the first splice: the splice invalidates every owner range.
    if (reset || dirty.size || this.painting) this.readFolds(false);
    if (epoch !== this.epoch || host !== this.host) {
      const saved = this.persistChoices ? ACP_FOLD_CHOICES.get(this.sid) : undefined;
      this.preferences = saved && saved.epoch === epoch && saved.host === host ? saved.items : undefined;
      if (saved && this.preferences) { ACP_FOLD_CHOICES.delete(this.sid); ACP_FOLD_CHOICES.set(this.sid, saved); }
      this.place = undefined; this.epoch = epoch; this.host = host;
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
      FR.Ed!.clearUndo(buf);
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
    if (this.canFold && this.foldFrom !== Infinity) this.publishFolds();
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
