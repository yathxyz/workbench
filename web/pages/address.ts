import { stashed } from '../canvas/layout';
import { clamp, GRID } from '../core/dom';
import { frameList, live, nodeList } from '../core/state';
import { pageState } from './text-doc';

// ------------------------------------------------------------------ page anchors
// Anchors are document positions mapped through every edit, so they survive typing: edwind's shared markers on a page
// in a file (R9.12), the node's anchors on a read-only page. Labeled anchors render as chips; unlabeled ones hold ink
// and reference cards to their text. A board saved without positions that fit finds them again by quote.
export function relocate(doc: string, a: Pick<PageAnchor, 'pos' | 'quote' | 'prefix'>): number {
  if (a.quote) {
    for (const [needle, off] of [[(a.prefix || '') + a.quote, (a.prefix || '').length], [a.quote, 0]] as [string, number][]) {
      let best = -1, bd = Infinity, i = doc.indexOf(needle);
      while (i >= 0) { const p = i + off, d = Math.abs(p - (a.pos || 0)); if (d < bd) { bd = d; best = p; } i = doc.indexOf(needle, i + 1); }
      if (best >= 0) return best;
    }
  }
  return clamp(a.pos || 0, 0, doc.length);
}
// ------------------------------------------------------------------ addresses
export function colName(i: number): string { let s = ''; i++; while (i > 0) { const m = (i - 1) % 26; s = String.fromCharCode(65 + m) + s; i = Math.floor((i - 1) / 26); } return s; }
export function colIndex(s: string): number { let n = 0; for (const ch of s.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64); return n - 1; }
export function frameAt(x: number, y: number): FrameNode | null { return frameList().filter(f => !stashed(f) && x >= f.x && x <= f.x + f.w && y >= f.y && y <= f.y + f.h).sort((a, b) => a.w * a.h - b.w * b.h)[0] || null; }
export function canvasAddr(x: number, y: number): string {
  const f = frameAt(x, y);
  if (f) return `${f.name}/${colName(Math.floor((x - f.x) / GRID))}${Math.floor((y - f.y) / GRID) + 1}`;
  return `@${Math.round(x)},${Math.round(y)}`;
}
export function nodeAt(x: number, y: number): BoardNode | null {
  let best: BoardNode | null = null, bz = -1;
  for (const n of nodeList()) {
    if (!stashed(n) && x >= n.x && x <= n.x + n.w && y >= n.y && y <= n.y + n.h) { const z = +live[n.id]?.el.style.zIndex || 0; if (z >= bz) { bz = z; best = n; } }
  }
  return best;
}
// Buffer address: heading path + paragraph number + a short quote. Readable, sayable, survives line shifts.
interface BufAddr { name: string; path: string[]; para: number; quote: string }
type AddrDoc = Pick<BoardTextDoc, 'length' | 'lines' | 'line' | 'lineAt' | 'sliceString' | 'toString'>;
interface AddrState { doc: AddrDoc }   // pageState's {doc} over a TextDoc
export function bufferAddress(n: BoardNode, state: AddrState, pos: number): BufAddr {
  const doc = state.doc, ln = doc.lineAt(pos).number;
  let stack: { lvl: number; title: string }[] = [], para = 0, inPara = false, isHeading = false;
  for (let i = 1; i <= ln; i++) {
    const t = doc.line(i).text, m = t.match(/^(#{1,6})\s+(.*)$/);
    if (m) { const lvl = m[1].length; stack = stack.filter(s => s.lvl < lvl); stack.push({ lvl, title: m[2].trim() }); para = 0; inPara = false; isHeading = i === ln; continue; }
    isHeading = false;
    if (!t.trim()) { inPara = false; continue; }
    if (!inPara || /^\s*([-*+]|\d+\.)\s/.test(t)) { para++; inPara = true; }
  }
  const line = doc.lineAt(pos), off = pos - line.from;
  let start = off; while (start > 0 && /\S/.test(line.text[start - 1])) start--;
  let quote = line.text.slice(start).replace(/^[#>*\-\s]+/, '').split(/\s+/).slice(0, 3).join(' ').slice(0, 28).replace(/"/g, '');
  if (!line.text.trim()) quote = '';
  let h1s = 0; for (let i = 1; i <= doc.lines && h1s < 2; i++) if (/^#\s/.test(doc.line(i).text)) h1s++;
  if (h1s === 1 && stack[0]?.lvl === 1 && (stack.length > 1 || stack[0].title.toLowerCase() === n.name.toLowerCase())) stack = stack.slice(1);  // a single H1 is the document title
  return { name: n.name, path: stack.map(s => s.title), para: isHeading ? 0 : para, quote };
}
export function fmtAddr(a: BufAddr): string { return [a.name, ...a.path].join(' › ') + (a.para ? ` ¶${a.para}` : '') + (a.quote ? ` "${a.quote}"` : ''); }
export function resolveBufferAddress(q: string): { node: PageNode; pos: number } | null {
  const parts = q.split('›').map(s => s.trim()).filter(Boolean);
  if (!parts.length) return null;
  const last = parts.pop()!.match(/^(.*?)\s*(?:¶\s*(\d+))?\s*(?:"([^"]*)"?)?$/);
  if (last && last[1]) parts.push(last[1]);
  const para = last && last[2] ? +last[2] : 0, quote = last ? last[3] || '' : '';
  const name = (parts.shift() || '').toLowerCase();
  const n = nodeList().find(x => x.kind === 'buffer' && x.name.toLowerCase() === name) || nodeList().find(x => x.kind === 'buffer' && x.name.toLowerCase().startsWith(name));
  const pst = n && pageState(n); if (!pst) return null;
  const doc: AddrDoc = pst.doc;
  let from = 1, to = doc.lines, lvl = 0;
  for (const title of parts) {
    let found = false;
    for (let i = from; i <= to; i++) {
      const m = doc.line(i).text.match(/^(#{1,6})\s+(.*)$/);
      if (m && m[1].length > lvl && m[2].trim().toLowerCase().startsWith(title.toLowerCase())) {
        lvl = m[1].length; from = i + 1; let j = i + 1;
        while (j <= doc.lines) { const mm = doc.line(j).text.match(/^(#{1,6})\s/); if (mm && mm[1].length <= lvl) break; j++; }
        to = j - 1; found = true; break;
      }
    }
    if (!found) break;
  }
  let pos = doc.line(clamp(from - 1, 1, doc.lines)).from, pFrom = from, pTo = to;
  if (para) {
    let k = 0, inP = false;
    for (let i = from; i <= to; i++) {
      const t = doc.line(i).text;
      if (/^#{1,6}\s/.test(t)) { k = 0; inP = false; continue; }
      const bullet = /^\s*([-*+]|\d+\.)\s/.test(t);
      if (!t.trim() || (bullet && inP && k === para)) { if (inP && k === para) { pTo = i - 1; break; } inP = false; if (!t.trim()) continue; }
      if (!inP || bullet) { k++; inP = true; if (k === para) { pos = doc.line(i).from; pFrom = i; } }
    }
  }
  if (quote) {
    const scopes: [number, number][] = [[pFrom, pTo], [from, to], [1, doc.lines]];
    for (const [a, b] of scopes) {
      const s = doc.line(clamp(a, 1, doc.lines)).from, e = doc.line(clamp(b, 1, doc.lines)).to;
      const i = doc.sliceString(s, e).toLowerCase().indexOf(quote.toLowerCase());
      if (i >= 0) { pos = s + i; break; }
    }
  }
  return { node: n as PageNode, pos };
}
