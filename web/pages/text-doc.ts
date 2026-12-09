import { dirty } from '../board/persistence';
import { blockCardsChanged } from '../cards/artifact';
import { clamp } from '../core/dom';
import { FR, live, S } from '../core/state';
import { frAnchors, frBufOf, frDown, frEdit, type FrOp, type FrPageLive, frReplaceAll, frSnapRefresh, frWhenBuf,
  frWhenWritable } from './edwin';
import { scheduleCrossRefresh } from './links';
import { RO_FILE, roEdit, roSelection, roText } from './readonly';
import { ED } from '../views/editor';
import { pageText } from '../views/switch';

// ---- page text and positions: a TextDoc over the replica text (or a read-only page's) with the subset of the Text
// API the address code reads (lineAt, line, lines, length, sliceString, toString).
export class TextDoc implements BoardTextDoc {
  declare text: string; declare length: number; declare _s: number[] | null;
  constructor(text: string) { this.text = text; this.length = text.length; this._s = null; }
  get starts(): number[] { if (!this._s) { const s = [0]; let i = -1; while ((i = this.text.indexOf('\n', i + 1)) >= 0) s.push(i + 1); this._s = s; } return this._s; }
  get lines(): number { return this.starts.length; }
  line(k: number) { const s = this.starts, from = s[k - 1], to = k < s.length ? s[k] - 1 : this.length; return { number: k, from, to, text: this.text.slice(from, to), length: to - from }; }
  lineAt(pos: number) { const s = this.starts; pos = clamp(pos, 0, this.length); let lo = 0, hi = s.length - 1; while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (s[mid] <= pos) lo = mid; else hi = mid - 1; } return this.line(lo + 1); }
  sliceString(a: number, b?: number): string { return this.text.slice(a, b); }
  toString(): string { return this.text; }
}
// The page's state: {doc} over the replica, or over a read-only page's text (null while no text is at hand, and for a
// file page with no edwind, whose snap is only its first lines: no backlink or address is read from it).
export function pageState(n: BoardNode): PageViewState | null {
  const L = live[n.id]; if (!L || n.kind !== 'buffer') return null;
  if (!FR.on) {
    if (n.buf) return null;
    const t = roText(n); if (!L._doc || L._doc.doc.text !== t) L._doc = { ver: -1, doc: new TextDoc(t) };
    return { doc: L._doc.doc };
  }
  const b = frBufOf(n); if (!b) return null;
  if (!L._doc || L._doc.ver !== b.ver) L._doc = { ver: b.ver, doc: new TextDoc(b.text) };
  return { doc: L._doc.doc };
}
// The anchors of a page as {id, pos, label}: the shared markers, or a read-only page's own.
export function pageAnchors(n: PageNode): PageAnchor[] {
  if (!FR.on) return n.buf ? [] : (n.anchors || []).map(a => ({ id: a.id, pos: a.pos, label: a.label }));
  return n.buf ? frAnchors(n) : [];
}
// The cursor position of a page: the frame's point (else the replica's), or the start of what is selected in a read-only page.
export function pagePoint(n: BoardNode): number {
  const L = live[n.id] as FrPageLive | undefined; if (!L) return 0;
  if (!FR.on) { const r = n.kind === 'buffer' ? roSelection(n) : null; return r ? r[0] : 0; }
  return L.frame ? L.frame.point() : L.buf ? L.buf.pt : 0;
}
// One edit: one replica batch, or a change to a read-only page's text.
export function pageEdit(n: BoardNode, from: number, to: number, insert: string): boolean {
  if (!live[n.id] || n.kind !== 'buffer') return false;
  const t = pageText(n), op: FrOp = [from, t.slice(from, to), insert];
  if (!FR.on) return roEdit(n, [op]);
  return frEdit(frBufOf(n), [op]);
}
// Replace the whole text: a page still waiting for its file keeps the text on the node for the migration to write.
export async function pageSetText(n: PageNode, text: string): Promise<boolean> {
  if (!FR.on) return roEdit(n, [[0, roText(n), text]]);
  if (!n.buf) { n.text = text; dirty(); frSnapRefresh(n); if (ED.node === n && ED.pre) ED.pre.textContent = text; scheduleCrossRefresh(); blockCardsChanged(n); return true; }
  const b = await frWhenWritable(n); return b ? frReplaceAll(b, text) : false;
}
// Exposed for the UI suite and debugging: the page's text, and the live frames count and timing.
export function pageTextById(id: string): string { const n = S?.nodes[id] as PageNode | undefined; return n ? pageText(n) : ''; }
// The whole text of a page for an export or a publish: the replica is opened when it is closed (pageText would
// give the snapshot's first lines then); unmigrated and read-only pages answer at once.
export async function pageTextFull(n: PageNode): Promise<string> {
  if (!n.buf) return n.text || '';
  // an open replica holds the full text, offline edits too; frWhenBuf waits for edwind to come back: known down, give
  // up at once; still connecting, after 5 s
  const o = FR.on ? frBufOf(n) : null; if (o) return o.text;
  const down = frDown();
  const b = FR.on && !down ? await Promise.race([frWhenBuf(n), new Promise<null>(r => setTimeout(() => r(null), 5000))]) : null; if (b) return b.text;
  throw new Error(`${n.buf}: ${FR.on ? 'edwind is not connected' : RO_FILE}`);   // its snap holds only the first lines
}
// A page position under a point on screen: the frame's, or the read-only text's (null off the text).
export function pagePosAt(n: BoardNode, x: number, y: number): number | null {
  const L = live[n.id]; if (!L || n.kind !== 'buffer') return null;
  if (FR.on) { const f = L.frame as EdwinFrame | null | undefined; return f && FR.byFrame.has(f) ? f.posFromPoint(x, y) : null; }
  const t = L.snap?.firstChild; if (!t || n.buf) return null;
  const c = document.caretPositionFromPoint?.(x, y);
  if (c) return c.offsetNode === t ? c.offset : null;
  const r = document.caretRangeFromPoint?.(x, y); return r && r.startContainer === t ? r.startOffset : null;
}
