import { acpSummary, backoff, latestSummary, NET, netKick, SESS, sessPut, TOMBS, WAKE } from '../board/connection';
import { dirty } from '../board/persistence';
import { INFO } from '../board/rpc';
import { badgeOf, updateTitle } from '../canvas/cards';
import { addNode, jumpNode, newAt, viewCenterWorld } from '../canvas/nodes';
import { $, $$, clamp, clipboardHeld, el, isolatedText, randomId } from '../core/dom';
import { activeId, FR, live, nodeList, S } from '../core/state';
import { type AcpNavigationAction, acpReaderActions, FR_FONT, frPromptAvailable, frRetireDraftBuffer, registerAcpEditorCommands } from '../pages/edwin';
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
import { type AcpComposerDraft, hasPrompt, type PromptBody, promptBlocks, promptButton, type PromptEntry, promptEntry,
  promptRefused, type PromptSource, type PromptTarget, promptTargetLabel, recallPromptSource, samePromptTarget, showPromptPreview } from './agent-prompts';
import { restoredAttachment, takeAdoptedDraft, takeRestoredDraft } from './session-undo';
import { reviewAgentSetting } from './agent-settings';
import { AcpDiffHistory, type AcpToolDiffVersion } from './agent-tool-diffs';

// ------------------------------------------------------------------ agent cards: the `acp` kind (30 §1, DESIGN §3.5.2)
// Agent output is untrusted. Every string from the agent, its tool calls and its requests reaches the page through
// textContent (el()), never innerHTML. URLs stay text; only an https: one opens, and only on an explicit click (F-A19).
/* Items keep the sequence of their first journal event, including across updates to their text. */
interface AcpItemBase { seq: number; journalProcess?: string; el?: HTMLElement }
interface AcpChunkStamp { through: number; ts: number; text: string }
interface AcpFirstChunk extends AcpChunkStamp { sessionId?: string; joined?: AcpChunkStamp }
interface AcpChunkItem extends AcpItemBase {
  k: 'user' | 'asst' | 'thought'; text: string; mid?: string | null; closed?: boolean;
  journalKey?: string; first?: AcpFirstChunk; promptBlocks?: readonly JsonValue[];
  nonText?: number[]; // [from, to) pairs occupied by projected resource labels, media, etc.
}
interface AcpNoteItem extends AcpItemBase { k: 'note'; text: string; cls?: string; host?: string; request?: 'Permission' | 'Elicitation' }
interface AcpSepItem extends AcpItemBase { k: 'sep' }
export interface AcpToolItem extends AcpItemBase {
  k: 'tool'; readonly id: string; readonly ts: number; readonly epoch: number | null; readonly process: number;
  status: JsonValue; title?: JsonValue; kind?: JsonValue; content?: JsonValue; locations?: JsonValue;
  rawInput?: JsonValue; rawOutput?: JsonValue; bodyVersion?: number; diffs?: AcpToolDiffVersion[]; diffsEvicted?: number;
}
interface AcpStatusItem extends AcpItemBase { k: 'status'; plan: string; settings: string }
type AcpItem = AcpChunkItem | AcpNoteItem | AcpSepItem | AcpToolItem | AcpStatusItem;
type AcpItemSeed<T = AcpItem> = T extends AcpItem ? Omit<T, 'seq'> : never;
/* A permission or elicitation request waiting for its answer, keyed by its journal seq (AcpBackend.pending). */
interface AcpPermPending { kind: 'permission'; toolCall: JsonObject; options: JsonObject[]; request?: undefined; sent?: boolean }
interface AcpElicitPending { kind: 'elicitation'; request: JsonObject; toolCall?: undefined; options?: undefined; sent?: boolean }
type AcpPending = (AcpPermPending | AcpElicitPending) & { item?: AcpNoteItem };
/* What a request sent with a rid was, so its error can be reported (AcpBackend.rids). */
interface AcpReqCtx { t: 'prompt' | 'set_mode' | 'set_config_option' | 'revive' | 'authenticate' | 'kill' | 'end' | 'permission' | 'elicitation'; req?: number; pending?: AcpPending; epoch?: number | null; submissionId?: string; retry?: boolean }
type AcpAnswerRoute = { ws: WebSocket; epoch: number; host: string };
const PERMISSION_EFFECT = {
  reject_once: 'Reject once', reject_always: 'Always reject',
  allow_once: 'Allow once', allow_always: 'Always allow',
} as const;
// The state panel labels ordinary commands; agent-supplied logins remain explicit controls.
type AcpStateAct = [string, 'wb-agent-restart' | 'wb-agent-reconnect', string];
interface AcpStateSpec { key: string; text: string; hint?: string; auth?: boolean; acts?: AcpStateAct[] }
/* A tool call's diff content (lineDiff) and one of its locations, as the agent sent them. */
interface AcpDiffContent { type?: JsonValue; path?: JsonValue; oldText?: JsonValue; newText?: JsonValue }
interface AcpToolLocation { path?: JsonValue; line?: JsonValue }
/* An agent card's live entry once mountNode and mountAcp have filled it. */
type AcpLive = LiveEntry & { el: HTMLElement; hdr: HTMLElement; body: HTMLElement; logEl: HTMLElement; ta: HTMLTextAreaElement };
interface AcpEditor { buf: EdwinBuffer; frame: EdwinFrame; root: HTMLElement }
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
interface AcpIdentity { key: string; occurrence: string; process?: string }
interface AcpRange {
  item: AcpItem; identity: AcpIdentity; index: number; length: number; chars: number;
  heading: number; toolHeader: number; bodyVersion?: number;
}
interface AcpReplayAnchor { identity: AcpIdentity; offset: number; range?: AcpRange }
interface AcpReplayPlace {
  point?: AcpReplayAnchor; mark?: AcpReplayAnchor; start?: AcpReplayAnchor;
  expectedPoint: number; expectedMark: number | null;
}
// The Agents detail pane keeps its most recent 16 non-default sessions (including the mounted one).
// Panel readers keep their own folds on the mounted reader, never in the Agents cache.
const ACP_FOLD_LIMIT = 16;
interface AcpChoice { identity: AcpIdentity; first?: AcpFirstChunk }
type AcpOverrides = Map<string, AcpChoice>;
export const ACP_FOLD_CHOICES = new Map<string, { host: string; epoch: number; items: AcpOverrides }>();
function acpIdentity(item: AcpItem): AcpIdentity {
  const key = item.k === 'tool' ? 'tool:' + item.id : ('journalKey' in item && item.journalKey) || item.k + ':' + item.seq;
  const occurrence = item.k === 'tool' ? `event:${item.seq}:${item.ts}:${key}` : key;
  const process = item.journalProcess;
  return { key: process ? process + ':' + key : occurrence, occurrence, process };
}
function sameIdentity(a: AcpIdentity, b: AcpIdentity) {
  // A replay can omit spawn. In that case only the exact retained occurrence,
  // not a tool ID at a different journal position, can restore a choice or anchor.
  return a.process && b.process ? a.key === b.key : a.occurrence === b.occurrence;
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
function acpChoice(choices: AcpOverrides | undefined, id: AcpIdentity, item: AcpItem) {
  const choice = choices?.get(id.key) ?? choices?.get(id.occurrence);
  if (!choice || !sameIdentity(choice.identity, id)) return;
  const first = choice.first;
  if (!first) return choice;
  if (item.k !== 'thought' || !item.first) return;
  const now = item.first;
  // A coalesced event exposes only its terminal timestamp. Match its entire covered
  // payload and timestamp against a run we actually received, never just a common prefix.
  const known = first.through === now.through ? first : first.joined;
  if (first.sessionId === now.sessionId && known?.through === now.through && known.ts === now.ts && known.text === now.text) return choice;
}
function rememberChoice(map: AcpOverrides, identity: AcpIdentity, first?: AcpFirstChunk) {
  const choice = { identity, first };
  map.set(identity.key, choice);
  if (identity.key !== identity.occurrence) map.set(identity.occurrence, choice);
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
    const name = failed ? '' : FR.L!.cmdName(cmd);
    if (this.scrollPaused && this.frame.buffer === this.buf && this.buf.rope.length - this.frame.point() <= 1 &&
      (name === 'evil-goto-line' || name === 'end-of-buffer')) this.scrollPaused = false;
    this.readFolds();
    if (name === 'isearch-forward' || name === 'isearch-backward' || name.startsWith('wb-agent-transcript-search-') ||
      name.startsWith('evil-search-')) this.revealSearchPoint();
    ACP_READERS.get(this.buf)?.scheduleSeen();
  }
  get canFold() { return !!(FR.Ed!.setBufferFolds && FR.Ed!.getBufferFolds); }
  get painting() { return !!(this.remainder || this.replacement); }
  get mounted() {
    const b = ACP_READERS.get(this.buf);
    return b?.transcript === this && b.presented &&
      this.frame.buffer === this.buf && this.frame.root.isConnected && this.frame.root.checkVisibility({ visibilityProperty: true });
  }
  private journalAtPoint() {
    const b = ACP_READERS.get(this.buf);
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
            !ACP_READERS.get(this.buf)?.gone && !TOMBS.has(this.sid + ' ' + this.epoch)) {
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
    const frame = this.frame, backend = ACP_READERS.get(this.buf)!;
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

export class AcpBackend implements CardBackend {
  declare n: AcpNode; declare L: AcpLive; declare spawn: boolean;
  declare seq: number; declare epoch: number | null; declare sum: SessionSummary | null; declare session: AcpSessionInfo;
  private replayFrom = 0;
  private replacingJournal = false;
  private readonly diffHistory = new AcpDiffHistory();
  declare tries: number; declare rid: number; declare rids: Map<number, AcpReqCtx>;
  declare items: AcpItem[]; declare changed: Set<AcpItem>; declare byMsg: Map<string, AcpChunkItem>; declare byTool: Map<string, AcpToolItem>;
  declare pending: Map<number, AcpPending>; declare waiting: Map<string, AcpNoteItem>; declare panels: Map<number, HTMLElement>;
  readonly unheld = new Map<number, AcpPending>();   // unanswerable since hello; retain metadata for the replayed outcome
  statusItem?: AcpStatusItem;
  private submission?: PromptBody & { id: string; target?: PromptTarget };
  private promptSource?: PromptSource;
  private draftTarget?: PromptTarget;
  #attestedSocket?: WebSocket;
  get incarnationActions() { return this.#attestedSocket?.readyState === WebSocket.OPEN && this.#attestedSocket === this.ws; }
  private retiredDraft?: AcpComposerDraft; // detached from the UI; belongs only to the old endpoint
  private outbox: readonly PromptEntry[] = [];
  private outboxPaint?: readonly PromptEntry[];
  private outboxEpoch?: number;
  private outboxRoot?: HTMLElement;
  private promptPreview?: HTMLElement;
  private queueNavigation?: number;
  private queueVisibility?: AbortController;
  private queueTurn = false;
  private sending = false;
  declare seenSent: number;
  declare ws: WebSocket | null; declare timer: number | undefined; declare raf: number | undefined;
  declare waitHub: boolean; declare final: boolean; declare opened: boolean; declare helloSeen: boolean; declare replayed: boolean;
  declare gone?: boolean; declare missing?: boolean; declare failed?: string | null; declare restarting?: boolean; declare disposed?: boolean;
  declare ended?: number | null; declare cleared?: boolean;
  declare modeSeen?: string; declare modeWanted?: string | null; declare planKey?: string; declare stateKey?: string;
  editor: AcpEditor | null = null;
  transcript: AcpTranscript | null = null;
  transcriptTried = false;
  readonly commandTarget: string;
  private readonly viewer?: SessionRef;
  private readonly takeViewerDraft?: () => AcpComposerDraft | undefined;
  private readonly attachment?: BoardSessionAttachment | null;
  private sessionHost?: string;
  #answerRoute?: AcpAnswerRoute;
  #requestSources = new WeakMap<AcpPending, { route: AcpAnswerRoute; ts: number; process: number }>();
  #actionPointer?: AbortController;
  #ending = false;
  #exited = false;
  #authSeq?: number;
  #authSent = false;
  get agents(): boolean { return this.viewer !== undefined; }
  constructor(n: AcpNode, L: AcpLive, viewer?: SessionRef, takeViewerDraft?: () => AcpComposerDraft | undefined) {
    this.viewer = viewer; this.takeViewerDraft = takeViewerDraft;
    this.commandTarget = `agent-presentation:${++presentationSerial}`;
    this.attachment = restoredAttachment(n);
    this.n = n; this.L = L; this.spawn = !this.agents && this.attachment === undefined && !!n._spawn; delete n._spawn;
    this.seq = 0; this.epoch = viewer?.epoch ?? this.attachment?.epoch ?? null; this.sum = null; this.session = {}; this.tries = 0; this.rid = 0; this.rids = new Map();
    this.items = []; this.changed = new Set(); this.byMsg = new Map(); this.byTool = new Map(); this.pending = new Map(); this.waiting = new Map();
    this.panels = new Map(); this.seenSent = 0;
    this.L.el.dataset.acpPresentation = this.commandTarget;
    ACP_COMPOSERS.set(this.commandTarget, this); this.editorAvailability();
    this.mountTranscript();
    this.connect();
  }
  get dead() { return this.gone || this.missing || !this.sum?.alive; }
  get parked() { return this.L.viewerVisible?.() === false; }
  get presented(): boolean {
    const root = this.L.el;
    return !this.parked && !this.disposed && root.isConnected && !root.closest('[hidden],[inert]') &&
      root.checkVisibility({ visibilityProperty: true }) && (this.agents || VIEW === 'canvas');
  }
  private get composerLocked() { return !!this.submission; }
  get canDiscardDraft() { return this.presented && !this.sending && this.composerLocked; }
  state(): SessionState | '' { return this.gone || this.missing ? 'exited' : ACP_STATES.has(this.sum?.state) ? this.sum!.state : ''; }
  stateText(): string { return this.restarting ? 'ending…' : this.gone ? 'ended' : this.missing ? 'no session' : (this.sum?.state || '…').replace(/_/g, ' '); }
  promptable(): boolean { return !this.disposed && !this.parked && !this.dead && !this.restarting && !this.#ending && !this.#exited &&
    !this.sum!.fault && this.sum!.acp?.activity === 'none' && !this.sending && !this.outbox.some(p => p.state === 'pending') && this.replayed && this.ws?.readyState === 1; }
  modeNow(): string { return this.modeSeen ?? (this.sum?.acp?.modeId || this.session.modes?.currentModeId || ''); }   // the agent's latest word wins
  mode(): string { return this.modeWanted ?? this.modeNow(); }
  private matchesViewer(s?: SessionSummary): boolean {
    return !this.viewer || s?.kind === 'acp' && s.sid === this.viewer.sid && s.createdAt === this.viewer.epoch && s.host === this.viewer.source;
  }
  private matchesAttachment(s: SessionSummary | undefined): boolean {
    const a = this.attachment;
    return a === undefined || a !== null && s?.kind === 'acp' && s.sid === this.n.id && s.createdAt === a.epoch && s.host === a.host;
  }
  private matchesEndpoint(s: SessionSummary): boolean {
    return this.matchesViewer(s) && this.matchesAttachment(s) && (this.sessionHost === undefined ||
      s.kind === 'acp' && s.sid === this.n.id && s.createdAt === this.epoch && s.host === this.sessionHost);
  }
  connect() {
    if (this.disposed) return;
    if (this.L.viewerVisible && !this.matchesViewer(SESS[this.n.id])) return this.goneElsewhere();
    if (this.attachment === null) {
      this.final = this.missing = true; this.schedule(); return;
    }
    clearTimeout(this.timer); WAKE.delete(this);
    this.waitHub = false; this.final = false; this.opened = false; this.helloSeen = false; this.replayed = false;   // per connection (F-A4)
    this.promptPreview?.remove(); this.promptPreview = undefined;
    this.outboxRoot?.remove(); this.outboxRoot = this.outboxPaint = undefined;
    const n = this.n, ws = this.ws = new WebSocket(hWs(null, '/acp'));
    ws.onopen = () => {
      if (this.disposed || ws !== this.ws || ws.readyState !== 1) return;
      if (this.L.viewerVisible && !this.matchesViewer(SESS[n.id])) return this.goneElsewhere();
      ws.send(JSON.stringify({ t: 'open', id: n.id, since: this.seq, ...(this.spawn ? { agent: n.agent, cwd: n.cwd } : this.epoch != null ? { epoch: this.epoch } : {}) }));
      this.opened = true;
    };
    ws.onmessage = ev => {
      if (!ev.isTrusted || ev.currentTarget !== ws || ws !== this.ws || !this.opened) return;
      let m: AcpServerMsg; try { m = JSON.parse(ev.data); } catch { return; }
      this.#onMessage(m, ws);
    };
    ws.onclose = ev => { if (ws === this.ws) this.onClose(ev); };
    this.schedule();
  }
  #onMessage(m: AcpServerMsg, ws: WebSocket) {
    if (this.disposed || this.gone) return;
    const summary = m.t === 'hello' || m.t === 'info';
    if (summary && (m.info?.sid !== this.n.id || m.info?.kind !== 'acp' || !Number.isSafeInteger(m.info.createdAt) ||
      typeof m.info.host !== 'string' || (this.helloSeen && (m.t === 'hello' || m.info.createdAt !== this.epoch || m.info.host !== this.sessionHost)))) {
      this.goneElsewhere(); return;
    }
    const listed = SESS[this.n.id];
    if (summary && (!this.matchesEndpoint(m.info) || this.attachment && m.t === 'hello' && m.status === 'new') ||
      (listed ? !this.matchesEndpoint(listed) : this.agents && (summary || this.L.viewerVisible))) {
      this.goneElsewhere(); return;
    }
    if (!this.helloSeen && m.t !== 'hello' && m.t !== 'error' && m.t !== 'gone') return;
    if (m.t === 'hello') {
      const info = m.info || {} as AcpInfo;
      if (m.status === 'new' && this.n.adopted) { delete this.n.adopted; dirty(); }
      this.helloSeen = true; this.tries = 0; this.spawn = false; this.missing = false; this.gone = false; this.failed = null;
      this.#attestedSocket = m.acpIncarnationActions === true ? ws : undefined;
      this.L.el.classList.remove('net-wait');
      if (m.reset) this.clear();   // F-A1: transcript, pending and cursor, before the replay
      this.replayed = false; this.replayFrom = m.from;
      if (!this.seq) this.replacingJournal = true; // fresh attach or reset, not a since-cursor catch-up
      if (info.createdAt !== this.epoch) this.seenSent = 0;
      this.queueTurn = false;
      this.epoch = info.createdAt ?? null;   // F-A2: sent on reopen, permission and elicitation
      this.sessionHost = info.host;
      // Do not claim or display a detached draft before validating its endpoint.
      if (this.incarnationActions && !hasPrompt(this.promptBody()) && !this.editor && !this.outbox.length) {
        const adopted = this.attachment && takeAdoptedDraft(this.n.id, this.attachment);
        const draft = this.agents ? this.takeViewerDraft?.() : takeRestoredDraft(this.n) ?? adopted;
        if (draft) this.restoreComposer(draft);
      }
      const gap = m.from > this.seq + 1;
      if (gap) {
        this.processBoundary(); // missing records may include both an exit and a revive
        this.add({ k: 'note', text: '… earlier messages not shown (replay truncated)' });
      }
      const previous = this.#answerRoute, route = this.#answerRoute = { ws, epoch: info.createdAt, host: info.host };
      const sameJournal = !m.reset && !gap && previous?.epoch === route.epoch && previous.host === route.host;
      if (!sameJournal) this.#authSeq = undefined;
      this.#authSent = this.#ending = this.#exited = false;
      // Re-arm only a pinned journal event from this same host and incarnation.
      const held = new Map((info.acp?.pending ?? []).map(x => [Number(x.req), x] as const));
      for (const [req, p] of this.pending) {
        const source = this.#requestSources.get(p), pin = held.get(req);
        if (sameJournal && source && source.route === previous && source.process === this.processVersion &&
            pin?.kind === p.kind && pin.ts === source.ts) {
          p.sent = false; source.route = route;
        } else this.retireRequest(req);
      }
      this.setInfo(info);
    } else if (m.t === 'ev') {
      const ev = m.ev, isNew = ev && ev.seq > this.seq, route = this.#answerRoute;
      this.fold(ev);
      if (isNew && route?.ws === ws) {
        if (ev.e === 'permission' || ev.e === 'elicitation') {
          const p = this.pending.get(ev.seq);
          if (p?.kind === ev.e) this.#requestSources.set(p, { route, ts: ev.ts, process: this.processVersion });
        } else if (ev.e === 'exit' || ev.e === 'spawn' || ev.e === 'session' || ev.e === 'setup_error') {
          if (ev.e === 'exit' || ev.e === 'spawn') this.#exited = ev.e === 'exit';
          this.#authSeq = ev.e === 'setup_error' && ev.code === 'auth_required' ? ev.seq : undefined;
          this.#authSent = false;
        }
      }
    }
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
      if (this.attachment && (m.code === 'stale' || m.code === 'not_found')) return this.goneElsewhere();
      this.final = true;
      if (m.code === 'not_found' || this.spawn) this.missing = true;   // a spawning open that failed left no session either
      this.failed = m.code === 'not_found' ? null : why;
      return this.schedule();
    }
    if (ctx?.t === 'kill' && this.restarting) {
      if (m.code === 'not_found') return this.#renew();   // already forgotten: start the new session straight away
      this.restarting = false;
    }
    if (m.code === 'stale') toast(name + ': this request belongs to an ended session');
    else if (m.code === 'already_resolved') toast(name + ': already answered elsewhere');
    else if (ctx) toast(name + ': ' + why);
    else this.add({ k: 'note', cls: 'err', text: why });
    const p = ctx?.pending;
    if (p && ctx?.req != null && this.pending.get(ctx.req) === p) {
      if (m.code === 'stale' || m.code === 'already_resolved') this.retireRequest(ctx.req); else p.sent = false;
    }
    if (ctx?.t === 'authenticate') this.#authSent = false;
    if (ctx?.t === 'end') this.#ending = false;
    if (ctx?.t === 'prompt' && ctx.submissionId) {
      const entry = this.outbox.find(p => p.id === ctx.submissionId && p.state === 'pending' && p.target.epoch === ctx.epoch);
      if (entry) {
        // Only a definitive protocol refusal restores an editable queue entry.
        const refused = promptRefused(m.code);
        this.replacePromptEntry(entry, { ...entry, state: refused ? 'queued' : 'uncertain', reason: why });
        this.pausePromptQueue();
      }
    }
    if (ctx?.t === 'prompt' && ctx.submissionId && ctx.submissionId === this.submission?.id) {
      // Refusing a resend does not prove that the *first* request was refused.
      if (ctx.retry || !promptRefused(m.code)) { this.sending = false; this.pausePromptQueue(); }
      else this.draftEdited();
    }
    if (ctx?.t === 'set_mode') this.modeWanted = null;
    this.schedule();
  }
  onClose(ev: CloseEvent) {
    if (this.disposed) return;
    if (this.restarting && ev.code === 1000) return this.#renew();   // the kill-forget finished: a new session (F-A3)
    this.interruptPromptQueue();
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
    this.retireComposer();
    this.gone = true; this.final = true; clearTimeout(this.timer); WAKE.delete(this); this.L.el.classList.remove('net-wait');
    try { this.ws?.close(); } catch {}
    this.sending = false;
    this.schedule();
  }
  setInfo(info: AcpInfo) {
    const { session, ...sum } = info;
    if (session) this.session = session;
    this.sum = acpSummary(this.sum, sum); if (!this.L.viewerVisible) sessPut(this.sum); this.schedule();
  }
  refresh() {   // sessChanged: /rpc may carry a fresher summary of the same incarnation
    const s = SESS[this.n.id];
    if (s && !this.matchesEndpoint(s)) { this.goneElsewhere(); return; }
    if (s && s.createdAt === this.epoch && this.matchesViewer(s) && (this.attachment === undefined || this.helloSeen)) this.sum = latestSummary(this.sum, s);
    this.schedule();
    if (!this.L.viewerVisible) this.maybeSeen();
  }
  send(m: AcpClientMsg, ctx?: AcpReqCtx): boolean {
    if (m.t === 'permission' || m.t === 'elicitation' || m.t === 'authenticate' || m.t === 'prompt' || m.t === 'kill') return false;
    return this.#send(m, ctx);
  }
  #send(m: AcpClientMsg, ctx?: AcpReqCtx): boolean {
    const viewer = this.viewer;
    if (this.disposed || this.parked || viewer && (this.gone || !this.helloSeen || this.epoch !== viewer.epoch || !this.matchesViewer(SESS[this.n.id]))) return false;
    const s = SESS[this.n.id];
    if (this.attachment !== undefined && (this.gone || !this.helloSeen || s && !this.matchesAttachment(s))) return false;
    if (!this.opened || this.ws?.readyState !== 1 || !this.helloSeen) return false;
    if (ctx) { m.rid = ++this.rid; this.rids.set(m.rid, ctx); if (this.rids.size > 100) this.rids.delete(this.rids.keys().next().value!); }
    this.ws!.send(JSON.stringify(m)); return true;
  }
  private sendPrompt(blocks: readonly JsonObject[], target: PromptTarget, submissionId: string, retry = false) {
    if (this.disposed || this.parked) throw new Error(this.n.name + ': the session viewer is hidden');
    const listed = SESS[this.n.id];
    if (!samePromptTarget(target, this.promptTarget()) ||
        listed && (listed.kind !== 'acp' || listed.createdAt !== target.epoch || listed.host !== target.source))
      throw new Error(this.n.name + ': this prompt belongs to a different session');
    if (!this.promptable()) {
      const s = this.sum!;
      throw new Error(this.n.name + (this.dead ? ' is not running' : s.fault ? ' has a fault: ' + vtext(s.fault.message) : s.acp?.activity !== 'none' || this.sending ? ' is busy' : ' is not connected'));
    }
    if (!blocks.length || new TextEncoder().encode(JSON.stringify(blocks)).length > PROMPT_MAX)
      throw new Error(this.n.name + (blocks.length ? ': the prompt is over 8 MiB' : ': the prompt is empty'));
    const epoch = target.epoch;
    if (!this.#send({ t: 'prompt', blocks, epoch, submissionId },
      { t: 'prompt', epoch, submissionId, retry })) throw new Error(this.n.name + ' is not connected');
  }
  submit() {
    const body = this.promptBody(), target = this.draftTarget ?? this.promptTarget();
    if (!target || !this.presented || !hasPrompt(body) || this.composerLocked || this.editor) return;
    try { this.submitBody(body, target); } catch (e) { toast(e.message); }
  }
  private submitBody(body: PromptBody, target: PromptTarget, replaceComposer = false) {
    const id = randomId();
    this.sendPrompt(promptBlocks(body), target, id);
    if (replaceComposer) {
      this.finishPrompt(false, false);
      if (this.L.ta.value !== body.text || this.promptSource) this.storeComposer(this.draftTarget ?? target, 'draft');
      this.promptSource = this.draftTarget = undefined;
      this.L.ta.value = body.text;
    }
    this.submission = { ...body, id, target };
    this.sending = this.L.ta.readOnly = true;
    this.schedule();
  }
  retrySubmission(event: MouseEvent) {
    const submission = this.submission, target = submission?.target;
    if (!event.isTrusted || event.currentTarget !== $('.ag-retry', this.L.body) ||
        !submission || !target || !this.canDiscardDraft || !this.promptable()) return;
    // The hub deduplicates this exact submission. If it already accepted it,
    // the retry won't produce another journal echo; keep the draft unconfirmed.
    try { this.sendPrompt(promptBlocks(submission), target, submission.id, true); } catch (e) { toast(e.message); }
  }
  discardSubmission() {
    if (!this.canDiscardDraft) return;
    this.promptSource = this.draftTarget = undefined;
    this.L.ta.value = '';
    this.draftEdited();
  }
  private promptTarget(): PromptTarget | undefined {
    if (this.gone) return;
    if (this.viewer) return this.viewer;
    const source = this.sessionHost ?? this.attachment?.host;
    if (source !== undefined && this.epoch != null) return { sid: this.n.id, source, epoch: this.epoch };
  }
  private promptBody(): PromptBody {
    return { text: this.editor?.buf.text ?? this.L.ta.value, source: this.promptSource };
  }
  hasPromptDraft() { return this.presented && !!(this.draftTarget ?? this.promptTarget()) && hasPrompt(this.promptBody()); }
  hasPromptEntries() { return this.incarnationActions && this.presented && this.outbox.length > 0; }
  composePrompt() {
    if (!this.presented) return;
    if (frPromptAvailable()) this.editPrompt();
    else this.L.ta.focus();
  }
  private replacePromptEntry(old: PromptEntry, next?: PromptEntry) {
    const i = this.outbox.indexOf(old);
    if (i < 0) return;
    this.outbox = this.outbox.toSpliced(i, 1, ...(next ? [next] : []));
    this.schedule();
  }
  private storeComposer(target: PromptTarget, state: 'draft' | 'queued') {
    const body = this.promptBody();
    if (!hasPrompt(body)) return;
    this.finishPrompt(false, false);
    this.outbox = [...this.outbox, promptEntry(body, target, state)];
    this.L.ta.value = ''; this.promptSource = this.draftTarget = undefined; this.draftEdited();
  }
  private retireComposer() {
    this.interruptPromptQueue();
    this.retiredDraft = this.composerDraft();
    this.finishPrompt(false, false);
    this.promptPreview?.remove(); this.promptPreview = undefined;
    this.outboxRoot?.remove(); this.outboxRoot = this.outboxPaint = undefined;
    this.outbox = []; this.L.ta.value = ''; this.promptSource = this.draftTarget = undefined; this.draftEdited();
  }
  keepPrompt() {
    const target = this.draftTarget ?? this.promptTarget();
    if (!this.incarnationActions || !target || !this.hasPromptDraft() || this.composerLocked) return;
    this.storeComposer(target, 'draft'); this.L.ta.focus();
  }
  recallPrompt(blocks: readonly JsonValue[]) {
    if (!this.incarnationActions) return;
    const target = this.promptTarget(), source = recallPromptSource(blocks);
    if (!this.presented || !target || !source || this.composerLocked) return;
    this.storeComposer(this.draftTarget ?? target, 'draft');
    this.restoreComposer({ text: source.text, source, target });
    this.schedule(); this.L.ta.focus();
  }
  previewPrompt(entry?: PromptEntry) {
    const target = entry?.target ?? this.draftTarget ?? this.promptTarget(), body = entry?.body ?? this.promptBody();
    if (!this.presented || !target || !hasPrompt(body) || entry && (!this.incarnationActions || !this.outbox.includes(entry))) return;
    this.promptPreview?.remove();
    this.promptPreview = showPromptPreview($('.ag-transcript', this.L.body)!, body, target, () => {
      this.promptPreview = undefined;
      if (this.outboxRoot) $('.ag-editor-head button', this.outboxRoot)?.focus();
      else if (this.editor) this.editor.frame.focus();
      else this.L.ta.focus();
    });
  }
  openPrompts() {
    if (!this.hasPromptEntries()) return;
    if (!this.outboxRoot) {
      const root = this.outboxRoot = el('div', 'ag-editor ag-prompt-outbox');
      root.setAttribute('role', 'region'); root.setAttribute('aria-label', 'Local agent prompts');
      const close = promptButton('Close drafts', () => {
        root.remove(); this.outboxRoot = undefined; this.outboxPaint = undefined;
        $('.ag-prompt-open', this.L.body)?.focus();
      });
      const resume = promptButton('Resume queue', () => { void runCommand('wb-agent-prompt-resume-queue', this.commandTarget); }, 'ag-prompt-resume');
      const pause = promptButton('Pause queue', () => { void runCommand('wb-agent-prompt-pause-queue', this.commandTarget); }, 'ag-prompt-pause');
      const head = el('div', 'ag-editor-head'); head.append(el('span', '', 'Local drafts and queue'), resume, pause, close);
      root.append(head, el('div', 'ag-log')); $('.ag-transcript', this.L.body)!.append(root);
    }
    this.paintPromptControls();
    $('.ag-editor-head button:not([hidden])', this.outboxRoot)?.focus();
  }
  private paintPromptControls() {
    const body = this.L.body, hasDraft = this.hasPromptDraft();
    $('.ag-incarnation-notice', body)!.hidden = this.incarnationActions;
    $('.ag-prompt-actions', body)!.hidden = !hasDraft && !this.outbox.length;
    $('.ag-prompt-preview-button', body)!.hidden = !hasDraft;
    $('.ag-prompt-keep', body)!.hidden = !this.incarnationActions || !hasDraft || this.composerLocked;
    const canQueue = this.canQueuePrompt();
    $<HTMLButtonElement>('.ag-prompt-queue', body)!.disabled = !canQueue;
    const editQueue = this.editor && $<HTMLButtonElement>('.ag-edit-queue', this.editor.root);
    if (editQueue) editQueue.disabled = !canQueue;
    $('.ag-prompt-open', body)!.hidden = !this.hasPromptEntries();
    const root = this.outboxRoot;
    if (!root) return;
    root.hidden = !this.incarnationActions;
    if (root.hidden) return;
    $('.ag-prompt-resume', root)!.hidden = !this.canResumePrompts() || this.promptQueueArmed;
    $('.ag-prompt-pause', root)!.hidden = !this.promptQueueArmed;
    const target = this.promptTarget();
    if (this.outboxPaint === this.outbox && this.outboxEpoch === target?.epoch) return;
    this.outboxPaint = this.outbox; this.outboxEpoch = target?.epoch;
    const rows = this.outbox.map(entry => {
      const row = el('div', 'ag-prompt-entry'), actions = el('div', 'ag-row');
      const state = entry.state === 'pending' ? 'Awaiting confirmation' : entry.state === 'uncertain' ? 'Possibly sent · will not resend'
        : entry.state === 'queued' ? 'Queued' : 'Draft';
      const destination = el('div'); destination.append(isolatedText(promptTargetLabel(entry.target)));
      row.append(el('b', '', state), destination, el('div', 'ag-msg', entry.body.text.slice(0, 100) || '(resource prompt)'));
      if (entry.reason) row.append(el('div', '', entry.reason));
      if (samePromptTarget(target, entry.target) && (entry.state === 'draft' || entry.state === 'queued'))
        actions.append(promptButton('Open draft', () => {
          if (!this.hasPromptEntries() || this.outboxRoot !== root || this.composerLocked || !this.outbox.includes(entry) || !samePromptTarget(entry.target, this.promptTarget())) return;
          this.pausePromptQueue(); this.storeComposer(this.draftTarget ?? entry.target, 'draft'); this.replacePromptEntry(entry);
          this.restoreComposer({ ...entry.body, target: entry.target });
          root.remove(); this.outboxRoot = undefined; this.outboxPaint = undefined;
          this.schedule(); this.L.ta.focus();
        }));
      actions.append(promptButton('Preview draft', () => this.previewPrompt(entry)));
      if (entry.state !== 'pending') actions.append(promptButton('Remove draft', () => {
        if (this.presented) this.replacePromptEntry(entry);
      }));
      row.append(actions); return row;
    });
    $('.ag-log', root)!.replaceChildren(...(rows.length ? rows : [el('p', '', 'No retained drafts or queued prompts.')]));
  }
  private nextQueuedPrompt() {
    const target = this.promptTarget();
    return this.outbox.find(p => p.state === 'queued' && samePromptTarget(p.target, target));
  }
  get promptQueueArmed() { return this.queueNavigation !== undefined; }
  canResumePrompts() { return this.incarnationActions && this.presented && !this.dead && !this.restarting && !this.sum?.fault && this.replayed && !!this.nextQueuedPrompt(); }
  canQueuePrompt() {
    return this.incarnationActions && this.hasPromptDraft() && !this.submission && !this.dead && !this.restarting && !this.#ending && !this.#exited && !this.sum?.fault &&
      samePromptTarget(this.draftTarget ?? this.promptTarget(), this.promptTarget());
  }
  queuePrompt() {
    const target = this.promptTarget();
    if (!target || !this.canQueuePrompt()) return;
    const arm = !this.outbox.some(p => p.state !== 'draft' && samePromptTarget(p.target, target));
    this.storeComposer(target, 'queued');
    if (arm && this.canResumePrompts()) this.resumePromptQueue();
    this.L.ta.focus();
  }
  resumePromptQueue() {
    if (!this.canResumePrompts()) return;
    this.queueNavigation = viewNavigation; this.schedule();
    if (!this.queueVisibility) {
      this.queueVisibility = new AbortController();
      document.addEventListener('visibilitychange', () => { if (document.hidden) this.pausePromptQueue(); },
        { signal: this.queueVisibility.signal });
    }
  }
  pausePromptQueue() {
    if (!this.promptQueueArmed) return;
    this.queueNavigation = undefined; this.schedule();
    this.queueVisibility?.abort(); this.queueVisibility = undefined;
  }
  private interruptPromptQueue() {
    this.pausePromptQueue();
    const pending = this.outbox.find(p => p.state === 'pending');
    if (pending) this.replacePromptEntry(pending, { ...pending, state: 'uncertain' });
  }
  private advancePromptQueue() {
    if (!this.promptQueueArmed) return;
    const next = this.nextQueuedPrompt();
    if (!this.incarnationActions || this.queueNavigation !== viewNavigation || document.hidden || !this.presented || this.dead || this.restarting || this.sum?.fault) {
      this.pausePromptQueue(); return;
    }
    if (!next) {
      if (!this.outbox.some(p => p.state === 'pending')) this.pausePromptQueue();
      return;
    }
    // An echo precedes dispatch; require the following terminal event and an idle
    // summary at the same journal head before submitting a different prompt.
    if (this.queueTurn || this.submission || !this.promptable() || this.seq !== this.sum?.acp?.headSeq) return;
    try { this.sendPrompt(promptBlocks(next.body), next.target, next.id); }
    catch (e) { this.pausePromptQueue(); toast(e.message); return; }
    this.replacePromptEntry(next, { ...next, state: 'pending', reason: undefined });
  }
  editorAvailability() {
    const b = $('.ag-edit', this.L.body) as HTMLButtonElement | null; if (!b) return;
    b.hidden = !frPromptAvailable();
    b.disabled = this.parked || !!this.disposed || this.L.ta.disabled || this.composerLocked || !!this.editor;
  }
  mountTranscript(explicit = false) {
    if (this.transcript || this.disposed || this.parked || !viewCommands.ready) return;
    if (!explicit && (!this.agents || this.transcriptTried || !frPromptAvailable())) return;
    this.transcriptTried = true;
    if (this.editor || !explicit && (this.L.el.contains(document.activeElement) ||
        [...this.pending.values()].some(p => p.kind === 'elicitation' && p.request.mode !== 'url'))) return;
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
      reader = new AcpTranscript(this.n.id, buf, frame, this.agents && !this.L.viewerVisible);
    } catch (e) {
      this.destroyTranscript(buf, frame ?? Ed.E.frames.find(f => f.root === host) ?? null);
      console.warn('agent transcript: Edwin frame not loaded', e);
      return;
    }
    this.transcript = reader;
    ACP_READERS.set(buf, this);
    $('.ag-read', this.L.body)!.hidden = true;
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
    $('.ag-read', this.L.body)!.hidden = false;
    this.changed = new Set(this.items);
  }
  editPrompt() {
    if (!this.presented) return;
    if (this.editor) { this.editor.frame.focus(); return; }
    if (!frPromptAvailable() || this.L.ta.disabled || this.composerLocked) return;
    const Ed = FR.Ed!, L = FR.L!, root = el('div', 'ag-editor'), head = el('div', 'ag-editor-head'), host = el('div', 'ag-editor-host');
    this.promptPreview?.remove(); this.promptPreview = undefined;
    const finish = (name: 'wb-agent-prompt-send' | 'wb-agent-prompt-back') => {
      const editor = this.editor;
      if (!this.parked && editor?.root === root) Ed.withFrame(editor.frame, () => runCommand(name));
    };
    const send = promptButton('Send', () => finish('wb-agent-prompt-send')), back = promptButton('Back', () => finish('wb-agent-prompt-back'));
    head.append(el('span', '', 'Prompt · local, unsaved'),
      promptButton('Preview prompt', () => { if (this.editor?.root === root) void runCommand('wb-agent-prompt-preview', this.commandTarget); }),
      promptButton('Queue prompt', () => { if (this.editor?.root === root) void runCommand('wb-agent-prompt-queue', this.commandTarget); }, 'ag-edit-queue'), send, back);
    root.append(head, host);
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
      const version = buf?.ver;
      try { frame?.destroy(); } finally {
        try { if (buf) { ACP_DRAFTS.delete(buf); frRetireDraftBuffer(buf, version!); } }
        finally { root.remove(); }
      }
      toast('Prompt editor: ' + (e?.message || e));
    }
  }
  finishPrompt(send: boolean, focus = true) {
    const ed = this.editor; if (!ed || (send || focus) && !this.presented) return;
    // Send/Back defers destruction until Edwin has finished its command.
    // Hand the keyboard back only if the closing editor still owns it.
    const returnFocus = focus && ed.root.contains(document.activeElement);
    this.editor = null; ACP_DRAFTS.delete(ed.buf);
    const text = ed.buf.text, version = ed.buf.ver;
    if (text !== this.L.ta.value) this.draftEdited(true);
    this.L.ta.value = text; this.L.ta.readOnly = this.composerLocked;
    try { ed.frame.destroy(); } finally {
      try { frRetireDraftBuffer(ed.buf, version); } finally { ed.root.remove(); this.editorAvailability(); }
    }
    if (!this.disposed) { if (send) this.submit(); if (returnFocus) this.L.ta.focus(); this.schedule(); }
  }
  private restoreComposer(draft: AcpComposerDraft) {
    if (!samePromptTarget(draft.target, this.promptTarget())) return;
    this.L.ta.value = draft.text;
    this.promptSource = draft.source; this.draftTarget = draft.target;
    if (draft.outbox?.length) {
      this.outbox = this.outbox.length ? [...this.outbox, ...draft.outbox.filter(next => !this.outbox.some(entry => next.id === entry.id))] : draft.outbox;
    }
    if (draft.submissionId) this.submission = { id: draft.submissionId, text: draft.text, source: draft.source, target: draft.target };
  }
  composerDraft(): AcpComposerDraft {
    if (this.retiredDraft) return this.retiredDraft;
    const body = this.promptBody(), submission = this.submission;
    const submissionId = submission?.text === body.text ? submission.id : undefined;
    const target = this.draftTarget ?? submission?.target ?? this.promptTarget();
    const outbox = this.outbox.map(p => p.state === 'pending' ? { ...p, state: 'uncertain' as const } : p);
    if (submission && !submissionId && target) outbox.push(
      promptEntry({ text: submission.text, source: submission.source }, submission.target ?? target, 'uncertain', submission.id));
    return { ...body, target, submissionId, outbox: outbox.length ? outbox : undefined };
  }
  draftEdited(retain = false) {
    const submission = this.submission, target = submission?.target ?? this.promptTarget();
    if (retain && submission && target) this.outbox = [...this.outbox,
      promptEntry({ text: submission.text, source: submission.source }, target, 'uncertain', submission.id)];
    this.submission = undefined; this.sending = false; this.schedule();
  }
  input(d: string) {   // duck typing: a trailing \r prompts (or throws); anything else drafts into the composer
    if (this.disposed || this.parked || this.composerLocked) return;
    if (!d.endsWith('\r')) { this.draftEdited(true); this.L.ta.value += d; return; }
    const target = this.promptTarget();
    if (!target) throw new Error(this.n.name + ' is not connected');
    this.submitBody({ text: d.slice(0, -1) }, target, true);
  }
  private echoed(text: string) {
    this.draftEdited();
    const editor = this.editor;
    if ((editor?.buf.text ?? this.L.ta.value) !== text) return;
    this.promptSource = this.draftTarget = undefined;
    this.L.ta.value = '';
    if (editor) { editor.buf.text = ''; editor.frame.setPoint(0); }
  }
  cancel(fromReader = false) {
    if (fromReader && !this.incarnationActions) return;
    const epoch = this.endEpoch();
    if (epoch !== undefined && this.sum?.acp?.activity === 'turn') this.send({ t: 'cancel', epoch: this.incarnationActions ? epoch : undefined });
  }
  setMode(modeId: string) {
    const epoch = this.endEpoch();
    if (epoch !== undefined && this.send({ t: 'set_mode', modeId, epoch: this.incarnationActions ? epoch : undefined }, { t: 'set_mode' })) this.modeWanted = modeId;
    else toast(this.n.name + ': not connected');
    this.schedule();
  }
  revive(fromReader = false) {
    if (fromReader && !this.incarnationActions) return;
    const epoch = this.connectedEpoch();
    if (!this.sum?.acp?.revivable || this.sum.alive || epoch === undefined) return;
    if (!this.send({ t: 'revive', epoch: this.incarnationActions ? epoch : undefined }, { t: 'revive' })) toast(this.n.name + ': not connected');
  }
  #currentAnswerRoute(): AcpAnswerRoute | undefined {
    const route = this.#answerRoute, s = SESS[this.n.id];
    if (route && route.ws === this.ws && route.epoch === this.epoch && this.replayed && this.opened &&
        this.connectedEpoch() === route.epoch && this.sum?.alive && !this.sum.fault && !this.#exited && !this.#ending &&
        (!s || s.kind === 'acp' && s.host === route.host && s.alive && !s.fault)) return route;
  }
  #requestRoute(req: number, p: AcpPending, panel: HTMLElement): AcpAnswerRoute | undefined {
    const route = this.#currentAnswerRoute();
    const source = this.#requestSources.get(p);
    if (route && !p.sent && this.pending.get(req) === p && this.panels.get(req) === panel &&
        source?.route === route && source.process === this.processVersion) return route;
  }
  #answer(m: Extract<AcpClientMsg, { t: 'permission' | 'elicitation' }>, req: number, p: AcpPending) {
    if (!this.#send(m, { t: m.t, req, pending: p })) return false;
    p.sent = true; this.schedule(); return true;
  }
  #holdActionLayout(e: PointerEvent) {
    this.#actionPointer?.abort();
    const hold = this.#actionPointer = new AbortController();
    const release = (end: Event) => {
      if (end instanceof PointerEvent && end.pointerId !== e.pointerId) return;
      hold.abort(); this.#actionPointer = undefined; this.schedule();
    };
    const options = { capture: true, signal: hold.signal };
    document.addEventListener('pointerup', release, options);
    document.addEventListener('pointercancel', release, options);
    document.addEventListener('pointerover', end => { if (!end.buttons) release(end); }, options);
    window.addEventListener('blur', release, options);
  }
  matchesReaderJournal(epoch: number | null, host: string | undefined) {
    return !this.cleared && this.epoch === epoch && this.sessionHost === host;
  }
  removalAttachment(): BoardSessionAttachment | null {
    if (this.attachment !== undefined) return this.attachment;
    return this.epoch != null && typeof this.sessionHost === 'string' ? { epoch: this.epoch, host: this.sessionHost } : null;
  }
  private processSerial = 0;
  private journalProcess?: string;
  private processBoundary(journalProcess?: string) {
    this.processSerial++; // invalidate live authority, even when a reset replays the same spawn
    this.journalProcess = journalProcess;
    this.byMsg.clear(); this.byTool.clear();
  }
  get processVersion(): number { return this.processSerial; }
  private connectedEpoch(): number | undefined {
    const s = SESS[this.n.id], ep = this.epoch;
    if (ep != null && !this.disposed && !this.gone && !this.missing && !this.parked && !this.restarting &&
      this.helloSeen && this.ws?.readyState === 1 && (!s || s.kind === 'acp' && s.createdAt === ep && s.host === this.sessionHost &&
        this.matchesAttachment(s)) && this.matchesViewer(s)) return ep;
  }
  endEpoch(): number | undefined { return this.sum?.alive && !this.#exited && !this.#ending ? this.connectedEpoch() : undefined; }
  // Start new session: forget this one, wait for the close 1000, then spawn.
  restart() {
    if (this.agents || this.attachment !== undefined || this.restarting || this.disposed) return;
    if (this.gone || this.missing) return this.#renew();
    this.#confirmKill(true);
  }
  end(current?: () => boolean): boolean { return this.#confirmKill(false, current); }
  #confirmKill(forget: boolean, current?: () => boolean): boolean {
    const mounted = () => this.L.backend === this && (this.agents
      ? this.L.viewerVisible ? !this.parked : VIEW === 'agents' && live.$agents === this.L
      : VIEW === 'canvas' && live[this.n.id] === this.L && S.nodes[this.n.id] === this.n) && (!current || current());
    const targetEpoch = () => forget ? this.connectedEpoch() : this.endEpoch();
    const epoch = targetEpoch(), process = this.processVersion, navigation = viewNavigation, alive = !!this.sum?.alive, ws = this.ws;
    if (epoch === undefined || !this.replayed || this.#ending || !mounted()) {
      toast(forget ? this.n.name + ': not connected; reconnect first' : 'No live session.'); return false;
    }
    return nativeConfirm(forget ? {
      title: 'Start a new session?', confirm: 'Start new session',
      message: this.n.name + (alive ? ' · this ends the current process and starts a new session.' : ' · this replaces the previous session and transcript.'),
    } : { title: 'Kill session?', confirm: 'Kill session', message: this.n.name + ' · this ends the running process.' }, () => {
      if (!mounted() || navigation !== viewNavigation || this.ws !== ws || epoch !== targetEpoch() ||
          this.processVersion !== process || !!this.sum?.alive !== alive || !this.replayed || this.#ending)
        return toast(forget ? 'The session changed. Request a new session again.' : 'The session changed. Request termination again.');
      if (!this.#send({ t: 'kill', forget, epoch }, { t: forget ? 'kill' : 'end' })) return;
      if (forget) { this.restarting = true; this.ended = epoch; } else this.#ending = true;
      this.interruptPromptQueue(); this.schedule();
    });
  }
  #renew() {
    const old = this.ws; this.ws = null; try { old?.close(); } catch {}
    this.retireComposer();
    this.retiredDraft = undefined; this.epoch = null; this.sessionHost = undefined;
    this.restarting = false; this.missing = false; this.gone = false; this.failed = null; this.sum = null; this.session = {};
    this.clear(); this.spawn = true; this.tries = 0; this.connect();
  }
  // Closing a card or session viewer only detaches its socket.
  dispose() {
    this.disposed = true;
    this.#actionPointer?.abort();
    this.promptPreview?.remove(); this.outboxRoot?.remove();
    this.pausePromptQueue();
    try { this.ws?.close(); } catch {}
    ACP_COMPOSERS.delete(this.commandTarget); clearTimeout(this.timer); WAKE.delete(this); cancelAnimationFrame(this.raf!);
    try { this.finishPrompt(false, false); } finally {
      const reader = this.transcript;
      if (reader) { this.transcript = null; this.destroyTranscript(reader.buf, reader.frame); reader.frame.root.remove(); }
    }
  }
  reveal() {
    if (this.disposed || this.parked) return;
    const listed = SESS[this.n.id];
    if (listed ? !this.matchesEndpoint(listed) : this.agents) return this.goneElsewhere();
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
    this.processBoundary();
    this.diffHistory.clear();
    this.items = []; this.changed.clear(); this.pending.clear(); this.waiting.clear();
    this.unheld.clear(); this.statusItem = undefined;
    for (const P of this.panels.values()) P.remove();
    this.panels.clear();
    this.seq = 0; this.cleared = true; this.#authSeq = undefined; this.modeSeen = undefined;
  }
  add<T extends AcpItemSeed>(seed: T, seq = this.seq): T & { seq: number } {
    const it = Object.assign(seed, { seq, journalProcess: this.journalProcess }); this.items.push(it); this.changed.add(it); return it;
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
        this.add({ k: 'user', text, closed: true, promptBlocks: blocks, journalKey: this.agents
          ? 'prompt:' + ev.seq + ':' + ev.ts + ':' + (blocks.length === 1 ? acpJournalBlock(blocks[0]) : JSON.stringify(blocks)) : undefined });
        const submission = this.submission;
        if (this.replayed) this.queueTurn = true;
        if (ev.submissionId) {
          const entry = this.outbox.find(p => p.id === ev.submissionId && samePromptTarget(p.target, this.promptTarget()) &&
            (p.state === 'pending' || p.state === 'uncertain'));
          if (entry) this.replacePromptEntry(entry);
        }
        if (submission && ev.submissionId === submission.id &&
            (!submission.target || samePromptTarget(submission.target, this.promptTarget()))) this.echoed(submission.text);
        break;
      }
      case 'update': this.update(ev.update || {}, from, ev.ts, ev.sessionId); break;
      case 'turn_end': this.queueTurn = false; this.add(ev.stopReason === 'end_turn' ? { k: 'sep' } : { k: 'note', text: 'stopped: ' + vtext(ev.stopReason) }); break;
      case 'turn_error': this.queueTurn = false; this.add({ k: 'note', cls: 'err', text: 'turn failed: ' + vtext(ev.message) }); break;
      case 'setup_error':
        this.add({ k: 'note', cls: 'err', text: (ev.code === 'revive_failed' ? 'could not revive: ' : 'setup failed: ') + vtext(ev.message) });
        break;
      case 'permission': {
        const toolCall = ev.toolCall && typeof ev.toolCall === 'object' ? ev.toolCall : {};
        if (toolCall.toolCallId != null) this.tool(toolCall, ev.ts);
        this.holdRequest(ev.seq, { kind: 'permission', toolCall, options: Array.isArray(ev.options) ? ev.options : [] }, acpRequestText(toolCall.title));
        break;
      }
      case 'permission_resolved': {
        const req = Number(ev.req), p = this.pending.get(req) ?? this.unheld.get(req), o = ev.outcome as JsonObject | null;
        const opt = p?.options?.find(x => x?.optionId === o?.optionId), by = ev.by && ev.by !== 'user' ? ' (by ' + acpRequestText(ev.by) + ')' : '';
        const verb = opt?.kind === 'allow_once' || opt?.kind === 'allow_always' ? 'allowed'
          : opt?.kind === 'reject_once' || opt?.kind === 'reject_always' ? 'rejected' : 'answered';
        this.resolveRequest(req, 'Permission', p, o?.outcome === 'selected' ? verb + ': ' + acpRequestText(opt?.name || o.optionId) + by : 'permission cancelled' + by);
        break;
      }
      case 'elicitation': {
        const request = ev.request && typeof ev.request === 'object' ? ev.request : {};
        this.holdRequest(ev.seq, { kind: 'elicitation', request }, acpRequestText(request.message)); break;
      }
      case 'elicitation_resolved': {
        const req = Number(ev.req), p = this.pending.get(req) ?? this.unheld.get(req), q = p?.request, r = ev.response as JsonObject | null;
        const by = ev.by && ev.by !== 'user' ? ' (by ' + acpRequestText(ev.by) + ')' : '';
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
      case 'spawn':
        this.processBoundary(`spawn:${ev.seq}:${ev.ts}:${ev.pid}`);
        this.add({ k: 'note', text: ev.via === 'revive' ? 'agent restarted to revive the session' : 'agent started' }); break;
      case 'session': {
        const mode = (ev.modes as JsonObject | null)?.currentModeId;
        this.session.configOptions = ev.configOptions;
        this.modeSeen = typeof mode === 'string' ? mode : undefined;
        this.syncStatus();
        this.add({ k: 'note', text: ev.via === 'load' ? 'resumed via load' : ev.via === 'resume' ? 'resumed' : ev.via === 'fork' ? 'forked: it knows the conversation up to the chosen point, which is not repeated here' : 'session ready' }); break;
      }
      case 'authenticate': this.add({ k: 'note', text: 'authenticating…' }); break;
      case 'mode':
        this.modeSeen = vtext(ev.modeId);
        if (this.agents) this.syncStatus();
        else this.add({ k: 'note', text: 'mode: ' + vtext((this.session.modes?.availableModes || []).find(x => x?.id === ev.modeId)?.name || ev.modeId) });
        break;
      case 'config': this.session.configOptions = ev.configOptions; this.syncStatus(); break;
      case 'notice': this.add({ k: 'note', cls: ev.level === 'error' ? 'err' : ev.level === 'warn' ? 'warn' : '', text: vtext(ev.text) }); break;
      case 'exit':
        this.processBoundary(`exit:${ev.seq}:${ev.ts}`);
        this.add({ k: 'note', text: 'agent exited' + (ev.reason ? ' (' + vtext(ev.reason) + ')' : '') }); break;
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
      if (!acpTextBlock(u.content)) {
        const bounds = it.nonText ??= [], at = it.text.length;
        if (bounds.at(-1) === at) bounds[bounds.length - 1] += text.length;
        else bounds.push(at, at + text.length);
      }
      it.text += text; this.changed.add(it);
      return;
    }
    if (u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update') this.tool(u, ts);
    else if (u.sessionUpdate === 'plan') { this.session.plan = { entries: Array.isArray(u.entries) ? u.entries : [] }; this.syncStatus(); }
    else if (u.sessionUpdate === 'current_mode_update') { this.modeSeen = vtext(u.currentModeId); this.syncStatus(); }
    else if (u.sessionUpdate === 'config_option_update') { this.session.configOptions = u.configOptions; this.syncStatus(); }
  }
  tool(u: JsonObject, ts: number) {   // ACP replaces content; review retains the actual diff revisions separately.
    const id = u.toolCallId;
    if (typeof id !== 'string' || !id) return;
    let it = this.byTool.get(id);
    if (!it) {
      it = this.add({ k: 'tool', id, ts, epoch: this.epoch, process: this.processVersion, status: 'pending' });
      this.byTool.set(id, it);
    }
    const prevContent = it.content, prevLocations = it.locations;
    for (const f of ['title', 'kind', 'status'] as const) if (u[f] != null) it[f] = u[f];
    for (const f of ['content', 'locations', 'rawInput', 'rawOutput'] as const) if (u[f] != null && it[f] !== u[f]) {
      it[f] = u[f]; it.bodyVersion = (it.bodyVersion ?? 0) + 1;
    }
    this.diffHistory.record(it, this.seq, prevContent, prevLocations);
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
        reader.render(this.changed, !!this.cleared, this.epoch, !!this.replayed, this.sessionHost);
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
    if (this.transcript && this.agents) { box.hidden = true; this.planKey = undefined; return; }
    const es = acpPlanEntries(this.session), key = JSON.stringify(es);
    if (key === this.planKey) return; this.planKey = key;
    box.hidden = !es.length;
    let d = box.firstChild as HTMLDetailsElement | null; if (!d) { d = el('details'); d.open = true; box.append(d); }
    const st = (e: JsonObject | null) => Object.hasOwn(PLAN_GLYPH, vtext(e?.status)) ? vtext(e?.status) : 'pending';
    d.replaceChildren(el('summary', '', 'Plan ' + es.filter(e => e?.status === 'completed').length + '/' + es.length), ...es.map(e => el('div', 'pe ' + st(e), PLAN_GLYPH[st(e)] + ' ' + vtext(e?.content))));
  }
  renderPending() {
    const box = $('.ag-pend', this.L.body)!, sp = this.stateSpec(), key = sp ? sp.key : '';
    const state = $('.ag-state', box)!;
    if (key !== this.stateKey && !this.#actionPointer) {
      this.stateKey = key; acpStatePanel(state, sp, this, m => this.#authButton(m, state, key));
    }
    for (const [req, panel] of this.panels) if (!this.pending.has(req)) { panel.remove(); this.panels.delete(req); }
    for (const [req, p] of this.pending) {
      let panel = this.panels.get(req);
      if (!panel) {
        // Do not move an old button between pointerdown and its native click.
        if (this.#actionPointer) continue;
        panel = p.kind === 'permission' ? this.permPanel(req, p) : this.elicitPanel(req, p);
        this.panels.set(req, panel); box.append(panel);
      }
      panel.classList.toggle('sent', !!p.sent);
      acpActionsAvailable(panel, !!this.#requestRoute(req, p, panel));
    }
    acpActionsAvailable(state, !!this.#currentAnswerRoute() && !this.#authSent && !!sp?.auth);
  }
  private inspectHeading() {
    if (!this.presented || $('dialog:modal')) return;
    let first: HTMLElement | null = null;
    for (const [req, panel] of this.panels) {
      const p = this.pending.get(req);
      if (!p || p.sent || !this.#requestSources.has(p)) continue;
      const heading = $('[data-request-heading]', panel);
      if (heading && panel.contains(document.activeElement)) return heading;
      first ??= heading;
    }
    return first ?? $('.ag-state:not([hidden]) [data-request-heading]', this.L.body);
  }
  get canFocusRequest(): boolean { return !!this.inspectHeading(); }
  focusRequest() { this.inspectHeading()?.focus(); }
  #authButton(m: JsonObject, panel: HTMLElement, stateKey: string): HTMLButtonElement {
    const id = m.id as string;
    return nativeAcpAction('Log in: ' + acpRequestText(m.name || id), 'go', panel, () => {
      const sp = this.stateSpec();
      if (this.presented && !this.#authSent && sp?.auth && sp.key === stateKey) return this.#currentAnswerRoute();
    }, ({ epoch }) => {
      if (this.#send({ t: 'authenticate', methodId: id, epoch: this.incarnationActions ? epoch : undefined }, { t: 'authenticate' })) {
        this.#authSent = true; this.schedule();
      }
    }, e => this.#holdActionLayout(e));
  }
  stateSpec(): AcpStateSpec | null {
    const s = this.sum, a = s?.acp, renew: AcpStateAct = ['Start new session', 'wb-agent-restart', 'go'];
    const restart = this.agents || this.attachment !== undefined ? {} : { hint: 'Start new session runs ' + agentLabel(this.n.agent) + ' in ' + (vtext(this.n.cwd) || '(no folder)') + '.', acts: [renew] };
    if (this.restarting || this.#ending && s?.alive && !this.#exited) return { key: 'ending', text: 'Ending the session…' };
    if (this.gone) return { key: 'gone', text: 'This session was ended elsewhere.', ...restart };
    if (this.missing) return { key: 'missing ' + this.failed, text: this.failed ? 'Could not open the session: ' + this.failed : this.attachment === null ? 'No confirmed session to reattach.' : this.agents ? 'No session found.' : 'No session for this card.', ...restart };
    if (this.failed) return { key: 'failed ' + this.failed, text: this.failed[0].toUpperCase() + this.failed.slice(1) + '.', acts: [['Reconnect', 'wb-agent-reconnect', 'go']] };
    if (!s) return null;
    if (s.fault) {
      const ended = !s.alive && !a?.revivable;   // F-A16, e.g. a quarantined load_failed session
      return { key: 'fault ' + ended + ' ' + s.fault.message, text: 'Fault: ' + vtext(s.fault.message), ...(ended ? restart : {}) };
    }
    if (!s.alive && !a?.revivable) return { key: 'ended', text: 'The session ended and cannot be revived.', ...restart };   // F-A16
    if (this.#authSeq !== undefined && s.alive && a?.activity === 'none') return {
      key: 'auth ' + this.#authSeq + ' ' + JSON.stringify(this.session.authMethods), auth: true,
      text: agentLabel(this.n.agent) + ' needs a login.', acts: restart.acts,
    };
    return null;
  }
  permPanel(req: number, p: AcpPermPending): HTMLElement {
    const tc = p.toolCall, d = requestPanel('ag-perm', req);
    const h = requestHeading('Permission', acpRequestText(tc.title) || 'tool call');
    if (tc.kind != null) h.append(el('span', 'kind', acpRequestText(tc.kind)));
    d.append(h);
    const { title, kind: type, locations, rawInput, content, rawOutput, ...extra } = tc;
    if (locations != null) d.append(requestBlock('Locations', locations));
    if (rawInput != null) d.append(requestBlock('Input', rawInput));
    for (const [i, c] of (Array.isArray(content) ? content : content == null ? [] : [content]).entries()) {
      if (c && typeof c === 'object' && !Array.isArray(c) && c.type === 'diff') {
        const { type, path, oldText, newText, ...meta } = c;
        const diff = el('div', 'ag-diff');
        diff.append(el('div', 'dp', 'Diff ' + (i + 1) + ': ' + acpRequestText(path)),
          requestBlock('Before', oldText ?? null), requestBlock('After', newText ?? null));
        if (Object.keys(meta).length) diff.append(requestBlock('Diff details', meta));
        d.append(diff);
      } else d.append(requestBlock('Content ' + (i + 1), c));
    }
    if (rawOutput != null) d.append(requestBlock('Output', rawOutput));
    if (Object.keys(extra).length) d.append(requestBlock('Tool call details', extra));
    const row = el('div', 'acts'), ids = new Map<string, number>();
    for (const o of p.options) if (typeof o?.optionId === 'string') ids.set(o.optionId, (ids.get(o.optionId) ?? 0) + 1);
    const button = (label: string, cls: string, optionId?: string) =>
      nativeAcpAction(label, cls, d, () => this.presented ? this.#requestRoute(req, p, d) : undefined, ({ epoch }) =>
        this.#answer({ t: 'permission', req, epoch, outcome: optionId === undefined
          ? { outcome: 'cancelled' } : { outcome: 'selected', optionId } }, req, p), e => this.#holdActionLayout(e));
    for (const o of p.options) {
      const kind = o?.kind, optionId = o?.optionId;
      const effect = typeof kind === 'string' && Object.hasOwn(PERMISSION_EFFECT, kind) ? PERMISSION_EFFECT[kind as keyof typeof PERMISSION_EFFECT] : undefined;
      const name = acpRequestText(o?.name || optionId), id = acpRequestText(optionId);
      const always = kind === 'allow_always' || kind === 'reject_always';
      const label = (effect || 'Unknown option type: ' + acpRequestText(kind)) + (name && name !== effect ? ' · Agent label: ' + name : '') +
        (always ? ' · remembered by ' + acpRequestText(agentLabel(this.n.agent)) : '');
      const valid = effect !== undefined && typeof optionId === 'string' && ids.get(optionId) === 1;
      const b = button(label, valid && (kind === 'allow_once' || kind === 'allow_always') ? 'go' : '', typeof optionId === 'string' ? optionId : undefined);
      b.dataset.kind = acpRequestText(kind);
      if (always) b.title = 'This asks the agent to remember the rule for future sessions on this server.';
      b.append(el('small', 'ag-option-id', 'Option ID: ' + (id || '(empty)') + (!valid ? ' · unavailable' : '')));
      if (!valid) acpActionValid(b, false);
      row.append(b);
    }
    row.append(button('Cancel request', ''));
    d.append(row); return d;
  }
  elicitPanel(req: number, p: AcpElicitPending): HTMLElement {
    const q = p.request, url = q.mode === 'url', d = requestPanel(url ? 'ag-url' : 'ag-form', req);
    const row = el('div', 'acts');
    const send = (epoch: number, response: JsonObject) => this.#answer({ t: 'elicitation', req, epoch, response }, req, p);
    const btn = (label: string, cls: string, approved: ({ epoch }: AcpAnswerRoute) => void) =>
      nativeAcpAction(label, cls, d, () => this.presented ? this.#requestRoute(req, p, d) : undefined, approved, e => this.#holdActionLayout(e));
    const decline = btn('Decline', '', ({ epoch }) => send(epoch, { action: 'decline' }));
    const cancel = btn('Cancel', '', ({ epoch }) => send(epoch, { action: 'cancel' }));
    d.append(requestHeading(url ? 'Open a URL' : 'Agent question'), el('div', 'msg', acpRequestText(q.message, true)));
    if (url) {   // F-A19: display the exact destination and its origin; never load it without native activation.
      const code = el('code', 'u'), raw = typeof q.url === 'string' ? q.url : '', u = acpHttpsUrl(raw);
      const open = btn(u ? 'Open ' + u.host : 'Open', 'go open', ({ epoch }) => {
        if (u && send(epoch, { action: 'accept' })) window.open(u.href, '_blank', 'noopener,noreferrer');
      });
      if (u) {
        code.append('https://', el('b', '', u.host), u.pathname + u.search + u.hash);
        if (raw !== u.href) d.append(el('div', 'hint', 'Requested URL: ' + acpRequestText(raw)));
        d.append(el('div', 'org', 'Origin: ' + u.origin));
        open.title = 'Opens this address in a new tab and sends acceptance to the agent';
      } else {
        code.textContent = acpRequestText(q.url);
        acpActionValid(open, false);
        d.append(el('div', 'warn', 'Only unambiguous HTTPS URLs without embedded credentials can be opened here.'));
      }
      d.append(code, row); row.append(open, decline, cancel); return d;
    }
    if ((q.mode === 'form' || q.mode == null) && q.requestedSchema && typeof q.requestedSchema === 'object' && !Array.isArray(q.requestedSchema)) {
      const f = elicitForm(q.requestedSchema), err = el('div', 'err');
      const accept = btn('Accept', 'go', ({ epoch }) => { const r = check(); if (r.ok) send(epoch, { action: 'accept', content: r.content }); });
      const check = () => { const r = f.check(); acpActionValid(accept, r.ok); err.textContent = r.ok ? '' : r.err; return r; };
      f.el.addEventListener('input', check); f.el.addEventListener('change', check);
      const schema = el('details');
      schema.append(el('summary', '', 'View requested fields and constraints'), requestBlock('Requested schema', q.requestedSchema));
      d.append(schema);
      d.append(f.el, err); row.append(accept); check();
    } else d.append(el('div', 'warn', 'This kind of question cannot be answered here (' + acpRequestText(q.mode ?? 'no form schema') + ').'));
    row.append(decline, cancel); d.append(row); return d;
  }
  paint() {
    this.advancePromptQueue();
    const L = this.L, s = this.sum, a = s?.acp, ta = L.ta, go = $('.ag-row .go', L.body) as HTMLButtonElement, sel = $('.ag-mode', L.body) as HTMLSelectElement;   // .ag-row: the state panel has a .go too
    const off = this.restarting || this.gone || this.missing || !s || !s.alive || a?.activity === 'setup';
    ta.disabled = off && this.attachment === undefined; ta.readOnly = this.composerLocked || !!this.editor; this.editorAvailability();
    ta.placeholder = (this.agents || this.attachment !== undefined) && (this.gone || this.missing || s && !s.alive) ? 'Session unavailable' : this.restarting ? 'Ending the session…' : this.gone || this.missing ? 'No session: Start new session, or ⑂ for a new card'
      : !s ? 'Connecting…' : !s.alive ? (a?.revivable ? 'Detached: ↻ revive to continue' : 'Ended: Start new session, or ⑂ for a new card')
      : a?.activity === 'setup' ? 'Starting…' : 'Message ' + agentLabel(this.n.agent) + ' (Enter sends, Shift+Enter is a new line)';
    const available = !off && this.promptable();
    go.disabled = !available || this.composerLocked || !!this.editor;
    go.textContent = this.sending ? 'Sending…' : 'Send';
    $('.ag-submission', L.body)!.hidden = this.sending || !this.submission;
    ($('.ag-retry', L.body) as HTMLButtonElement).disabled = !available;
    this.paintPromptControls();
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
function acpStatePanel(box: HTMLElement, sp: AcpStateSpec | null, b: AcpBackend, authenticate: (m: JsonObject) => HTMLButtonElement) {
  box.hidden = !sp; box.replaceChildren(); if (!sp) return;
  if (sp.auth) box.append(requestHeading('Authentication'));
  box.append(el('div', 'msg', acpRequestText(sp.text, true)));
  if (sp.auth) {
    const methods = Array.isArray(b.session.authMethods)
      ? b.session.authMethods.filter((m): m is JsonObject => !!m && typeof m === 'object' && !Array.isArray(m)) : [];
    for (const m of methods) {
      const label = acpRequestText(m.name || m.id), description = acpRequestText(m.description, true);
      if (!Object.hasOwn(m, 'type')) {
        const desc = el('div', 'hint', (description ? description + ' · ' : '') + 'Starts login on this agent session.');
        if (typeof m.id !== 'string' || !m.id || methods.some(other => other !== m && other.id === m.id)) {
          box.append(el('div', 'warn', (label || 'Login') + ': this method is unavailable.'), desc);
        } else box.append(authenticate(m), desc);
      } else box.append(el('div', 'hint', label + (description ? ': ' + description : '') + '. Log in from a shell card on this server, then Start new session.'));
    }
  }
  if (sp.hint) box.append(el('div', 'hint', acpRequestText(sp.hint)));
  if (sp.acts) {
    const row = el('div', 'acts');
    for (const [label, command, cls] of sp.acts) {
      const x = el('button', cls, label); x.type = 'button';
      x.onclick = () => runCommand(command, b.commandTarget); row.append(x);
    }
    box.append(row);
  }
}

function acpRequestText(value: unknown, multiline = false): string {
  return vtext(value).replace(/[\\\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, c =>
    c === '\\' ? '\\\\' : c === '\n' && multiline ? c : '\\u' + c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0'));
}
function requestBlock(label: string, value: JsonValue): HTMLElement {
  const d = el('div', 'ag-request-block');
  // JSON already escapes literal backslashes and C0; expose the other controls it leaves literal.
  const text = typeof value === 'string' ? acpRequestText(value, true) : JSON.stringify(value, null, 2).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu,
    c => c === '\n' ? c : '\\u' + c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0'));
  d.append(el('div', 'hint', label), el('pre', 'raw', text));
  return d;
}
function requestPanel(cls: string, req: number) {
  const p = el('section', cls); p.dataset.request = String(req); return p;
}
function requestHeading(label: string, title?: string) {
  const h = el('div', 'ph'); h.tabIndex = -1; h.dataset.requestHeading = '';
  h.append(el('b', '', label));
  if (title) h.append(el('span', 'tt', title));
  return h;
}
function acpHttpsUrl(raw: string): URL | undefined {
  if (!/^https:\/\//i.test(raw) || /[\\\s\p{Cc}\p{Cf}]/u.test(raw)) return;
  let url: URL; try { url = new URL(raw); } catch { return; }
  if (url.protocol === 'https:' && url.host && !url.username && !url.password) return url;
}
function acpActionValid(button: HTMLButtonElement, valid: boolean) {
  button.toggleAttribute('data-invalid', !valid);
  button.disabled = !valid || button.hasAttribute('data-unavailable');
}
function acpActionsAvailable(panel: HTMLElement, available: boolean) {
  for (const button of $$<HTMLButtonElement>('button[data-acp-action]', panel)) {
    button.toggleAttribute('data-unavailable', !available);
    button.disabled = !available || button.hasAttribute('data-invalid');
  }
}
function nativeAcpAction(label: string, cls: string, panel: HTMLElement, route: () => AcpAnswerRoute | undefined,
  approve: (current: AcpAnswerRoute) => void, holdLayout: (e: PointerEvent) => void): HTMLButtonElement {
  const button = el('button', cls, label); button.type = 'button'; button.dataset.acpAction = '';
  const visible = (keyboard: boolean) => {
    if (!panel.contains(button) || !button.checkVisibility({ visibilityProperty: true, opacityProperty: true }) ||
        button.closest('[inert]') || $('dialog:modal') || document.visibilityState !== 'visible' || !document.hasFocus()) return false;
    if (!keyboard) return true;   // the pointer event already hit the actual control
    // Focus can outlive scrolling or an overlay. A key must not answer a control the user cannot see.
    const r = button.getBoundingClientRect(), box = panel.parentElement!.getBoundingClientRect();
    const left = Math.max(0, r.left, box.left), right = Math.min(innerWidth, r.right, box.right);
    const top = Math.max(0, r.top, box.top), bottom = Math.min(innerHeight, r.bottom, box.bottom);
    return left < right && top < bottom && button.contains(document.elementFromPoint((left + right) / 2, (top + bottom) / 2));
  };
  let started: { route: AcpAnswerRoute; navigation: number; keyboard: boolean } | undefined;
  const begin = (keyboard: boolean) => {
    const r = !button.disabled && visible(keyboard) && route();
    started = r ? { route: r, navigation: viewNavigation, keyboard } : undefined;
  };
  button.onpointerdown = e => {
    if (!e.isTrusted || e.button !== 0 || !e.isPrimary) return;
    begin(false);
    if (started) { button.focus({ preventScroll: true }); holdLayout(e); }
  };
  button.onkeydown = e => {
    if (!e.isTrusted || e.key !== 'Enter' && e.key !== ' ' || e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return;
    if (e.repeat) { e.preventDefault(); return; }
    if (document.activeElement === button) begin(true);
  };
  button.onblur = button.onpointercancel = () => { started = undefined; };
  button.onclick = e => {
    const activation = started; started = undefined;
    if (!e.isTrusted || e.currentTarget !== button || !activation || activation.keyboard !== (e.detail === 0) ||
        activation.navigation !== viewNavigation || document.activeElement !== button || button.disabled || !visible(activation.keyboard)) return;
    const current = route();
    if (current && activation.route === current) approve(current);
  };
  return button;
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
    if (Array.isArray(p.enum)) return p.enum.map((v: JsonValue, i: number) => ({ v: vtext(v), t: acpRequestText(Array.isArray(p.enumNames) ? p.enumNames[i] ?? v : v) }));
    const alt = p.oneOf || p.anyOf;
    return Array.isArray(alt) && alt.length && alt.every(o => o && typeof o === 'object' && 'const' in o) ? alt.map(o => ({ v: vtext(o.const), t: acpRequestText(o.title ?? o.const) })) : null;
  };
  for (const [key, raw] of Object.entries(props)) {
    const p: any = raw && typeof raw === 'object' ? raw : {}, req = need.has(key), row = el('div', 'fld'), f: AcpFormField = { key, p, req };   // any: the property's JSON Schema from the agent
    row.dataset.key = key;
    row.append(el('span', 'lbl', acpRequestText(p.title || key) + (req ? ' *' : '')));
    const opts = p.type === 'string' ? choices(p) : null, items = p.type === 'array' && p.items && typeof p.items === 'object' ? choices(p.items) : null;
    if (opts) {
      const s = f.ctl = el('select'); if (!req) s.append(Object.assign(el('option', '', ''), { value: '' }));
      for (const o of opts) s.append(Object.assign(el('option', '', o.t), { value: o.v }));
      if (p.default != null) s.value = vtext(p.default);
      f.get = () => s.selectedIndex < (req ? 0 : 1) ? undefined : s.value;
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
    } else { f.ctl = el('span', 'warn', 'unsupported field (' + acpRequestText(p.type || 'no type') + ')'); f.get = () => undefined; f.bad = true; }
    row.append(f.ctl); if (p.description) row.append(el('span', 'hint', acpRequestText(p.description, true)));
    box.append(row); fields.push(f);
  }
  const check = (): AcpFormCheck => {
    for (const key of need) if (!Object.hasOwn(props, key)) {
      return { ok: false, err: acpRequestText(key) + ' is required but has no field definition' };
    }
    const content: JsonObject = Object.create(null);
    for (const { key, p, req, get, bad } of fields) {
      const v = get!(), name = acpRequestText(p.title || key);
      if (bad) { if (req) return { ok: false, err: name + ' cannot be filled in here' }; continue; }
      if (v === undefined) { if (req) return { ok: false, err: name + ' is required' }; continue; }
      if (typeof v === 'string') {
        if (p.minLength != null && v.length < p.minLength) return { ok: false, err: name + ': at least ' + p.minLength + ' characters' };
        if (p.maxLength != null && v.length > p.maxLength) return { ok: false, err: name + ': at most ' + p.maxLength + ' characters' };
        if (typeof p.pattern === 'string') return { ok: false, err: name + ' requires a pattern that cannot be checked here' };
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
  return b instanceof AcpBackend && b.presented ? b : undefined;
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
  register('wb-agent-reader-revive', 'Revive the session shown in the reader', b => b.revive(true), b => b.incarnationActions && !!b.sum?.acp?.revivable && !b.sum.alive);
  register('wb-agent-reconnect', 'Reconnect the agent viewer', b => b.reconnect(), b => !!b.failed);
  register('wb-agent-send', 'Send the agent prompt', b => b.submit(), b => b.promptable());
  register('wb-agent-read-transcript', 'Read the session journal in Edwin', b => {
    if (b.editor) return;
    b.mountTranscript(true);
    if (b.transcript) b.transcript.frame.focus();
    else toast('The transcript reader is unavailable.');
  }, b => !b.editor);
  viewCommands.bind('agent-composer', 'C-c t', 'wb-agent-read-transcript');
  register('wb-agent-edit-prompt', 'Edit the agent prompt in Edwin', b => {
    if (frPromptAvailable()) b.editPrompt();
    else passKey(); // with no draft editor available, keep the textarea’s native key
  }, frPromptAvailable);
  register('wb-agent-prompt-compose', 'Compose a local agent prompt', b => b.composePrompt());
  register('wb-agent-prompt-keep', 'Keep a local prompt draft without sending', b => b.keepPrompt(), b => b.hasPromptDraft());
  register('wb-agent-prompt-open', 'Open the agent prompt drafts and queue', b => b.openPrompts(), b => b.hasPromptEntries());
  register('wb-agent-prompt-preview', 'Preview the exact agent prompt blocks and destination', b => b.previewPrompt(), b => b.hasPromptDraft());
  register('wb-agent-prompt-queue', 'Queue this prompt for the active agent', b => b.queuePrompt(), b => b.canQueuePrompt());
  register('wb-agent-prompt-resume-queue', 'Resume the queued prompts for this agent', b => b.resumePromptQueue(), b => b.canResumePrompts());
  register('wb-agent-prompt-pause-queue', 'Pause the agent prompt queue', b => b.pausePromptQueue(), b => b.promptQueueArmed);
  for (const [key, name] of [
    ['a', 'wb-agent-prompt-compose'], ['k', 'wb-agent-prompt-keep'], ['l', 'wb-agent-prompt-open'],
    ['v', 'wb-agent-prompt-preview'], ['q', 'wb-agent-prompt-queue'],
    ['s', 'wb-agent-prompt-resume-queue'], ['p', 'wb-agent-prompt-pause-queue'],
  ] as const) {
    viewCommands.bind('agent-composer', `C-c q ${key}`, name);
    viewCommands.bind('agent-transcript-mode', `C-c q ${key}`, name);
  }
  viewCommands.bind('agent-prompt-mode', 'C-c C-p', 'wb-agent-prompt-preview');
  register('wb-agent-stop', 'Stop the agent’s current turn', b => b.cancel(), b => b.sum?.acp?.activity === 'turn');
  register('wb-agent-reader-stop', 'Stop the turn shown in the reader', b => b.cancel(true), b => b.incarnationActions && b.sum?.acp?.activity === 'turn');
  register('wb-agent-discard-draft', 'Discard the unconfirmed agent draft', b => b.discardSubmission(), b => b.canDiscardDraft);
  // Only Shift makes Enter a newline. Keep the existing modified-send aliases in Edwin too.
  for (const prefix of ['', 'C-', 'M-', 'C-M-']) {
    viewCommands.bind('agent-composer', `${prefix}RET`, 'wb-agent-send');
    viewCommands.bind('agent-composer', `${prefix}<super-ret>`, 'wb-agent-send');
  }
  viewCommands.bind('agent-composer', 'C-c C-e', 'wb-agent-edit-prompt');

  register('wb-agent-set-mode', 'Review the offered agent modes…', b => reviewAgentSetting(b, true), b => b.incarnationActions && acpModes(b.session).length > 1);
  register('wb-agent-config', 'Review the offered agent configuration…', b => reviewAgentSetting(b, false), b => b.incarnationActions && !!b.session.configOptions);
  for (const [key, name] of [
    ['C-c m', 'wb-agent-set-mode'], ['C-c o', 'wb-agent-config'], ['C-c k', 'wb-agent-reader-stop'], ['C-c v', 'wb-agent-reader-revive'],
  ] as const) viewCommands.bind('agent-transcript-mode', key, name);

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
    newAt('acp', { agent: a.name, cwd, w: 560, h: 520 });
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
  const base = acp ? { kind: 'acp' as const, agent: s.acp?.agent || '', cwd: s.cwd || '', sessionAttachment: { host: s.host, epoch: s.createdAt } }
    : { kind: 'term' as const, backend: 'pty' as const, env: {}, ...(s.cwd ? { cwd: s.cwd } : {}) };
  const n = addNode({ id: s.sid, name: (acp ? 'agent' : 'shell') + (nodeList().length + 1), ...base, ...freeSpot(c.x - w / 2, c.y - h / 2, w, h), w, h, adopted: true, _spawn: false });
  jumpNode(n);
}
export function mountAcp(n: AcpNode, L: LiveEntry, viewer?: SessionRef, takeViewerDraft?: () => AcpComposerDraft | undefined) {
  L.body!.innerHTML = '<div class="ag-plan" hidden></div><div class="ag-transcript"><div class="ag-log" aria-live="polite"></div></div><div class="ag-pend"><div class="ag-state" hidden></div></div>'
    + '<form class="ag-in"><textarea rows="2"></textarea>'
    + '<small class="ag-incarnation-notice" role="status">Draft recovery, prompt queues and reader controls for stop, settings and revive are disabled: this hub connection has not confirmed it can guard the selected session.</small>'
    + '<div class="ag-submission" hidden><span role="status">Previous submission is unconfirmed.</span>'
    + '<div class="ag-row"><button type="button" class="ag-retry">Send again — Earlier prompt may already have been delivered</button><button type="button" class="ag-discard">Discard draft</button></div></div>'
    + '<div class="ag-row"><select class="ag-mode" title="Agent mode" hidden></select>'
    + '<button type="button" class="ag-read" title="Read the session journal in Edwin">Read</button><button type="button" class="ag-edit" title="Edit prompt in Edwin" hidden>Edwin</button><button type="button" class="stop" hidden>Stop</button><button type="submit" class="go" disabled>Send</button></div></form>';
  L.logEl = $('.ag-log', L.body)!; L.ta = $('textarea', L.body) as HTMLTextAreaElement;
  const promptActions = el('div', 'ag-row ag-prompt-actions');
  promptActions.hidden = true;
  for (const [label, command, cls] of [
    ['Queue prompt', 'wb-agent-prompt-queue', 'ag-prompt-queue'],
    ['Preview prompt', 'wb-agent-prompt-preview', 'ag-prompt-preview-button'],
    ['Keep draft', 'wb-agent-prompt-keep', 'ag-prompt-keep'],
    ['Drafts and queue', 'wb-agent-prompt-open', 'ag-prompt-open'],
  ]) promptActions.append(promptButton(label, () => { void runCommand(command, b.commandTarget); }, cls));
  L.ta.after(promptActions);
  const b = L.backend = new AcpBackend(n, L as AcpLive, viewer, takeViewerDraft);
  if (L.viewerVisible) {
    const check = () => b.scheduleSeen();
    L.el!.addEventListener('focusin', check);
    L.logEl.addEventListener('scroll', check, { passive: true });
    L.ro = new ResizeObserver(check);
    L.ro.observe($('.ag-transcript', L.body)!);
  }
  // Retry must be explicit and reuse the exact held submission.
  $('.ag-retry', L.body)!.onclick = e => b.retrySubmission(e);
  $('.ag-discard', L.body)!.onclick = () => runCommand('wb-agent-discard-draft', b.commandTarget);
  $('.ag-in', L.body)!.addEventListener('submit', e => { e.preventDefault(); runCommand('wb-agent-send', b.commandTarget); });
  L.ta.addEventListener('input', () => { if (!b.parked && !L.ta!.readOnly) b.draftEdited(true); });
  $('.ag-edit', L.body)!.onclick = () => runCommand('wb-agent-edit-prompt', b.commandTarget);
  $('.ag-row .stop', L.body)!.onclick = () => runCommand('wb-agent-stop', b.commandTarget);
  $('.ag-read', L.body)!.onclick = () => runCommand('wb-agent-read-transcript', b.commandTarget);
  ($('.ag-mode', L.body) as HTMLSelectElement).onchange = e => {
    const select = e.target as HTMLSelectElement, proposed = select.value;
    select.value = b.mode();
    reviewAgentSetting(b, true, proposed);
  };
}
