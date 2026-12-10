import type { AcpToolItem } from './agent';

export interface ToolLocation { path: string; line?: number; column?: number }
const positive = (v: JsonValue | undefined) => typeof v === 'number' && v > 0 && Number.isSafeInteger(v) ? v : undefined;
export function* toolLocations(value: JsonValue | undefined): Generator<ToolLocation> {
  if (!Array.isArray(value)) return;
  for (const raw of value) {
    const loc = raw as JsonObject | null;
    if (typeof loc?.path === 'string' && loc.path) yield { path: loc.path, line: positive(loc.line), column: positive(loc.column) };
  }
}

interface Diff { path: string; oldText?: string | null; newText?: string | null }
export interface AcpToolDiffVersion { readonly seq: number; readonly diff: Diff; readonly locations: readonly ToolLocation[]; readonly bytes: number }
function* diffs(content: JsonValue | undefined): Generator<Diff> {
  if (!Array.isArray(content)) return;
  for (const raw of content) {
    const d = raw as JsonObject | null;
    if (d?.type === 'diff' && typeof d.path === 'string' && d.path &&
        (d.oldText == null || typeof d.oldText === 'string') && (d.newText == null || typeof d.newText === 'string')) yield d as JsonObject & Diff;
  }
}
function equal<T>(a: Iterable<T>, b: Iterable<T>, same: (x: T, y: T) => boolean) {
  const other = b[Symbol.iterator]();
  for (const x of a) { const y = other.next(); if (y.done || !same(x, y.value)) return false; }
  return other.next().done;
}
const sameLocation = (a: ToolLocation, b: ToolLocation) => a.path === b.path && a.line === b.line && a.column === b.column;
const sameDiff = (a: Diff, b: Diff) => a.path === b.path && (a.oldText ?? null) === (b.oldText ?? null) && (a.newText ?? null) === (b.newText ?? null);
const MAX_VERSIONS = 64, MAX_BYTES = 2 * 1024 * 1024;

// One FIFO for the entire session, not a budget per tool. Count UTF-16 bytes of every
// retained string and charge fixed space for each record/location. The live journal's
// current content is independent of this extra review history.
export class AcpDiffHistory {
  private entries = new Map<AcpToolDiffVersion, AcpToolItem>();
  private bytes = 0;
  clear() { this.entries.clear(); this.bytes = 0; }
  record(tool: AcpToolItem, seq: number, prevContent: JsonValue | undefined, prevLocations: JsonValue | undefined) {
    const { content, locations } = tool;
    if (prevContent === content && prevLocations === locations) return;
    if (!Array.isArray(content)) return;
    const supplied = diffs(content);
    let next = supplied.next();
    if (next.done) return;
    // An identical multi-block update isn't another set of revisions; an A after B is.
    if ((prevContent === content || Array.isArray(prevContent) && equal(diffs(content), diffs(prevContent), sameDiff)) &&
        (prevLocations === locations || equal(toolLocations(locations), toolLocations(prevLocations), sameLocation))) return;
    const effective: ToolLocation[] = [];
    let locationBytes = 0;
    for (const l of toolLocations(locations)) {
      locationBytes += 32 + 2 * l.path.length;
      if (locationBytes > MAX_BYTES) break; // no diff with these locations can fit
      effective.push(l);
    }
    for (; !next.done; next = supplied.next()) {
      const d = next.value, previous = tool.diffs?.at(-1);
      if (previous && locationBytes <= MAX_BYTES && sameDiff(previous.diff, d) && equal(effective, previous.locations, sameLocation)) continue;
      const cost = locationBytes + 32 + 2 * (d.path.length + (d.oldText?.length ?? 0) + (d.newText?.length ?? 0));
      while (this.entries.size && (this.entries.size >= MAX_VERSIONS || this.bytes + cost > MAX_BYTES)) {
        const [old, owner] = this.entries.entries().next().value!;
        this.entries.delete(old); this.bytes -= old.bytes;
        owner.diffs!.shift(); owner.diffsEvicted = (owner.diffsEvicted ?? 0) + 1;
      }
      if (cost > MAX_BYTES) { tool.diffsEvicted = (tool.diffsEvicted ?? 0) + 1; continue; }
      // Do not retain arbitrary extra fields from the supplied blocks or locations.
      const version = { seq, diff: { path: d.path, oldText: d.oldText, newText: d.newText }, locations: effective, bytes: cost };
      (tool.diffs ??= []).push(version); this.entries.set(version, tool); this.bytes += cost;
    }
  }
}
