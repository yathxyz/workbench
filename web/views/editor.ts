import { ask } from '../board/connection';
import { dirty } from '../board/persistence';
import { jumpBuffer } from '../canvas/nodes';
import { $, el } from '../core/dom';
import { FR, pathOf, S, TODAY } from '../core/state';
import { bufferAddress, fmtAddr } from '../pages/address';
import { frEdLoad } from '../pages/edwin';
import { findPage, openPage } from '../pages/links';
import { roNotice, roScrollTo, roText } from '../pages/readonly';
import { pageState } from '../pages/text-doc';
import { hashCancelRestore } from './navigator';
import { isJournal, pages, pageText, setView, sortPages, VIEW } from './switch';

// ------------------------------------------------------------------ editor view: one page as a full text editor
// The editor is a second Edwin frame on the page's shared buffer (R9.14), so anchors, ink and backlinks on the canvas
// follow edits made here. A read-only page (no edwind) shows its text.
interface EdViewState { node: PageNode | null; next?: PageNode | null; frame?: EdwinFrame | null; pre?: HTMLElement | null }
export const ED: EdViewState = { node: null };
export function edEnsure() {
  const n = (ED.node && S.nodes[ED.node.id]) ? ED.node : (S.nodes[S.edPage!] as PageNode | undefined || findPage(TODAY) || sortPages(pages())[0]);
  if (n) edLoad(n); else renderEdList();
}
export function edOpen(n: BoardNode | null | undefined, pos?: number) {
  if (!n || n.kind !== 'buffer') return;
  hashCancelRestore();
  ED.next = n;
  if (VIEW !== 'editor') setView('editor');
  edLoad(n, pos);
}
function edLoad(n: PageNode, pos?: number) {
  if (FR.on) return frEdLoad(n, pos);   // a second frame on the shared buffer (R9.14)
  ED.next = null; ED.node = n; S.edPage = n.id; dirty();
  ED.pre = el('pre', 'ro-text ed-ro', roText(n));
  $('#ed-host')!.replaceChildren(ED.pre, el('div', 'fr-off', roNotice(n)));
  if (pos != null) roScrollTo(n, pos);
  $('#ed-crumb')!.textContent = pathOf(n.id);
  renderEdList(); edInfo();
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

export function registerEditor(): void {
  $('#ed-filter')!.addEventListener('input', renderEdList);
  $('#ed-new')!.onclick = () => ask('New page name', '', name => edOpen(openPage(name, ED.node, true)));
  $('#ed-today')!.onclick = () => edOpen(openPage(TODAY, null, true));
  $('#ed-canvas')!.onclick = () => { const n = ED.node; if (!n) return; const pos = ED.frame ? ED.frame.point() : 0; setView('canvas'); jumpBuffer(n, pos); };
}
