import { ask } from '../board/connection';
import { dirty } from '../board/persistence';
import { AGENT_TOOLS } from '../board/tools';
import { cam, lastLod } from '../canvas/camera';
import { activate, updateTitle } from '../canvas/cards';
import { renderEdges } from '../canvas/edges';
import { stashed } from '../canvas/layout';
import { addNode, jumpNode, newAt, viewCenterWorld } from '../canvas/nodes';
import { artMount, artPublish, DEFAULT_CAPS } from './artifact';
import { newWeb, normUrl } from './create';
import { IMG_MAX, imgSize, imgStore, pastePoint, uniqueName } from './images';
import { clamp, clipboardHeld, el, HDR, reduceMotion, uid } from '../core/dom';
import { childrenOf, live, S, viewport } from '../core/state';
import { toast } from '../core/toast';
import { appPath, appUrl } from '../core/urls';
import { fsBase } from '../places/filesystem';
import { activeNode } from '../shell/actions';
import { askName, onCanvas } from '../shell/palette';
import { runCommand, viewCommands } from '../shell/view-commands';
import { setView } from '../views/switch';
import { VIEW } from '../views/visit';

// ================================================================ PDFs on the canvas (F-A40)
// A `pdf` card draws a PDF with pdf.js inside the page itself: a web card on the browser's viewer would hide the
// selection, the page and the links, and swallow pinches and keys. The bytes come from /api/raw (a file on this host,
// read in ranges) or /blob/<hash> (a file dropped or opened from this device). pdf.js loads
// with the first card, from vendor/pdfjs/; since v5 it has no eval path, and the build pins it (nix/web.nix).
// Pages are boxes at the card's width, sized from the first page until each is read. Those in view (and half a card
// around) get a bitmap at the camera's zoom, drawn again when the zoom settles; at most PDF_LIVE bitmaps stay per card
// and PDF_LIVE_ALL in the tab, least recently seen first, and none at far zoom or hidden. A text layer makes the
// text selectable. A link to a place in the file opens a peek: an image card of that place, which ⤴ takes back to it.
// ❝ (q) makes the selection a quote card: a ref holding the page and the text around the quote (W3C TextQuoteSelector),
// whose ↗ finds the text again, on another page too when the file changed. The reading position is in the card, so
// every device opens it where it was left.
const PDF_PAD = 10, PDF_LIVE = 6, PDF_LIVE_ALL = 18, PDF_MAXPX = 4096, PDF_CTX = 32;
const PDFJS: { p: Promise<PdfJsLib> | null; tick: number; t: number | null } = { p: null, tick: 0, t: null };
function pdfLib(): Promise<PdfJsLib> {
  if (!PDFJS.p) {
    const url = appUrl('/vendor/pdfjs/pdf.min.mjs');
    PDFJS.p = (import(url) as Promise<PdfJsLib>).then(m => { m.GlobalWorkerOptions.workerSrc = appUrl('/vendor/pdfjs/pdf.worker.min.mjs'); return m; });
    PDFJS.p.catch(() => { PDFJS.p = null; });
  }
  return PDFJS.p;
}
export const pdfUrl = (n: PdfNode): string => typeof n.blob === 'string' && /^[0-9a-f]{64}$/.test(n.blob) ? appPath('/blob/' + n.blob)
  : typeof n.path === 'string' && n.path ? appPath('/api/raw?path=' + encodeURIComponent(n.path))
  : typeof n.src === 'string' && /^data:application\/pdf;base64,[A-Za-z0-9+/=]+$/.test(n.src) ? n.src : '';
