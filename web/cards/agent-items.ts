import { lineOps } from '../core/line-ops';

// The items of an agent transcript, their identity across replays and their texts. Nothing here touches the page.

/* Items keep the sequence of their first journal event, including across updates to their text. */
interface AcpItemBase { seq: number; journalProcess?: string; el?: HTMLElement }
interface AcpChunkStamp { through: number; ts: number; text: string }
interface AcpFirstChunk extends AcpChunkStamp { sessionId?: string; joined?: AcpChunkStamp }
export interface AcpChunkItem extends AcpItemBase {
  k: 'user' | 'asst' | 'thought'; text: string; mid?: string | null; closed?: boolean;
  journalKey?: string; first?: AcpFirstChunk; promptBlocks?: readonly JsonValue[];
  nonText?: number[]; // [from, to) pairs occupied by projected resource labels, media, etc.
}
export interface AcpNoteItem extends AcpItemBase { k: 'note'; text: string; cls?: string; host?: string; request?: 'Permission' | 'Elicitation' }
interface AcpSepItem extends AcpItemBase { k: 'sep' }
export interface AcpToolItem extends AcpItemBase {
  k: 'tool'; readonly id: string; readonly ts: number; readonly epoch: number | null; readonly process: number;
  status: JsonValue; title?: JsonValue; kind?: JsonValue; content?: JsonValue; locations?: JsonValue;
  rawInput?: JsonValue; rawOutput?: JsonValue; bodyVersion?: number; diffs?: AcpToolDiffVersion[]; diffsEvicted?: number;
}
export interface AcpStatusItem extends AcpItemBase { k: 'status'; plan: string; settings: string }
export type AcpItem = AcpChunkItem | AcpNoteItem | AcpSepItem | AcpToolItem | AcpStatusItem;
export type AcpItemSeed<T = AcpItem> = T extends AcpItem ? Omit<T, 'seq'> : never;
export interface ToolLocation { path: string; line?: number; column?: number }
export interface Diff { path: string; oldText?: string | null; newText?: string | null }
export interface AcpToolDiffVersion { readonly seq: number; readonly diff: Diff; readonly locations: readonly ToolLocation[]; readonly bytes: number }
/* A tool call's diff content (lineDiff) and one of its locations, as the agent sent them. */
export interface AcpDiffContent { type?: JsonValue; path?: JsonValue; oldText?: JsonValue; newText?: JsonValue }
interface AcpToolLocation { path?: JsonValue; line?: JsonValue }
export const vtext = (v: unknown): string => (v == null ? '' : typeof v === 'string' ? v : typeof v === 'object' ? JSON.stringify(v) : String(v));
export const blockText = (b: any): string => !b || typeof b !== 'object' ? '' : b.type === 'text' ? vtext(b.text) : b.type === 'image' ? '[image]' : b.type === 'audio' ? '[audio]'   // any: an ACP content block from the agent, read by duck typing
  : b.type === 'resource_link' ? vtext(b.name || b.uri) : b.type === 'resource' ? vtext(b.resource?.uri) : '';

