import { ask } from '../board/connection';
import { $, el } from '../core/dom';
import { FR, pathOf, S, TODAY } from '../core/state';
import { bufferAddress, fmtAddr } from '../pages/address';
import { frDown, type TextRef } from '../pages/edwin';
import { findPage, openPage } from '../pages/links';
import { roNotice, roScrollTo, roText } from '../pages/readonly';
import { pageState } from '../pages/text-doc';
import type { ViewContext } from './registry';
import { isJournal, openView, pages, pageText, sortPages, VIEW } from './switch';

// The Editor is a view onto text, not its owner. On a page it shares the canvas card's
// replica, so anchors, ink and backlinks follow its edits. Without Edwin it shows the page snapshot.
interface EdViewState { node: PageNode | null; frame?: EdwinFrame | null; pre?: HTMLElement | null }
export const ED: EdViewState = { node: null };
let context: ViewContext, current: TextRef | null = null, life: AbortController | null = null, position: number | undefined;
export function edEnsure() {
  if (life) return;
  if (current && current.kind !== 'page') { void edLoad(current, null, position).catch(() => {}); return; }
  const saved = context.state.read()?.page;
  const restored = typeof saved === 'string' ? S.nodes[saved] : null;
  const n = ED.node && S.nodes[ED.node.id] === ED.node ? ED.node : restored?.kind === 'buffer' ? restored
    : S.nodes[S.edPage!] || findPage(TODAY) || sortPages(pages())[0];
  if (n?.kind === 'buffer') void edLoad({ kind: 'page', id: n.id }, n, current?.kind === 'page' && current.id === n.id ? position : undefined).catch(() => {});
  else renderEdList();
}
export function edOpen(n: BoardNode | null | undefined, pos?: number) {
  if (n?.kind === 'buffer') void openView('editor', pos == null ? { kind: 'page', id: n.id } : { kind: 'page', id: n.id, pos }).catch(() => {});
}
export function edHide() {
  if (ED.frame) {
    position = ED.frame.point();
    // On return use the same (possibly renamed, possibly still offline) replica.
    if (current?.kind === 'file' || current?.kind === 'buffer') current = { kind: 'buffer', id: ED.frame.buffer.id };
  }
  life?.abort(); life = null; ED.frame = null; ED.pre = null;
  clearTimeout(edInfoT);
  $('#ed-host')!.replaceChildren();
}
export function openEditorTarget(t: JsonObject): Promise<void> {
  const ref = t as TextRef, n = ref.kind === 'page' ? S.nodes[ref.id] : null;
  if (ref.kind === 'page' && n?.kind !== 'buffer') throw new Error(`Unknown page: ${ref.id}`);
  return edLoad(ref, n?.kind === 'buffer' ? n : null, t.pos as number | undefined);
}
export function edRetry() {
  const n = ED.node;
  if (n && S.nodes[n.id] === n && ED.pre && VIEW === 'editor' && FR.online && !FR.hold.has(n.id)) void edLoad({ kind: 'page', id: n.id }, n, position).catch(() => {});
}
async function edLoad(ref: TextRef, n: PageNode | null, pos?: number) {
  if (ED.frame && (ref.kind === 'file' ? current?.kind === 'file' && current.path === ref.path : current?.kind === ref.kind && current.id === ref.id)) {
    if (pos != null) ED.frame.setPoint(Math.min(pos, ED.frame.buffer.text.length));
    ED.frame.focus(); return;
  }
  edHide();
  const { signal } = life = new AbortController();
  ED.node = n; current = ref; position = pos;
  if (n) context.state.write({ page: n.id });
  const label = n ? pathOf(n.id) : ref.kind === 'file' ? ref.path : ref.id;
  $('#ed-crumb')!.textContent = label;
  $('#ed-canvas')!.hidden = !n;
  $('.ed-info')!.hidden = !n;
  renderEdList();
  const host = $('#ed-host')!;
  const readonly = (notice: string) => {
    ED.pre = el('pre', 'ro-text ed-ro', roText(n!));
    host.replaceChildren(ED.pre, el('div', 'fr-off', notice));
    if (pos != null) roScrollTo(n!, pos);
    edInfo();
  };
  if (n && !FR.on) { readonly(roNotice(n)); return; }
  const root = el('div', 'fr-ed');
  host.replaceChildren(el('div', 'fr-snap', n && !n.buf ? 'Moving this page to edwind…' : 'Opening…'), root);
  try {
    const frame = await context.frame(root, ref, signal);
    if (signal.aborted) return;
    ED.frame = frame;
    root.previousElementSibling?.remove();
    if (pos != null) frame.setPoint(Math.min(pos, frame.buffer.text.length));
    requestAnimationFrame(() => { if (!signal.aborted && VIEW === 'editor') frame.focus(); });
    edInfo();
  } catch (e) {
    if (signal.aborted) return;
    if (n && S.nodes[n.id] === n) {
      const notice = frDown() ? `${FR.failed ? 'The page editor runtime did not load' : 'edwind is not connected'}: this page is read-only until it is back${n.buf ? ' (its first lines)' : ''}` : e.message;
      readonly(notice); return;
    }
    host.replaceChildren(el('div', 'fr-off', `${label}: ${e.message}`)); throw e;
  }
}
export function renderEdList() {
  const q = ($('#ed-filter') as HTMLInputElement).value.trim().toLowerCase(), list = $('#ed-list')!;
  list.replaceChildren();
  for (const p of sortPages(pages())) {
    if (q && !p.name.toLowerCase().includes(q) && !pageText(p).toLowerCase().includes(q)) continue;
    const b = el('button', 'ed-item' + (p === ED.node ? ' on' : '')); b.innerHTML = '<span></span><small></small>';
    $('span', b)!.textContent = p.name;
    $('small', b)!.textContent = isJournal(p) ? 'journal' : `${pageText(p).split('\n').length} lines`;
    b.onclick = () => edOpen(p);
    list.append(b);
  }
}
export function headingsOf(text: string) {
  const out: { level: number; text: string; pos: number }[] = []; let pos = 0;
  for (const line of text.split('\n')) { const m = line.match(/^(#{1,6})\s+(.*)$/); if (m) out.push({ level: m[1].length, text: m[2], pos }); pos += line.length + 1; }
  return out;
}
export function backlinksOf(p: PageNode) {
  const name = p.name.toLowerCase(), hits = [];
  for (const q of pages()) {
    if (q === p) continue;
    const st = pageState(q); if (!st) continue;   // the replica's text, or a read-only page's
    for (let i = 1; i <= st.doc.lines; i++) {
      const t = st.doc.line(i).text, low = t.toLowerCase();
      if (low.includes('[[' + name + ']]') || low.includes('((' + name + '#') || low.includes('((' + name + ' ›')) hits.push({ q, pos: st.doc.line(i).from, t, st });
    }
  }
  return hits;
}
let edInfoT: number | null = null;
export function edInfo() {
  clearTimeout(edInfoT);
  edInfoT = setTimeout(() => {
    const n = ED.node; if (!n || (!ED.frame && !ED.pre)) return;
    const edText = () => pageText(n);
    const toc = $('#ed-toc')!; toc.replaceChildren();
    for (const h of headingsOf(edText())) {
      const b = el('button', 'toc-h'); b.style.paddingLeft = (h.level - 1) * 12 + 6 + 'px'; b.textContent = h.text;
      b.onclick = () => { if (ED.frame) { ED.frame.setPoint(h.pos); ED.frame.focus(); } else roScrollTo(n, h.pos); };
      toc.append(b);
    }
    if (!toc.children.length) toc.append(el('p', 'muted small', 'No headings yet. Lines that start with # show here.'));
    const hits = backlinksOf(n), bl = $('#ed-bl')!; bl.replaceChildren();
    $('#ed-bl-h')!.textContent = `Linked references · ${hits.length}`;
    for (const h of hits.slice(0, 40)) {
      const a = el('button', 'bl'); a.innerHTML = '<b></b><span></span>';
      $('b', a)!.textContent = fmtAddr({ ...bufferAddress(h.q, h.st, h.pos), quote: '' });
      $('span', a)!.textContent = h.t.trim().replace(/^([-*+]|\d+\.)\s+/, '');
      a.onclick = () => edOpen(h.q, h.pos);
      bl.append(a);
    }
    if (!hits.length) bl.append(el('p', 'muted small', `No page links here yet. Write [[${n.name}]] in another page.`));
    const lb = $('#ed-ul')!; lb.replaceChildren();
    const linked = new Set(backlinksOf(n).map(h => h.q.id)), text = edText().toLowerCase();
    for (const q of pages()) {
      if (q === n || linked.has(q.id) || q.name.length < 3) continue;
      const re = new RegExp('(^|[^\\w-])' + n.name.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?![\\w-])'), t = pageText(q).toLowerCase(), mm = t.match(re), i = mm ? mm.index! + mm[1].length : -1;
      if (i >= 0 && !text.includes('[[' + q.name.toLowerCase() + ']]')) { const a = el('button', 'bl'); a.innerHTML = '<b></b>'; $('b', a)!.textContent = q.name; a.onclick = () => edOpen(q, i); lb.append(a); }
    }
    $('#ed-ul-h')!.hidden = !lb.children.length;
  }, 120);
}

export function mountEditor(ctx: ViewContext): void {
  context = ctx;
  $('#ed-filter')!.addEventListener('input', renderEdList);
  $('#ed-new')!.onclick = () => ask('New page name', '', name => edOpen(openPage(name, ED.node, true)));
  $('#ed-today')!.onclick = () => edOpen(openPage(TODAY, null, true));
  $('#ed-canvas')!.onclick = () => { if (ED.node) void context.open('canvas', { kind: 'page', id: ED.node.id, pos: ED.frame?.point() ?? position ?? 0 }).catch(() => {}); };
}
