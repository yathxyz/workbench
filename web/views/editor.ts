import { ask } from '../board/connection';
import { $, el } from '../core/dom';
import { FR, pathOf, S, today } from '../core/state';
import { bufferAddress, fmtAddr } from '../pages/address';
import { frBufNow, frDown, type TextRef } from '../pages/edwin';
import { findPage, openPage } from '../pages/links';
import { roNotice, roScrollTo, roText } from '../pages/readonly';
import { pageState } from '../pages/text-doc';
import { runCommand } from '../shell/view-commands';
import { checkedFile, stillAtSearchPoint, type SearchPoint } from './checked-file';
import { mountEditorNotes, type BindEditorNotes } from './editor-notes';
import { hideEditorBacklinks } from './editor-backlinks';
import { processReportFrame, type ProcessSource } from './process-list';
import { focusView, type ViewContext } from './registry';
import { isJournal, openView, pages, pageText, sortPages } from './switch';
import { beginVisit, VIEW, viewFocusIntent, viewNavigation } from './visit';

// The Editor is a view onto text, not its owner. On a page it shares the canvas card's
// replica, so anchors, ink and backlinks follow its edits. Without Edwin it shows the page snapshot.
interface EdViewState { node: PageNode | null; frame?: EdwinFrame | null; pre?: HTMLElement | null }
export const ED: EdViewState = { node: null };
let context: ViewContext, current: TextRef | ProcessSource | null = null, life: AbortController | null = null, position: number | undefined;
let bound: EdwinBuffer | null = null;
let searchPoint: SearchPoint | undefined;
let bindNotesFrame: BindEditorNotes;
export function edEnsure() {
  if (life) return;
  if (current && current.kind !== 'page') { void edLoad(current, null, position).catch(() => {}); return; }
  const saved = context.state.read()?.page;
  const restored = typeof saved === 'string' ? S.nodes[saved] : null;
  const n = ED.node && S.nodes[ED.node.id] === ED.node ? ED.node : restored?.kind === 'buffer' ? restored
    : S.nodes[S.edPage!] || findPage(today()) || sortPages(pages())[0];
  if (n?.kind === 'buffer') void edLoad({ kind: 'page', id: n.id }, n, current?.kind === 'page' && current.id === n.id ? position : undefined).catch(() => {});
  else edEmpty();
}
export function edOpen(n: BoardNode | null | undefined, pos?: number) {
  if (n?.kind === 'buffer') void openView('editor', pos == null ? { kind: 'page', id: n.id } : { kind: 'page', id: n.id, pos }).catch(() => {});
}
export function edHide() {
  hideEditorBacklinks();
  if (bound) {
    if (ED.frame?.buffer === bound) {
      position = ED.frame.point();
      if (searchPoint && !stillAtSearchPoint(searchPoint, ED.frame)) searchPoint = undefined;
    }
    // Edwin may show another buffer in the window; resume the requested file or buffer.
    if (current?.kind === 'file' || current?.kind === 'buffer') current = searchPoint
      ? { kind: 'file', path: bound.id } : { kind: 'buffer', id: bound.id };
  }
  life?.abort(); life = null; ED.frame = null; ED.pre = null; bound = null;
  clearTimeout(edInfoT);
  $('#ed-host')!.replaceChildren();
}
function edEmpty() {
  $('#ed-crumb')!.textContent = '';
  $('#ed-canvas')!.hidden = true; $('.ed-info')!.hidden = true;
  renderEdList();
}
const edOwnsFocus = () => document.activeElement === $('#v-editor') || $('#ed-host')!.contains(document.activeElement);