export interface AcpIdentity { key: string; occurrence: string; process?: string }
// The Agents detail pane keeps its most recent 16 non-default sessions (including the mounted one).
// Panel readers keep their own folds on the mounted reader, never in the Agents cache.
export const ACP_FOLD_LIMIT = 16;
interface AcpChoice { identity: AcpIdentity; first?: AcpFirstChunk }
export type AcpOverrides = Map<string, AcpChoice>;
export const ACP_FOLD_CHOICES = new Map<string, { host: string; epoch: number; items: AcpOverrides }>();
export function acpIdentity(item: AcpItem): AcpIdentity {
  const key = item.k === 'tool' ? 'tool:' + item.id : ('journalKey' in item && item.journalKey) || item.k + ':' + item.seq;
  const occurrence = item.k === 'tool' ? `event:${item.seq}:${item.ts}:${key}` : key;
  const process = item.journalProcess;
  return { key: process ? process + ':' + key : occurrence, occurrence, process };
}
export function sameIdentity(a: AcpIdentity, b: AcpIdentity) {
  // A replay can omit spawn. In that case only the exact retained occurrence,
  // not a tool ID at a different journal position, can restore a choice or anchor.
  return a.process && b.process ? a.key === b.key : a.occurrence === b.occurrence;
}
// Preserve the wire content, not the projection (which renders every image as "[image]").
// For text, keep metadata before the text so that two differently coalesced runs can be compared.
export function acpTextBlock(block: JsonValue): block is JsonObject & { type: 'text'; text: string } {
  return !!block && typeof block === 'object' && !Array.isArray(block) && block.type === 'text' && typeof block.text === 'string';
}
export function acpJournalBlock(block: JsonValue): string {
  if (!acpTextBlock(block)) return 'j' + JSON.stringify(block);
  if (Object.keys(block).length === 2) return 't' + block.text;
  const { text, ...metadata } = block;
  return 'm' + JSON.stringify(metadata) + '\n' + text;
}
export function acpChoice(choices: AcpOverrides | undefined, id: AcpIdentity, item: AcpItem) {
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
export function rememberChoice(map: AcpOverrides, identity: AcpIdentity, first?: AcpFirstChunk) {
  const choice = { identity, first };
  map.set(identity.key, choice);
  if (identity.key !== identity.occurrence) map.set(identity.occurrence, choice);
}
export const ACP_PAINT_CHARS = 64 * 1024;
function acpReaderField(text: string): string {
  return text.replace(/\r\n|[\u0000-\u0008\u000b-\u001f\u007f\u2028\u2029]/g, c =>
    c === '\r\n' ? '\n' : c === '\x7f' ? '␡' : c === '\u2028' ? '\\u2028' : c === '\u2029' ? '\\u2029' : String.fromCharCode(0x2400 + c.charCodeAt(0)));
}
export const acpIndent = (text: string) => acpReaderField(text).replaceAll('\n', '\n  ');

export function acpToolLocations(locations: AcpToolItem['locations']) {
  const locs = Array.isArray(locations) ? locations as (AcpToolLocation | null)[] : [];
  return locs.length ? locs.map(l => vtext(l?.path) + (l?.line != null ? ':' + vtext(l.line) : '')).join('  ') : null;
}
export function acpToolText(item: JsonValue) {
  const c = item as JsonObject | null;
  return c?.type === 'terminal' ? '[terminal output not available]' : blockText(c?.content);
}

export function acpReaderText(it: Exclude<AcpItem, AcpToolItem>): string {
  if (it.k === 'user') return (it.closed ? 'Prompt: ' : 'User:\n  ') + acpIndent(it.text) + '\n';
  if (it.k === 'asst' || it.k === 'thought') return (it.k === 'asst' ? 'Assistant:' : 'Thinking:') + '\n  ' + acpIndent(it.text) + '\n';
  if (it.k === 'note') return (it.request ? it.request + ' #' + it.seq + ': ' : '· ') + acpIndent(it.text) + '\n';
  if (it.k === 'status') return (it.plan ? 'Plan: ' + acpIndent(it.plan) + '\n' : '') + (it.settings ? 'Settings: ' + acpIndent(it.settings) + '\n' : '');
  return '\n';   // normal turn end
}
export function acpToolHeader(it: AcpToolItem): string {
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
export function* acpToolBody(it: AcpToolItem): Generator<string, string> {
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
// A tool call's diff content (30 §1.2): 3 lines of context around each change.
export function acpDiff(d: AcpDiffContent, format?: (text: string) => string): { title: string; lines: [string, string][]; large?: string } {
  const path = vtext(d.path), oldT = d.oldText == null ? null : vtext(d.oldText), newT = vtext(d.newText), title = path + (oldT == null ? ' (new file)' : '');
  if ((oldT || '').length + newT.length > 200000) {
    const count = (text: string) => { let n = 1; for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) n++; return n; };
    return { title, lines: [['gap', 'diff too large: ' + path + ' (' + (oldT == null ? 0 : count(oldT)) + ' → ' + count(newT) + ' lines)']], large: newT };
  }
  const split = (text: string) => (format ? format(text) : text).split('\n');
  const ops = lineOps(oldT == null ? [] : split(oldT), split(newT));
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