const pdfs = (): PdfNode[] => Object.values(S.nodes).filter((n): n is PdfNode => n.kind === 'pdf' && !!live[n.id]?.pdf);
export function mountPdf(n: PdfNode, L: LiveEntry) {
  const scroll = el('div', 'pdf-pages'), note = el('div', 'pdf-note', 'Opening…');
  scroll.tabIndex = 0; scroll.setAttribute('aria-label', 'PDF ' + n.name);
  L.body!.append(scroll, note); L.note = note;
  const P: PdfLive = L.pdf = { doc: null, load: null, err: '', scroll, pages: [], w: 0, texts: [] };
  scroll.addEventListener('scroll', () => {
    pdfUnclampOnScroll(P);
    pdfSoon(80); pdfPosSave(n);
  }, { passive: true });
  scroll.addEventListener('pointerdown', () => activate(n.id));
  L.ro = new ResizeObserver(() => { if (pdfLayout(n)) pdfSoon(60); }); L.ro.observe(L.body!);
  P.load = pdfOpen(n, L);
}
function pdfSetError(L: LiveEntry, msg: string, bitmap?: number) {
  L.pdf!.err = msg; L.pdf!.errBitmap = bitmap;
  L.note!.textContent = msg; L.note!.hidden = !msg;
}
function pdfError(n: PdfNode, P: PdfLive, cause: unknown, bitmap?: number) {
  const L = live[n.id]; if (L?.pdf !== P) return;   // an error from a removed or remounted card
  const m = String(cause && typeof cause === 'object' && 'message' in cause ? cause.message : cause);
  pdfSetError(L, /Missing PDF|Unexpected server response \((400|404)\)/.test(m) ? `Cannot open ${n.path || 'the PDF'}: the file is missing or not a PDF.` : 'Cannot open the PDF: ' + m, bitmap);
}
async function pdfOpen(n: PdfNode, L: LiveEntry): Promise<PdfJsDocument | null> {
  const url = pdfUrl(n); if (!url) { pdfSetError(L, 'This card names no PDF.'); return null; }
  let doc: PdfJsDocument, first: PdfJsPage;
  try {
    const lib = await pdfLib().catch(() => { throw new Error('pdf.js is not in this build of Workbench'); });
    if (live[n.id] !== L) return null;
    const src = url.startsWith('data:') ? { data: Uint8Array.from(atob(url.slice(url.indexOf(',') + 1)), c => c.charCodeAt(0)) } : { url };
    const task = L.pdf!.task = lib.getDocument({ ...src, enableXfa: false, cMapUrl: appUrl('/vendor/pdfjs/cmaps/'), cMapPacked: true });
    doc = await task.promise;
    if (live[n.id] !== L) return null;
    first = await doc.getPage(1);
  } catch (e) {
    if (live[n.id] !== L) return null;   // pdfClose destroyed the task while it was loading
    pdfReset(L.pdf!); pdfError(n, L.pdf!, e);
    return null;
  }
  if (live[n.id] !== L) return null;
  const P = L.pdf!, vp = first.getViewport({ scale: 1 });
  P.doc = doc; P.texts = new Array(doc.numPages).fill(null);
  P.pages = Array.from({ length: doc.numPages }, (_, i) => {
    const box = el('div', 'pdf-page'); box.dataset.page = String(i + 1);
    box.append(el('span', 'pdf-ph', 'p. ' + (i + 1)));
    P.scroll.append(box);
    return { i, page: i ? null : first, el: box, pw: vp.width, ph: vp.height, canvas: null, r: 0, task: null, text: null, links: null, used: 0 };
  });
  if (n.pages !== doc.numPages) { n.pages = doc.numPages; dirty(); }
  L.note!.hidden = true; P.w = 0; pdfLayout(n);
  if (n.pos && n.pos.page > 1 || (n.pos?.y || 0) > 0) pdfGo(n, (n.pos!.page || 1) - 1, n.pos!.y || 0, true);
  updateTitle(n); pdfSoon(0);
  return doc;
}
export function pdfClose(L: LiveEntry) {
  const P = L.pdf; if (!P) return;
  if (pdfQuoteJump?.owner === P) pdfQuoteJump.finish();
  pdfReset(P);
}
function pdfReset(P: PdfLive) {
  for (const p of P.pages) { pdfEvict(p); pdfDropText(p); }
  P.task?.destroy().catch(() => {}); P.task = null; P.doc = null; P.pages = []; clearTimeout(P.posT);
}
// the page boxes at the card's width; true when it changed (the text layers and links are made again at the new scale)
export function pdfLayout(n: PdfNode): boolean {
  const P = live[n.id]?.pdf; if (!P?.pages.length) return false;
  const w = Math.max(80, Math.floor(P.scroll.clientWidth - 2 * PDF_PAD));
  if (!P.scroll.clientWidth || w === P.w) return false;
  const at = P.w ? pdfWhere(n) : null;
  const jump = pdfQuoteJump?.owner === P ? pdfQuoteJump : null, target = jump?.page;
  const top = P.scroll.scrollTop;
  // The viewport can clamp the old scroll before the page boxes have been resized.
  const follow = target && at && (at.page === target.i + 1 || top === jump!.clampedTop ||
    (at.page < target.i + 1 && top + 1 >= P.scroll.scrollHeight - P.scroll.clientHeight));
  P.w = w;
  for (const p of P.pages) {
    const k = w / p.pw;
    Object.assign(p.el.style, { width: w + 'px', height: Math.round(p.ph * k) + 'px' });
    p.el.style.setProperty('--total-scale-factor', String(k));
    pdfDropText(p); p.links?.remove(); p.links = null;
  }
  if (at) pdfGo(n, at.page - 1, at.y, true);
  if (target) jump!.clampedTop = follow && pdfWhere(n).page < target.i + 1 ? P.scroll.scrollTop : undefined;
  pdfQuoteDraw(P);
  return true;
}
// where the reading is: the page at the top of the card (from 1) and how far down it, as a fraction
export function pdfWhere(n: PdfNode): { page: number; y: number } {
  const P = live[n.id]?.pdf; if (!P?.pages.length) return { page: 1, y: 0 };
  const top = P.scroll.scrollTop + PDF_PAD;
  let p = P.pages[0];
  for (const q of P.pages) { if (q.el.offsetTop <= top + 1) p = q; else break; }
  return { page: p.i + 1, y: clamp((top - p.el.offsetTop) / (p.el.offsetHeight || 1), 0, 1) };
}
export function pdfGo(n: PdfNode, i: number, y = 0, instant?: boolean) {
  const P = live[n.id]?.pdf, p = P?.pages[clamp(i, 0, (P?.pages.length || 1) - 1)]; if (!P || !p) return;
  const top = p.el.offsetTop - PDF_PAD + y * p.el.offsetHeight;
  if (instant) P.scroll.scrollTop = top;
  else P.scroll.scrollTo({ top, behavior: reduceMotion ? 'auto' : 'smooth' });
  pdfSoon(instant ? 0 : 200);
}
function pdfPosSave(n: PdfNode) {
  const P = live[n.id]?.pdf; if (!P) return;
  clearTimeout(P.posT);
  P.posT = setTimeout(() => {
    if (!S.nodes[n.id]) return;
    const w = pdfWhere(n), pos = { page: w.page, y: Math.round(w.y * 1000) / 1000 };
    const turned = pos.page !== n.pos?.page;
    if (turned || Math.abs(pos.y - (n.pos?.y || 0)) > 0.02) { n.pos = pos; dirty(); }
    if (turned) updateTitle(n);
  }, 700);
}
// one update for every pdf card, soon: after a scroll, a zoom, a resize
export function pdfSoon(ms = 120) { clearTimeout(PDFJS.t); PDFJS.t = setTimeout(() => { PDFJS.t = null; PDFJS.tick++; for (const n of pdfs()) pdfUpdate(n); pdfBudget(); }, ms); }
function pdfUpdate(n: PdfNode) {
  const P = live[n.id]?.pdf; if (!P?.doc || !P.pages.length || !P.w) return;
  const off = lastLod || VIEW !== 'canvas' || stashed(n);
  const sr = P.scroll.getBoundingClientRect(), vr = viewport.getBoundingClientRect(), z = cam().z;
  const a = Math.max(sr.top, vr.top), b = Math.min(sr.bottom, vr.bottom);
  if (off || b <= a || sr.right <= vr.left || sr.left >= vr.right) return;
  const m = P.scroll.clientHeight / 2, top = P.scroll.scrollTop + (a - sr.top) / z - m, bot = P.scroll.scrollTop + (b - sr.top) / z + m, t = PDFJS.tick;
  for (const p of P.pages) {
    const y0 = p.el.offsetTop, y1 = y0 + p.el.offsetHeight;
    if (y1 < top) continue; if (y0 > bot) break;
    p.used = t; pdfDraw(n, P, p);
  }
}
// the bitmaps over the budget go, least recently seen first; a page in view now is never taken
function pdfBudget() {
  const all: [PdfLive, PdfPageLive][] = [];
  for (const n of pdfs()) {
    const P = live[n.id].pdf!, mine = P.pages.filter(p => p.canvas || p.task).sort((x, y) => x.used - y.used);
    const off = lastLod || VIEW !== 'canvas' || stashed(n);
    while (mine.length && (off || mine.length > PDF_LIVE) && (off || mine[0].used !== PDFJS.tick)) pdfEvict(mine.shift()!);
    for (const p of mine) all.push([P, p]);
  }
  all.sort((x, y) => x[1].used - y[1].used);
  while (all.length > PDF_LIVE_ALL && all[0][1].used !== PDFJS.tick) pdfEvict(all.shift()![1]);
}
function pdfEvict(p: PdfPageLive) { p.task?.cancel(); p.task = null; if (p.canvas) { p.canvas.width = 0; p.canvas.remove(); } p.canvas = null; p.r = 0; }
async function pdfPage(P: PdfLive, p: PdfPageLive): Promise<PdfJsPage | null> {
  if (p.page) return p.page;
  const doc = P.doc; if (!doc) return null;
  // pdfClose destroys the document under a pending getPage (a card closed or remounted while it draws): no page then
  let page: PdfJsPage; try { page = await doc.getPage(p.i + 1); } catch (e) { if (P.doc !== doc) return null; throw e; }
  if (P.doc !== doc) return null;
  p.page = page;
  const vp = page.getViewport({ scale: 1 });
  if (Math.abs(vp.width - p.pw) > 0.5 || Math.abs(vp.height - p.ph) > 0.5) {   // not the first page's size: this box only
    p.pw = vp.width; p.ph = vp.height; const k = P.w / p.pw;
    p.el.style.height = Math.round(p.ph * k) + 'px'; p.el.style.setProperty('--total-scale-factor', String(k));
  }
  return page;
}
async function pdfDraw(n: PdfNode, P: PdfLive, p: PdfPageLive) {
  let page: PdfJsPage | null;
  try { page = await pdfPage(P, p); } catch (e) { pdfError(n, P, e); return; }
  if (!page || !P.doc) return;
  const k = P.w / p.pw, r = Math.min(k * cam().z * Math.min(devicePixelRatio || 1, 3), PDF_MAXPX / p.pw, PDF_MAXPX / p.ph);
  if (!(p.canvas && Math.abs(p.r - r) / r < 0.12) && !(p.task && p.taskR && Math.abs(p.taskR - r) / r < 0.12)) {
    p.task?.cancel();
    const vp = page.getViewport({ scale: r }), c = document.createElement('canvas');
    c.width = Math.floor(vp.width); c.height = Math.floor(vp.height); c.className = 'pdf-bmp';
    const task = page.render({ canvasContext: c.getContext('2d')!, viewport: vp }); p.task = task; p.taskR = r;
    task.promise.then(() => {
      if (p.task !== task) { c.width = 0; return; }
      if (P.errBitmap === p.i) pdfSetError(live[n.id], '');
      p.task = null; if (p.canvas) { p.canvas.width = 0; p.canvas.remove(); }
      p.el.querySelector('.pdf-ph')?.remove(); p.el.prepend(c); p.canvas = c; p.r = r;
    }, e => {
      c.width = 0; if (p.task !== task) return;
      p.task = null;
      if (e?.name !== 'RenderingCancelledException') pdfError(n, P, e, p.i);
    });
  }
  if (!p.text) pdfTextLayer(P, p, page);
  if (!p.links) pdfLinks(n, P, p, page);
}
function pdfTextLayer(P: PdfLive, p: PdfPageLive, page: PdfJsPage) {
  const div = el('div', 'textLayer'); p.text = div; p.el.append(div);
  p.textReady = pdfLib().then(lib => {
    if (p.text !== div) return;
    const task = p.textTask = new lib.TextLayer({ textContentSource: page.streamTextContent(), container: div, viewport: page.getViewport({ scale: P.w / p.pw }) });
    return task.render();
  }).catch(() => {}).then(() => {
    if (p.text !== div) return;
    p.textTask = null;
  });
}
function pdfDropText(p: PdfPageLive) {
  if (!p.text) return;
  p.text.remove(); p.text = null; p.textReady = undefined;
  p.textTask?.cancel(); p.textTask = undefined;
}
async function pdfLinks(n: PdfNode, P: PdfLive, p: PdfPageLive, page: PdfJsPage) {
  const doc = P.doc, box = p.links = el('div', 'pdf-links'), vp = page.getViewport({ scale: P.w / p.pw });
  let anns: Awaited<ReturnType<PdfJsPage['getAnnotations']>> = [];
  try { anns = await page.getAnnotations(); } catch {}
  if (P.doc !== doc || p.links !== box) return;   // closed document or a newer layout's overlay
  for (const a of anns) {
    if (a.subtype !== 'Link' || !(a.dest || (a.url && /^https?:\/\//i.test(a.url)))) continue;
    const [x1, y1] = vp.convertToViewportPoint(a.rect[0], a.rect[1]), [x2, y2] = vp.convertToViewportPoint(a.rect[2], a.rect[3]), l = el('a', 'pdf-link');
    Object.assign(l.style, { left: Math.min(x1, x2) + 'px', top: Math.min(y1, y2) + 'px', width: Math.abs(x2 - x1) + 'px', height: Math.abs(y2 - y1) + 'px' });
    if (a.dest) {
      l.title = 'Peek: show this place in a card beside the PDF';
      l.onclick = e => { e.preventDefault(); runCommand('wb-pdf-peek', JSON.stringify([n.id, p.i, a.dest])); };
    } else {
      l.title = l.href = a.url!; l.target = '_blank'; l.rel = 'noopener';
    }
    box.append(l);
  }
  p.el.append(box);
}
// a page's text, whitespace made single spaces: what quotes are anchored in and agents read
async function pdfPageText(n: PdfNode, i: number): Promise<string> {
  const P = live[n.id]?.pdf; if (!P) return '';
  if (!P.doc) await P.load;
  if (live[n.id]?.pdf !== P || !P.doc || i < 0 || i >= P.pages.length) return '';
  if (P.texts[i] == null) {
    const page = await pdfPage(P, P.pages[i]); if (!page || live[n.id]?.pdf !== P) return '';
    const tc = await page.getTextContent(); if (live[n.id]?.pdf !== P) return '';
    P.texts[i] = tc.items.map(t => (t.str || '') + (t.hasEOL ? '\n' : '')).join(' ').replace(/[ \t]*\n[ \t]*/g, '\n').replace(/[ \t]+/g, ' ').trim();
  }
  return P.texts[i]!;
}
const flat = (s: string) => s.replace(/\s+/g, ' ').trim();
// pages FROM..TO (from 1) as text with page markers, for agents and the ⇢ pipe: plain text works with every model
export async function pdfText(n: PdfNode, from = 1, to = from + 9, max = 60000): Promise<string> {
  const P = live[n.id]?.pdf; if (!P) return '';
  if (!P.doc) await P.load;
  if (!P.doc) throw new Error(P.err || 'the PDF did not open');
  const a = clamp(Math.floor(from), 1, P.pages.length), b = clamp(Math.floor(to), a, P.pages.length), out: string[] = [];
  let size = 0;
  for (let i = a; i <= b; i++) {
    const t = `--- ${n.name} p. ${i} ---\n${await pdfPageText(n, i - 1) || '(no text on this page: a scan or a figure)'}`;
    if (size + t.length > max) { out.push(`--- cut at ${max} characters: ask for p. ${i}–${b} ---`); break; }
    out.push(t); size += t.length;
  }
  return out.join('\n\n') + (b < P.pages.length && size < max ? `\n\n(${P.pages.length} pages; this was p. ${a}–${b})` : '');
}
// the selected text in a pdf card, and the page it starts on
export function pdfSel(n: PdfNode): { text: string; p: PdfPageLive } | null {
  const P = live[n.id]?.pdf, sel = getSelection(); if (!P || !sel || sel.isCollapsed || !sel.rangeCount) return null;
  const a = sel.anchorNode, pg = (a?.nodeType === 1 ? a as Element : a?.parentElement)?.closest('.pdf-page'), p = pg && P.pages.find(q => q.el === pg);
  const text = flat(String(sel)); if (!p || text.length < 2) return null;
  return { text, p };
}
export async function pdfQuote(n: PdfNode) {
  const s = pdfSel(n); if (!s) return toast('Select some text in the PDF first.');
  const P = live[n.id].pdf!;
  let full: string;
  try { full = flat(await pdfPageText(n, s.p.i)); } catch (e) { pdfError(n, P, e); return; }
  if (live[n.id]?.pdf !== P) return;
  const k = full.indexOf(s.text);
  const prefix = k > 0 ? full.slice(Math.max(0, k - PDF_CTX), k) : '', suffix = k >= 0 ? full.slice(k + s.text.length, k + s.text.length + PDF_CTX) : '';
  const kids = childrenOf(n.id, 'ref').filter(c => c.kind === 'ref'), lines = Math.ceil(s.text.length / 44);
  const r: RefNode = { id: uid('n'), kind: 'ref', in: n.in, name: uniqueName(`${n.name}-q${kids.length + 1}`, 'ref'), text: s.text, src: { node: n.id, page: s.p.i + 1, prefix, suffix },
    srcLabel: `${n.name} › p. ${s.p.i + 1}`, x: n.x + n.w + 60, y: n.y + kids.length * 40, w: 340, h: clamp(70 + lines * 18, 110, 320) };
  S.edges.push({ id: uid('e'), from: n.id, to: r.id, type: 'ref' });
  getSelection()?.removeAllRanges();
  addNode(r);
  toast(`${r.name}: a quote from p. ${s.p.i + 1}. Its ↗ finds the text in the PDF again.`);
  return r;
}
// Find the quote's page, trying its original page first.
async function pdfLocate(n: PdfNode, P: PdfLive, want: string, i: number, prefix: string, suffix: string, current?: () => boolean): Promise<PdfPageLive | undefined> {
  if (!P.doc) await P.load;
  if (live[n.id]?.pdf !== P || !P.doc || current?.() === false) return;
  const context = flat(prefix) + want + flat(suffix), order = [i, ...P.pages.map(p => p.i).filter(j => j !== i)];
  for (const j of order) {
    if (j < 0 || j >= P.pages.length) continue;
    const t = flat(await pdfPageText(n, j)); if (live[n.id]?.pdf !== P || current?.() === false) return;
    if (t.includes(context) || t.includes(want)) return P.pages[j];
  }
}
function pdfLight(P: PdfLive, p: PdfPageLive, want: string): boolean {
  const spans = [...(p.text?.querySelectorAll<HTMLElement>('span:not(.markedContent)') || [])];
  // the text layer's spans as one flat string, each character remembering its span
  let s = '', own: number[] = [];
  spans.forEach((sp, si) => { for (const ch of sp.textContent!.replace(/\s+/g, ' ')) { if (ch === ' ' && (!s || s.endsWith(' '))) continue; s += ch; own.push(si); } if (s && !s.endsWith(' ')) { s += ' '; own.push(-1); } });
  let h = s.indexOf(want); if (h < 0) h = s.indexOf(want.slice(0, 40));
  const hit = new Set<number>(); if (h >= 0) for (let c = h; c < h + want.length && c < own.length; c++) if (own[c] >= 0) hit.add(own[c]);
  const firstHit = hit.values().next().value;
  if (firstHit == null) return false;
  P.scroll.scrollTop = p.el.offsetTop - PDF_PAD + Math.max(0, spans[firstHit].offsetTop - 60);
  hit.forEach(si => spans[si].classList.add('pdf-hit')); setTimeout(() => hit.forEach(si => spans[si].classList.remove('pdf-hit')), 2200);
  return true;
}
// Manual find scrolls to the page once, then scrolls again only if it has a highlight to show.
export async function pdfFind(n: PdfNode, text: string, i: number, prefix = '', suffix = ''): Promise<boolean> {
  const P = live[n.id]?.pdf; if (!P) return false;
  const want = flat(text), p = await pdfLocate(n, P, want, i, prefix, suffix);
  if (!p || live[n.id]?.pdf !== P) return false;
  pdfGo(n, p.i, 0, true);
  await pdfDraw(n, P, p); if (live[n.id]?.pdf !== P) return false;
  for (let ready = p.textReady; ready; ready = p.textReady) {
    await ready;
    if (live[n.id]?.pdf !== P || !P.doc) return false;
    if (ready === p.textReady) break;
    if (!p.text) await pdfDraw(n, P, p);
  }
  if (live[n.id]?.pdf !== P || !P.doc) return false;
  pdfLight(P, p, want);
  return true;
}
interface PdfQuoteJump { id: string; owner: PdfLive; want: string; page?: PdfPageLive; clampedTop?: number; start(): Promise<void>; finish(): void }
export let pdfQuoteJump: PdfQuoteJump | null = null;
function pdfUnclampOnScroll(P: PdfLive) {
  const jump = pdfQuoteJump;
  if (jump?.owner === P && jump.clampedTop !== P.scroll.scrollTop) jump.clampedTop = undefined;
}
// Layout redraws the target even if clamping put it off screen. Only its current render can land the jump.
function pdfQuoteDraw(P: PdfLive) {
  const jump = pdfQuoteJump;
  if (jump?.owner !== P || !jump.page) return;
  const p = jump.page;
  if (!p.text && p.page) pdfTextLayer(P, p, p.page);
  if (p.textTask === null) pdfQuoteReady(P, p);
  else {
    // Give a find rejoining after cancellation its turn on the replacement layer first.
    const ready = p.textReady;
    void ready?.then(() => queueMicrotask(() => {
      if (pdfQuoteJump === jump && p.textReady === ready) pdfQuoteReady(P, p);
    }));
  }
}
function pdfQuoteReady(P: PdfLive, p: PdfPageLive) {
  const jump = pdfQuoteJump;
  if (jump?.owner !== P || jump.page !== p) return;
  try {
    if (!pdfLight(P, p, jump.want) && P.scroll.scrollTop === jump.clampedTop) P.scroll.scrollTop = p.el.offsetTop - PDF_PAD;
    P.scroll.focus({ preventScroll: true });
  } finally { jump.finish(); }
}
export function pdfJumpQuote(r: RefNode, n: PdfNode, onSettled?: () => void) {
  const P = live[n.id]?.pdf; if (!P) return;
  pdfQuoteJump?.finish();
  const jump: PdfQuoteJump = pdfQuoteJump = {
    id: n.id, owner: P, want: flat(r.text), start,
    finish() {
      if (pdfQuoteJump !== jump) return;
      pdfQuoteJump = null;
      onSettled?.();
    },
  };
  const current = () => pdfQuoteJump === jump;
  jumpNode(n, 1, start);
  async function start() {
    if (!current()) return;
    const P = jump.owner;
    const i = (r.src.page || 1) - 1;
    try {
      const p = await pdfLocate(n, P, jump.want, i, r.src.prefix || '', r.src.suffix || '', current);
      if (!current()) return;
      if (p) {
        jump.page = p;
        pdfGo(n, p.i, 0, true);
        pdfQuoteDraw(P);
        return;
      }
      pdfGo(n, i); toast('The quote is no longer in the PDF; here is the page it came from.');
      P.scroll.focus({ preventScroll: true });
    } catch (e) {
      if (current()) pdfError(n, P, e);
    }
    jump.finish();
  }
}
const PDF_FIND: { q: string; id: string; page: number } = { q: '', id: '', page: -1 };
export function pdfFindAsk(n: PdfNode) {
  const P = live[n.id]?.pdf; if (!P) return;
  ask('Find in ' + n.name, PDF_FIND.id === n.id ? PDF_FIND.q : '', async q => {
    q = flat(q); if (!q || live[n.id]?.pdf !== P || !P.doc) return;
    const again = PDF_FIND.id === n.id && PDF_FIND.q === q, start = again ? PDF_FIND.page + 1 : pdfWhere(n).page - 1;
    Object.assign(PDF_FIND, { q, id: n.id });
    try {
      for (let s = 0; s < P.pages.length; s++) {
        const j = (start + s) % P.pages.length, t = flat(await pdfPageText(n, j));
        if (live[n.id]?.pdf !== P) return;
        const k = t.toLowerCase().indexOf(q.toLowerCase()); if (k < 0) continue;
        if (!await pdfFind(n, t.slice(k, k + q.length), j) || live[n.id]?.pdf !== P) return;
        PDF_FIND.page = j;
        P.scroll.focus({ preventScroll: true });
        return toast(`p. ${j + 1}: found. / and Enter again for the next one.`);
      }
      toast(`"${q}" is not in ${n.name}.`);
    } catch (e) { pdfError(n, P, e); }
  });
}
// A peek: the place a link points at, drawn into an image card beside the PDF (so it can be kept, moved, copied or sent on)
export async function pdfPeek(n: PdfNode, dest: unknown, from: number) {
  const P = live[n.id]?.pdf; if (!P?.doc) return;
  try {
    const d = typeof dest === 'string' ? await P.doc.getDestination(dest) : dest as unknown[]; if (!Array.isArray(d)) return;
    const idx = typeof d[0] === 'object' && d[0] ? await P.doc.getPageIndex(d[0]) : Number(d[0]);
    const p = P.pages[idx]; if (!p) return;
    const page = await pdfPage(P, p); if (!page) return;
    const vp1 = page.getViewport({ scale: 1 }), xyz = (d[1] as { name?: string } | null)?.name === 'XYZ' && typeof d[3] === 'number';
    const y = xyz ? vp1.convertToViewportPoint(0, d[3] as number)[1] : 0, y0 = Math.max(0, Math.round(y - 14)), h = Math.min(280, p.ph - y0);
    const old = Object.values(S.nodes).find((m): m is ImageNode => m.kind === 'image' && m.at?.node === n.id && m.at.page === idx + 1 && Math.abs(m.at.y - y0) < 4);
    if (old) { jumpNode(old); return; }
    const sc = Math.min(3, 1400 / p.pw), vp = page.getViewport({ scale: sc }), full = document.createElement('canvas');
    full.width = Math.floor(vp.width); full.height = Math.floor(vp.height);
    await page.render({ canvasContext: full.getContext('2d')!, viewport: vp }).promise;
    const cut = document.createElement('canvas'); cut.width = full.width; cut.height = Math.max(1, Math.floor(h * sc));
    cut.getContext('2d')!.drawImage(full, 0, Math.floor(y0 * sc), full.width, cut.height, 0, 0, cut.width, cut.height); full.width = 0;
    const blob = await new Promise<Blob | null>(r => cut.toBlob(r, 'image/png')); if (!blob) throw new Error('could not draw the page');
    const stored = await imgStore({ data: blob, type: 'image/png', iw: cut.width, ih: cut.height }), sz = imgSize(cut.width, cut.height);
    const peeks = childrenOf(n.id, 'ref').filter(c => c.kind === 'image').length, w = 340, hh = Math.round(w * cut.height / cut.width) + HDR;
    const fromTop = P.pages[from] ? P.pages[from].el.offsetTop - P.scroll.scrollTop : 0;
    const img = addNode({ kind: 'image', name: uniqueName(`${n.name}-p${idx + 1}`, 'image'), ...stored, iw: cut.width, ih: cut.height, at: { node: n.id, page: idx + 1, y: y0 },
      in: n.in, x: n.x + n.w + 60, y: Math.round(n.y + HDR + clamp(fromTop, 0, n.h - 80) + peeks * 12), w: sz.w > w ? w : sz.w, h: sz.w > w ? hh : sz.h });
    S.edges.push({ id: uid('e'), from: n.id, to: img.id, type: 'ref' }); renderEdges(); dirty();
    toast(`${img.name}: a peek at p. ${idx + 1}. ⤴ goes there in the PDF.`);
  } catch (e) { toast('Could not show that place: ' + (e?.message || e)); }
}
export function peekGo(n: ImageNode) {
  const p = n.at && S.nodes[n.at.node] as PdfNode | undefined; if (!p || p.kind !== 'pdf') return toast('The PDF this peek came from is gone.');
  jumpNode(p, 1, () => { const P = live[p.id]?.pdf, pg = P?.pages[n.at!.page - 1]; pdfGo(p, n.at!.page - 1, pg ? n.at!.y / pg.ph : 0); P?.scroll.focus({ preventScroll: true }); });
}
// Prefer the PDF holding the keyboard, unless a control named a particular card.
function pdfKeyCard(id?: string): PdfNode | null {
  const a = document.activeElement?.closest<HTMLElement>('.node'),
    n = id === undefined ? (a?.dataset.id && S.nodes[a.dataset.id]) || activeNode() : S.nodes[id];
  return n?.kind === 'pdf' ? n : null;
}
function registerPdfKeys() {
  const step = (P: PdfLive, top: number) => { P.scroll.scrollBy({ top }); pdfUnclampOnScroll(P); };
  const screen = (P: PdfLive, dir: 1 | -1) => P.scroll.scrollBy({ top: dir * P.scroll.clientHeight * 0.9, behavior: reduceMotion ? 'auto' : 'smooth' });
  const commands: [`wb-pdf-${string}`, string, string[], (n: PdfNode, P: PdfLive) => void | Promise<void>][] = [
    ['wb-pdf-down', 'PDF: scroll down', ['j', '<down>'], (_, P) => step(P, 60)],
    ['wb-pdf-up', 'PDF: scroll up', ['k', '<up>'], (_, P) => step(P, -60)],
    ['wb-pdf-screen', 'PDF: scroll down a screen', ['SPC', '<next>'], (_, P) => screen(P, 1)],
    ['wb-pdf-screen-back', 'PDF: scroll up a screen', ['S-SPC', '<prior>'], (_, P) => screen(P, -1)],
    ['wb-pdf-next', 'PDF: next page', ['n'], n => pdfGo(n, pdfWhere(n).page)],
    ['wb-pdf-prev', 'PDF: previous page', ['p'], n => { const w = pdfWhere(n); pdfGo(n, w.y > 0.05 ? w.page - 1 : w.page - 2); }],
    ['wb-pdf-first', 'PDF: first page', ['g', '<home>'], n => pdfGo(n, 0)],
    ['wb-pdf-last', 'PDF: last page', ['G', '<end>'], (n, P) => pdfGo(n, P.pages.length - 1)],
    ['wb-pdf-quote', 'PDF: quote the selection', ['q'], async n => { await pdfQuote(n); }],
    ['wb-pdf-find', 'PDF: find in the active PDF…', ['/'], pdfFindAsk],
    ['wb-pdf-goto', 'PDF: go to a page number', ['#'], (n, P) =>
      ask(`Go to page (1–${P.pages.length})`, '', v => { const k = parseInt(v, 10); if (k >= 1) pdfGo(n, k - 1); })],
  ];
  for (const [name, doc, keys, command] of commands) {
    viewCommands.register(name, doc, id => {
      const n = pdfKeyCard(id), P = n && live[n.id]?.pdf;
      if (n && P) return command(n, P);
    }, { optional: 'string' }, () => !!pdfKeyCard());
    for (const key of keys) viewCommands.bind('pdf', key, name);
  }
}

// a PDF onto the board: a file on this host (`path`), or bytes from this device into the blob store
export function pdfFromPath(path: string, at: BoardPoint | null = null, extra: Partial<PdfNode> = {}): PdfNode {
  if (VIEW !== 'canvas') setView('canvas');
  const name = uniqueName(fsBase(path).replace(/\.pdf$/i, '') || 'paper', 'pdf');
  if (at) return addNode({ kind: 'pdf', name, path, x: Math.round(at.x - 260), y: Math.round(at.y - 340), w: 520, h: 680, ...extra });
  return newAt('pdf', { name, path, w: 520, h: 680, ...extra });
}
export const isPdfFile = (f: File) => f.type === 'application/pdf' || /\.pdf$/i.test(f.name || '');
export async function pdfsOnCanvas(files: Iterable<File>, at = pastePoint()): Promise<PdfNode[]> {
  const made: PdfNode[] = [], failed: string[] = [];
  if (clipboardHeld()) return made;
  for (const [i, f] of [...files].filter(isPdfFile).entries()) {
    try {
      if (f.size > IMG_MAX) throw new Error(`too large (${Math.round(f.size / 1048576)} MB, the limit is 32 MB); a file on the host opens at any size`);
      const r = await fetch(appPath('/api/blob'), { method: 'POST', redirect: 'manual', cache: 'no-store', headers: { 'Content-Type': 'application/pdf' }, body: f });
      const j = await r.json().catch(() => ({}));
      if (clipboardHeld()) return made;
      if (!r.ok) throw new Error(j.error || 'upload failed (HTTP ' + r.status + ')');
      if (j.type !== 'application/pdf') throw new Error('not a PDF');
      if (VIEW !== 'canvas') setView('canvas');
      made.push(addNode({ kind: 'pdf', name: uniqueName((f.name || 'paper').replace(/\.pdf$/i, ''), 'pdf'), blob: j.hash, x: Math.round(at.x - 260 + i * 30), y: Math.round(at.y - 340 + i * 30), w: 520, h: 680 }));
    } catch (e) { failed.push((f.name || 'PDF') + ': ' + (e?.message || e)); }
  }
  if (failed.length) toast('Not opened: ' + failed.join('; '), 6000);
  else if (made.length) toast(made.length === 1 ? `${made[0].name}: a PDF card. Select text and press ❝ (q) to quote it; links open peeks.` : `${made.length} PDF cards.`);
  return made;
}
export function pdfFromDevice() {
  const inp = Object.assign(el('input'), { type: 'file', accept: 'application/pdf,.pdf', multiple: true });
  inp.onchange = () => { if (inp.files!.length) pdfsOnCanvas(inp.files!, viewCenterWorld()); };
  inp.click();
}
// File-backed artifact: the HTML file is the source of truth; any agent (claude code, oh-my-pi, a script) writes it and the node republishes and reloads.
export async function artFromFile(n: ArtifactNode, signal?: AbortSignal): Promise<boolean> {
  const path = n.file!;
  const st = await (await fetch(appPath(`/api/stat?path=${encodeURIComponent(path)}`), { signal })).json();
  if (!st.exists) throw new Error('no such file');
  if (st.mtime === n.fileMtime && n.head) return false;
  const r = await fetch(appPath(`/api/cat?path=${encodeURIComponent(path)}&limit=6000000`), { signal }), j = await r.json();   // /api/cat answers {path, text, size}
  if (!r.ok) throw new Error(j.error || 'HTTP ' + r.status);
  if (j.text === '(binary file)') throw new Error('not a text file');
  const before = n.head;
  if (n.file !== path || S.nodes[n.id] !== n) return false;
  await artPublish(n, { html: j.text }, n.head ? undefined : n.capabilities, signal);   // an unchanged file keeps its head
  n.fileMtime = st.mtime; dirty();
  return n.head !== before;
}
export function artWatch(n: ArtifactNode) {
  if (!n.file || n._poll) return;
  let checking = false, missing = false;
  n._poll = setInterval(async () => {
    const L = live[n.id], path = n.file;
    if (!path || !L || S.nodes[n.id] !== n) { clearInterval(n._poll); n._poll = null; return; }
    if (checking) return;
    checking = true;
    try {
      const r = await fetch(appPath(`/api/stat?path=${encodeURIComponent(path)}`));
      if (!r.ok) return;
      const st = await r.json();
      if (S.nodes[n.id] !== n || n.file !== path) return;
      if (st.exists ? !missing && st.mtime === n.fileMtime : missing) return;
      missing = !st.exists;
      const before = n.head;
      await artMount(n, L); // withdraw the previous presentation as soon as stat detects a change
      if (n.head !== before) updateTitle(n);
    } catch {}
    finally { checking = false; }
  }, 2000);
}
export async function newArtifactFromFile(file: string) {
  file = String(file || '').trim(); if (!file) return null;
  const name = file.split('/').pop()!.replace(/\.html?$/i, '') || 'artifact';
  const n = newAt('artifact', { name, file, w: 640, h: 480, capabilities: { ...DEFAULT_CAPS }, db: { docs: {} } });
  artWatch(n);
  return n;
}

export function registerPdf(): void {
  registerPdfKeys();
  viewCommands.register('wb-pdf-from-device', 'Open a PDF from this device…', onCanvas(pdfFromDevice));
  viewCommands.register('wb-pdf-from-host', 'Open a PDF on the host…', () => askName('Path of the PDF on the host', '', p => pdfFromPath(p.trim())));
  viewCommands.register('wb-pdf-peek', 'Show an internal PDF link’s destination in a new card', async value => {
    if (value === undefined) return;
    const [id, from, dest] = JSON.parse(value) as unknown[];
    const n = typeof id === 'string' && S.nodes[id];
    if (n && n.kind === 'pdf' && typeof from === 'number' && Number.isSafeInteger(from) && from >= 0) await pdfPeek(n, dest, from);
  }, { optional: 'string' }, () => false);
  // start watching file-backed artifacts that were on the board at load, and new ones as they mount
  AGENT_TOOLS.push(
    { name: 'open_web', description: 'Open a web page as a browser-window node on the canvas.', inputSchema: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] }, run: ({ url }: { url: string }) => { if (!normUrl(url)) throw new Error('only http and https URLs open in a web node'); const n = newWeb(url); return `opened ${n.name}`; } },
    { name: 'artifact_from_file', description: 'Show an HTML file as an artifact node that reloads whenever the file changes. The file declares the capabilities it may ask for with <meta name="wb-capabilities" content="db brain">.', inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] }, run: async ({ path }: { path: string }) => { const n = await newArtifactFromFile(path); if (!n) throw new Error('an HTML file path is required'); return `showing ${path} as ${n.name}`; } },
  );
}