export function edSyncPage(rebind = false, refresh = false) {
  const n = ED.node; if (!n) return;
  if (S.nodes[n.id] !== n) {
    const focus = edOwnsFocus();
    edHide(); ED.node = null; current = null; position = undefined;
    if (VIEW === 'editor') { edEmpty(); if (focus) focusView('editor'); }
  } else if (rebind) {
    if (VIEW === 'editor') void edLoad({ kind: 'page', id: n.id }, n, undefined, edOwnsFocus()).catch(() => {});
    else position = undefined;
  } else if (refresh && ED.pre) {
    ED.pre.textContent = roText(n);
    edRetry();
  }
}
export async function openEditorTarget(t: JsonObject): Promise<void> {
  const ref = t as TextRef, n = ref.kind === 'page' ? S.nodes[ref.id] : null;
  if (ref.kind === 'page' && n?.kind !== 'buffer') throw new Error(`Unknown page: ${ref.id}`);
  const page = n?.kind === 'buffer' ? n : null, pos = t.pos as number | undefined, frame = ED.frame;
  const line = ref.kind === 'file' ? t.line as number | undefined : undefined;
  const checked = checkedFile(t);
  checked?.check();
  if (frame && bound && (!checked || checked.buffer === bound) && page === ED.node && (ref.kind === 'file' ? current?.kind === 'file' && current.path === ref.path
    : current?.kind === ref.kind && (ref.kind === 'buffer' ? frBufNow(current.id) === frBufNow(ref.id) : current.id === ref.id))) {
    if (frame.buffer !== bound && FR.Ed!.E.buffers.includes(bound)) {
      FR.Ed!.withFrame(frame, () => FR.L!.call('set-window-buffer', [frame.sel, bound]));
    }
    if (frame.buffer === bound) {
      if (checked) searchPoint = checked.jump(frame);
      else if (line != null) frame.setPoint(bound.rope.lineStart(line));
      else if (pos != null) frame.setPoint(Math.min(pos, bound.text.length));
      frame.focus();
      return;
    }
  }
  return edLoad(ref, page, pos, true, line);
}
export function openEditorProcessReport(ref: ProcessSource) { return edLoad(ref, null); }
export function edRetry() {
  const n = ED.node;
  if (n && S.nodes[n.id] === n && ED.pre && VIEW === 'editor' && FR.online && !FR.hold.has(n.id)) void edLoad({ kind: 'page', id: n.id }, n, position, edOwnsFocus()).catch(() => {});
}
async function edLoad(ref: TextRef | ProcessSource, n: PageNode | null, pos?: number, focus = true, line?: number) {
  const checked = checkedFile(ref), resumePoint = ref === current ? searchPoint : undefined;
  edHide();
  const { signal } = life = new AbortController();
  // A refused or superseded selection must never resume as an unchecked id.
  ED.node = n; current = checked ? null : ref.kind === 'process-list' ? { kind: 'process-list' } : ref;
  position = pos; searchPoint = resumePoint;
  if (n) context.state.write({ page: n.id });
  const label = n ? pathOf(n.id) : ref.kind === 'file' ? ref.path : ref.kind === 'process-list' ? 'Edwin processes' : ref.id;
  $('#ed-crumb')!.textContent = label;
  $('#ed-canvas')!.hidden = !n;
  $('.ed-info')!.hidden = !n;
  renderEdList();
  const host = $('#ed-host')!;
  // Claim the destination before waiting. The switcher that launched Editor can
  // receive focus again in the meantime, this time for the user's next command.
  if (focus) focusView('editor');
  const nav = viewNavigation, intent = viewFocusIntent, origin = document.activeElement;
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
    const { frame, buffer } = ref.kind === 'process-list' ? await processReportFrame(root, ref, signal)
      : await context.frame(root, ref, signal, checked ? { checked } : undefined);
    if (signal.aborted) return;
    if (checked) { searchPoint = checked.jump(frame); current = ref; }
    ED.frame = frame; bound = buffer;
    bindNotesFrame(frame, signal);
    root.previousElementSibling?.remove();
    if (line != null) frame.setPoint(buffer.rope.lineStart(line));
    else if (pos != null && (!resumePoint || resumePoint.owner.deref() === buffer && resumePoint.version === buffer.ver))
      frame.setPoint(Math.min(pos, buffer.text.length));
    if (focus) requestAnimationFrame(() => {
      if (!signal.aborted && nav === viewNavigation && VIEW === 'editor' &&
          intent === viewFocusIntent && document.activeElement === origin) frame.focus();
    });
    edInfo();
  } catch (e) {
    if (signal.aborted) return;
    if (checked) edHide();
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
  if (context.signal.aborted) return;
  clearTimeout(edInfoT);
  edInfoT = setTimeout(() => {
    const n = ED.node; if (!n || (!ED.frame && !ED.pre)) return;
    const edText = () => pageText(n);
    const toc = $('#ed-toc')!; toc.replaceChildren();
    for (const h of headingsOf(edText())) {
      const b = el('button', 'toc-h'); b.style.paddingLeft = (h.level - 1) * 12 + 6 + 'px'; b.textContent = h.text;
      b.onclick = () => edOpen(n, h.pos);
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

export function askEditorPage(): void {
  ask('New page name', '', name => edOpen(openPage(name, ED.node, true)));
}

export async function openEditorJournal(): Promise<void> {
  if (!FR.on || !FR.online || !FR.Ed || !FR.L) throw new Error('Editor journal unavailable: edwind is not connected.');
  const visit = beginVisit(), ctx = context, frame = ED.frame, buffer = frame?.buffer;
  const day = FR.L.call('journal-day-string');
  const r = await FR.Ed.sync.call({ cmd: 'notes-journal', args: [{ day }], ctx: {} });
  if (visit.aborted || ctx.signal.aborted || (frame && frame.buffer !== buffer)) return;
  if (r.error) throw new Error(r.error.report || r.error.condition);
  const path = r.value?.path;
  if (path !== `journal/${day}.md`) throw new Error('edwind did not return the journal file.');
  await ctx.open('editor', { kind: 'file', path });
}

export function mountEditor(ctx: ViewContext): void {
  context = ctx;
  bindNotesFrame = mountEditorNotes(ctx);
  const { signal } = ctx;
  $('#ed-filter')!.addEventListener('input', renderEdList, { signal });
  ctx.onDispose(() => {
    clearTimeout(edInfoT);
    for (const id of ['ed-list', 'ed-toc', 'ed-bl', 'ed-ul']) $('#' + id)!.replaceChildren();
  });
  ctx.commands.register('wb-editor-show-on-canvas', 'Editor: Show this spot on the canvas', () => {
    if (!ED.node) return;
    const frame = ED.frame, pos = frame && frame.buffer === bound ? frame.point() : position ?? 0;
    return ctx.open('canvas', { kind: 'page', id: ED.node.id, pos });
  }, undefined, () => ED.node !== null, 'editor');
  for (const [id, command] of [
    ['ed-new', 'wb-new-page'], ['ed-today', 'wb-open-today'], ['ed-canvas', 'wb-editor-show-on-canvas'],
  ] as const) {
    const b = $('#' + id)!; b.dataset.command = command;
    b.addEventListener('click', () => runCommand(command), { signal });
  }
}
