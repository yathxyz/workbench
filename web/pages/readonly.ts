import { dirty } from '../board/persistence';
import { cam, scheduleBufAddr } from '../canvas/camera';
import { type MountedLive } from '../canvas/cards';
import { scheduleLineInk } from '../canvas/ink';
import { blockCardsChanged, htmlBlocks } from '../cards/artifact';
import { $, clamp, el, svgEl, uid } from '../core/dom';
import { focusedBuf, FR, live, S, setFocusedBuffer } from '../core/state';
import { relocate } from './address';
import { FR_CAP, type FrOp } from './edwin';
import { scheduleCrossRefresh } from './links';
import { pageAnchors } from './text-doc';
import { runCommand } from '../shell/view-commands';
import { ED } from '../views/editor';

// ------------------------------------------------------------------ read-only pages (no edwind)
// Without edwind a page and the Editor view display text but take no typing. Board tools can still
// change a page holding text on its node; a file-backed page shows only its cached snapshot.
const RO_OFF = 'Page editing needs edwind';
export const RO_FILE = 'the full text of a file page needs edwind';
export const roText = (n: PageNode): string => (n.buf ? n.snap ?? '' : n.text || '');
export const roNotice = (n: PageNode): string => RO_OFF + (n.buf ? ` · ${n.buf}` : '');
export function roMountPage(n: PageNode, L: MountedLive, keepAnchors = false) {
  L.snap = el('pre', 'ro-text'); L.off = el('div', 'fr-off ro-off', roNotice(n)); L.chips = el('div', 'fr-anchors');
  L.body.append(L.snap, L.off, L.chips);
  L.backlinks = el('div', 'backlinks'); L.body.append(L.backlinks);
  L.inkLines = svgEl('svg', { class: 'ink-lines' }); L.body.append(L.inkLines);
  // Fresh mounts can relocate persisted marks; undo remounts already live positions.
  if (!keepAnchors && !n.buf) for (const a of n.anchors || []) a.pos = relocate(n.text || '', a);
  L.snap.addEventListener('scroll', () => { scheduleLineInk(n.id); roOverlays(n.id); }, { passive: true });
  // a resize rewraps the text: line-anchored ink, labelled anchors and tear-out controls move with the lines
  L.ro = new ResizeObserver(() => { scheduleLineInk(n.id); roOverlays(n.id); }); L.ro.observe(L.snap);
  L.snap.addEventListener('mousedown', () => { setFocusedBuffer(n.id); });
  L.snap.addEventListener('mouseup', () => { if (focusedBuf === n.id) scheduleBufAddr(n); });
  roRender(n);
}
// The text and the chips; the card's zoomed-out snapshot follows.
export function roRender(n: PageNode) {
  const L = live[n.id]; if (!L?.snap) return;
  const t = roText(n);
  if (L.snap.textContent !== t) L.snap.textContent = t;
  if (L.off) L.off.textContent = roNotice(n);
  if (L.lod) $('pre', L.lod)!.textContent = t.split('\n').slice(0, 12).join('\n');
  if (ED.node === n && ED.pre && ED.pre.textContent !== t) ED.pre.textContent = t;
  requestAnimationFrame(() => roOverlays(n.id));
}
// The anchor maps as edwind's after-markers do: past an insertion at its position, to the end of a deletion it was in.
export function roEdit(n: PageNode, ops: FrOp[]): boolean {
  if (n.buf) return false;
  let t = n.text || '';
  for (const [pos, del, ins] of ops) {
    if (t.slice(pos, pos + del.length) !== del) return false;
    t = t.slice(0, pos) + ins + t.slice(pos + del.length);
    for (const a of n.anchors || []) a.pos = a.pos < pos ? a.pos : a.pos >= pos + del.length ? a.pos + ins.length - del.length : pos + ins.length;
  }
  if (t === (n.text || '')) return true;
  n.text = t; dirty(); roRender(n); scheduleCrossRefresh(); blockCardsChanged(n); scheduleLineInk(n.id);
  return true;
}
export function roAnchorAdd(n: PageNode, pos: number, label: string | null, id?: string): string {
  const aid = id || uid('a');
  (n.anchors ||= []).push({ id: aid, pos: clamp(pos, 0, (n.text || '').length), label });
  dirty(); requestAnimationFrame(() => roOverlays(n.id));
  return aid;
}
// The selection inside a read-only page's text as [from, to], or null when it is elsewhere.
export function roSelection(n: PageNode): [number, number] | null {
  const t = live[n.id]?.snap?.firstChild, sel = getSelection(); if (!t || !sel || !sel.rangeCount) return null;
  const r = sel.getRangeAt(0); if (r.startContainer !== t || r.endContainer !== t) return null;
  return [r.startOffset, r.endOffset];
}
// Top of the line at POS, in the card body's own (unscaled) coordinates; null when the text is not drawn.
export function roLineTop(n: PageNode, pos: number): number | null {
  const L = live[n.id], t = L?.snap?.firstChild as Text | null | undefined; if (!t || !L!.body || !L!.snap!.isConnected) return null;
  const r = document.createRange(), p = clamp(pos, 0, t.length); r.setStart(t, p); r.setEnd(t, p);
  const box = r.getClientRects()[0] || r.getBoundingClientRect(); if (!box || (!box.top && !box.height)) return null;
  return (box.top - L!.body.getBoundingClientRect().top) / cam().z;
}
export function roScrollTo(n: PageNode, pos: number) {
  for (const pre of [live[n.id]?.snap, ED.node === n ? ED.pre : null]) {
    const t = pre?.firstChild; if (!pre || !t) continue;
    const r = document.createRange(), p = clamp(pos, 0, (t as Text).length); r.setStart(t, p); r.setEnd(t, p);
    const box = r.getClientRects()[0] || r.getBoundingClientRect(), top = pre.getBoundingClientRect().top;
    if (box) pre.scrollTop += (box.top - top) / (pre === ED.pre ? 1 : cam().z) - 24;
  }
}
// Labelled anchors as chips and the tear-out button of every html fence (F-A25), as on a frame.
function roOverlays(id: string) {
  const n = S.nodes[id] as PageNode | undefined, L = live[id]; if (!n || n.kind !== 'buffer' || !L?.chips || FR.on) return;
  const chips: HTMLElement[] = [], t = roText(n);
  for (const a of pageAnchors(n)) {
    if (!a.label) continue;
    const top = roLineTop(n, a.pos); if (top == null) continue;
    const s = el('span', 'anchor-chip', '⚓' + a.label); s.style.top = top + 'px'; chips.push(s);
  }
  if (!n.buf) for (const blk of htmlBlocks(t)) {
    const top = roLineTop(n, blk.head); if (top == null) continue;
    const s = el('span', 'fr-tear', '⇱ card'); s.title = 'Tear this block out onto the canvas as a live card'; s.style.top = top + 'px';
    s.addEventListener('mousedown', (e: MouseEvent) => { e.preventDefault(); e.stopPropagation(); runCommand('wb-page-tear-out', JSON.stringify([n.id, blk.head])); });
    chips.push(s);
  }
  L.chips.replaceChildren(...chips);
}

export function registerReadonly(): void {
  window.__perf = Object.assign(window.__perf || {}, {
    frame: {
      get samples() { return FR.perf.slice(); }, get count() { return FR.perf.length; },
      get median() { const s = FR.perf.slice().sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : null; },
      get live() { return Object.values(live).filter(L => L.frame && FR.byFrame.has(L.frame as EdwinFrame)).length; },
      get cap() { return FR_CAP; }, get ready() { return FR.ready; }, get online() { return FR.online; },
    },
  });
}
