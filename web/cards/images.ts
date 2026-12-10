import { dirty } from '../board/persistence';
import { INFO } from '../board/rpc';
import { s2w } from '../canvas/camera';
import { activate, dragWith, place } from '../canvas/cards';
import { hashSeed, renderEdges, renderLinks } from '../canvas/edges';
import { renderInk, strokeWorldPts } from '../canvas/ink';
import { relayout } from '../canvas/layout';
import { addNode, type AddNodeArg, removeNode, viewCenterWorld } from '../canvas/nodes';
import { clearDrop, dropInto, hoverDrop, pickChip, pickClear, PICKED, pickToggle, renderPicked, SEL } from '../canvas/selection';
import { addShape, arrowEnds, removeShape, renderShapes, SHAPE_TOOLS } from '../canvas/shapes';
import { webUrlOk } from './create';
import { isPdfFile, pdfsOnCanvas, pdfUrl } from './pdf';
import { clamp, clipboardHeld, el, HDR, store, uid } from '../core/dom';
import { BOOTED, clean, FR, inkColor, S, tool, viewport } from '../core/state';
import { frBufOf } from '../pages/edwin';
import { deskColumnsAfter } from '../places/desks';
import { activeNode } from '../shell/actions';
import { toast } from '../shell/chrome';
import { keyContext } from '../shell/keyboard';
import { onCanvas } from '../shell/palette';
import { viewCommands } from '../shell/view-commands';
import { setView, VIEW } from '../views/switch';

// ================================================================ images and the clipboard on the canvas (F-A32)
// An image pasted or dropped on the canvas is an `image` card. Served by wb-web, the bytes go to POST /api/blob and the
// card keeps only their sha256 (`blob`), shown from /blob/<hash>. PNG,
// JPEG, GIF, WebP and AVIF go as they are; any other image the browser can draw (BMP, SVG, TIFF on Safari) is redrawn
// as a PNG first, so the server only ever holds raster bytes.
export const IMG_RAW = /^image\/(png|jpeg|gif|webp|avif)$/, IMG_MAX = 32 << 20;
export const imgUrl = (n: { blob?: unknown; src?: unknown }): string => typeof n.blob === 'string' && /^[0-9a-f]{64}$/.test(n.blob) ? '/blob/' + n.blob
  : typeof n.src === 'string' && /^data:image\/(png|jpeg|gif|webp|avif);base64,[A-Za-z0-9+/=]+$/.test(n.src) ? n.src : '';
function imgLoad(url: string): Promise<HTMLImageElement> { return new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = () => rej(new Error('the browser cannot read this image')); i.src = url; }); }
async function imgRedraw(blob: Blob, type = 'image/png') {
  const url = URL.createObjectURL(blob);
  try {
    const i = await imgLoad(url), w = i.naturalWidth || 800, h = i.naturalHeight || 600, cv = document.createElement('canvas');
    cv.width = w; cv.height = h; cv.getContext('2d')!.drawImage(i, 0, 0, w, h);
    const out = await new Promise<Blob | null>(r => cv.toBlob(r, type));
    if (!out) throw new Error('could not redraw the image');
    return { data: out, iw: w, ih: h };
  } finally { URL.revokeObjectURL(url); }
}
/* An image ready to store: its bytes, their type and its natural size. */
type ImgPrepared = { data: Blob; type: string; iw: number; ih: number };
async function imgPrepare(file: File): Promise<ImgPrepared> {
  if (!IMG_RAW.test(file.type)) { const r = await imgRedraw(file); return { ...r, type: 'image/png' }; }
  const url = URL.createObjectURL(file);
  try { const i = await imgLoad(url); return { data: file, type: file.type, iw: i.naturalWidth, ih: i.naturalHeight }; } finally { URL.revokeObjectURL(url); }
}
export async function imgStore(p: ImgPrepared) {
  if (p.data.size > IMG_MAX) throw new Error(`too large (${Math.round(p.data.size / 1048576)} MB, the limit is 32 MB)`);
  const r = await fetch('/api/blob', { method: 'POST', redirect: 'manual', cache: 'no-store', headers: { 'Content-Type': p.type }, body: p.data });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || 'upload failed (HTTP ' + r.status + ')');
  return { blob: j.hash, mime: j.type };
}
// a card that shows the image whole: at most 640 × 480 on the board, never narrower than 160
export function imgSize(iw: number, ih: number): BoardSize {
  iw = iw || 480; ih = ih || 360;
  const k = Math.min(1, 640 / iw, 480 / ih), w = Math.max(160, Math.round(iw * k));
  return { w, h: clamp(Math.round(w * ih / iw), 60, 640) + HDR };
}
export function uniqueName(base: string, kind: NodeKind): string {
  const taken = new Set(Object.values(S.nodes).filter(m => m.kind === kind).map(m => m.name));
  let name = clean(base), i = 2; while (taken.has(name)) name = clean(base) + '-' + i++;
  return name;
}
// where a paste lands: under the pointer while it is over the canvas, else the middle of the view
const POINTER = { x: 0, y: 0, in: false };
export function pastePoint(): BoardPoint {
  if (!POINTER.in) return viewCenterWorld();
  const r = viewport.getBoundingClientRect(); return s2w(POINTER.x - r.left, POINTER.y - r.top);
}
export async function imagesOnCanvas(files: Iterable<File>, at = pastePoint()): Promise<BoardNode[]> {
  if (clipboardHeld()) return [];
  const list = [...files].filter(f => f && /^image\//.test(f.type));
  if (!list.length) return [];
  if (VIEW !== 'canvas') setView('canvas');
  toast(list.length === 1 ? 'Adding the image…' : `Adding ${list.length} images…`);
  const made: BoardNode[] = [], failed: string[] = [];
  for (const [i, f] of list.entries()) {
    try {
      const p = await imgPrepare(f);
      if (clipboardHeld()) return made;
      const stored = await imgStore(p);
      if (clipboardHeld()) return made;
      const sz = imgSize(p.iw, p.ih);
      const base = String(f.name || '').replace(/\.[A-Za-z0-9]+$/, '');
      const name = uniqueName(base && !/^image$/i.test(base) ? base : 'image' + (Object.values(S.nodes).filter(m => m.kind === 'image').length + 1), 'image');
      made.push(addNode({ kind: 'image', name, ...stored, iw: p.iw, ih: p.ih, x: Math.round(at.x - sz.w / 2 + i * 24), y: Math.round(at.y - sz.h / 2 + i * 24), w: sz.w, h: sz.h }));
    } catch (e) { failed.push((f.name || 'image') + ': ' + (e?.message || e)); }
  }
  if (made.length) { pickClear(); for (const n of made) pickToggle(n.id, true); activate(made[made.length - 1].id); }
  if (failed.length) toast('Not added: ' + failed.join('; '), 6000);
  else toast(made.length === 1 ? `${made[0].name}: an image card. The pen draws on it; Ctrl-C copies it.` : `${made.length} image cards.`);
  return made;
}
export function mountImage(n: ImageNode, L: LiveEntry) {
  const img = el('img', 'img-card') as HTMLImageElement & { onerror: () => void }, note = el('div', 'img-note');
  img.alt = n.name; img.draggable = false; img.decoding = 'async'; note.hidden = true;
  img.onerror = () => { note.hidden = false; note.textContent = n.blob ? 'The image is not on this server (' + String(n.blob).slice(0, 12) + '…).' : 'No image.'; };
  img.onload = () => { note.hidden = true; if (!n.iw && img.naturalWidth) { n.iw = img.naturalWidth; n.ih = img.naturalHeight; dirty(); } };
  L.body!.append(img, note); L.img = img;
  const u = imgUrl(n); if (u) img.src = u; else img.onerror();
  // the picture has no inside to click into, so with the select tool it is a handle like the header
  L.body!.addEventListener('pointerdown', ev => {
    if (tool !== 'select' || ev.button !== 0 || ev.shiftKey) return;
    ev.preventDefault(); activate(n.id);
    const moved = { x: n.x, y: n.y };
    dragWith(ev, L.body!, [n], e => { place(n); renderLinks(); hoverDrop(e, n); }, e => { if (n.x !== moved.x || n.y !== moved.y) { dropInto(n, e); deskColumnsAfter(n); } else clearDrop(); });
  });
}
async function imageBlobOf(n: { blob?: unknown; src?: unknown }): Promise<Blob> {
  const u = imgUrl(n); if (!u) throw new Error('no image');
  const r = await fetch(u); if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.blob();
}
export async function imageOpen(n: ImageNode) {
  if (n.blob && imgUrl(n)) { window.open(imgUrl(n), '_blank', 'noopener'); return; }
  try { const u = URL.createObjectURL(await imageBlobOf(n)); window.open(u, '_blank', 'noopener'); setTimeout(() => URL.revokeObjectURL(u), 60000); } catch (e) { toast('Cannot open the image: ' + (e?.message || e)); }
}
// the image itself on the system clipboard, as PNG (the one image type every browser writes), for another program, with
// its URL as the text side; the board remembers the card under that text, so a paste back here is the same card (clipRecall)
const imgClipText = (n: { blob?: string; name: string }): string => n.blob ? location.origin + '/blob/' + n.blob : n.name;
export function imageCopy(n: ImageNode | CopiedCard, quiet?: boolean): Promise<boolean> {
  if (clipboardHeld()) return Promise.resolve(false);
  if (!navigator.clipboard?.write || typeof ClipboardItem === 'undefined') { if (!quiet) toast('This browser cannot put images on the clipboard; ↗ opens the image to copy it from there.', 5000); return Promise.resolve(false); }
  const text = imgClipText(n), c: CopiedCard = { id: n.id, kind: 'image', name: n.name, x: n.x, y: n.y, w: n.w, h: n.h };
  for (const k of COPY_FIELDS.image) if (n[k as keyof typeof n] !== undefined) c[k] = n[k as keyof typeof n];
  clipRemember(text, { v: 1, cards: [c], strokes: [], shapes: [], edges: [] });
  const png = imageBlobOf(n).then(b => b.type === 'image/png' ? b : imgRedraw(b).then(r => r.data));
  return navigator.clipboard.write([new ClipboardItem({ 'image/png': png, 'text/plain': new Blob([text], { type: 'text/plain' }) })]).then(
    () => { toast(`${n.name}: the image is on the clipboard (PNG). Paste it into another program, or here.`); return true; },
    e => { if (!quiet) toast('Could not copy the image: ' + (e?.message || e)); return false; });
}
export function imageNatural(n: ImageNode) {
  if (!n.iw || !n.ih) return toast('The image has not loaded yet.');
  n.w = n.iw; n.h = n.ih + HDR; place(n); if (n.in && S.nodes[n.in]) relayout(S.nodes[n.in], true); renderEdges(); dirty();
}

// Copy, cut and paste on the board. Ctrl-C/V/X (Cmd on a Mac) are canvas keymap rows whose commands give the key back
// to the browser, so its copy, cut and paste events come here. They are the board's only when the keyboard is on the
// board: a shell, a page, a text field or a frame keeps its own clipboard.
const WB_MIME = 'application/x-workbench-items';
// kinds a copy duplicates, and the fields each keeps; a live card (shell, agent, artifact) or a folder is not copied
const COPY_FIELDS: { image: string[]; sketch: string[]; web: string[]; ref: string[]; buffer: string[] } & Partial<Record<NodeKind, string[]>> = { image: ['blob', 'src', 'mime', 'iw', 'ih', 'at'], sketch: [], web: ['url'], ref: ['text', 'src', 'srcLabel'], buffer: ['text'],
  pdf: ['path', 'blob', 'src', 'pos', 'pages'] };
// The last copy, by its text side, for the clipboards that carry no board items: the async clipboard (the palette's paste)
// and the system clipboard after an image copy, which holds the PNG and the text only. Per device, so another tab of
// this browser pastes it too; a text that matches nothing pastes as text.
const clipKey = () => 'wb-clip-' + (INFO?.host || location.host);
function clipRemember(text: string, items: ClipItems): void { if (text) store.set(clipKey(), JSON.stringify({ text, items })); }
export function clipRecall(text: string): ClipItems | null { if (!text) return null; try { const c = JSON.parse(store.get(clipKey())!); return c && c.text === text ? c.items : null; } catch { return null; } }
function canvasClipOk(): boolean {
  if (!S || !BOOTED || VIEW !== 'canvas' || clipboardHeld()) return false;
  const c = keyContext(); return !c.transient && (!c.interior || c.interior === 'control');
}
export function copyItems(): null | { items?: undefined; skipped: BoardNode[] } | { items: ClipItems; text: string; skipped: BoardNode[]; ids: string[] } {
  let ids = [...PICKED].filter(id => S.nodes[id]);
  const strokes = S.strokes.filter(x => SEL.strokes.has(x.id)), shapes = S.shapes.filter(x => SEL.shapes.has(x.id));
  if (!ids.length && !strokes.length && !shapes.length) { const a = activeNode(); if (!a) return null; ids = [a.id]; }
  const cards: CopiedCard[] = [], skipped: BoardNode[] = [], texts: string[] = [], ok = new Set<string>();
  for (const id of ids) {
    const n = S.nodes[id], keep = COPY_FIELDS[n.kind];
    if (!keep) { skipped.push(n); continue; }
    const c: CopiedCard = { id: n.id, kind: n.kind, name: n.name, x: n.x, y: n.y, w: n.w, h: n.h };
    if (Array.isArray(n.tags)) c.tags = n.tags.slice();
    for (const k of keep) if (n[k as keyof typeof n] !== undefined) c[k] = JSON.parse(JSON.stringify(n[k as keyof typeof n]));
    if (n.kind === 'buffer') { const t = FR.on && n.buf ? frBufOf(n)?.text : n.buf ? null : n.text; if (t == null) { skipped.push(n); continue; } c.text = t; }
    cards.push(c); ok.add(id);
    texts.push(n.kind === 'image' ? imgClipText(n) : n.kind === 'web' ? n.url || '' : n.kind === 'buffer' || n.kind === 'ref' ? c.text || '' : n.kind === 'pdf' ? n.path || n.name : n.name);
  }
  // ink: the copied cards' own (not ink anchored to a page's lines), and the selected loose ink in board coordinates
  const ink: Stroke[] = [];
  for (const x of S.strokes) if (x.owner && ok.has(x.owner) && !x.aid) ink.push({ ...x });
  for (const x of strokes) if (!(x.owner && ok.has(x.owner)) && !x.aid) ink.push({ ...x, owner: null, pts: strokeWorldPts(x) as Stroke['pts'] });
  const shapeIds = new Set(shapes.map(s => s.id)), sh: Shape[] = [];
  for (const s of shapes) {
    const c: Shape = JSON.parse(JSON.stringify(s));
    if (s.type === 'arrow') {   // an end bound to something not copied stays where it is drawn now
      const e = arrowEnds(s);
      if (c.a && !ok.has(c.a.id) && !shapeIds.has(c.a.id)) { c.x1 = e.x1; c.y1 = e.y1; delete c.a; }
      if (c.b && !ok.has(c.b.id) && !shapeIds.has(c.b.id)) { c.x2 = e.x2; c.y2 = e.y2; delete c.b; }
    }
    sh.push(c); if (s.text) texts.push(s.text);
  }
  // an arrow drawn between two copied cards comes along like an edge, picked or not
  for (const s of S.shapes) if (s.type === 'arrow' && !shapeIds.has(s.id) && s.a && s.b && ok.has(s.a.id) && ok.has(s.b.id)) { sh.push(JSON.parse(JSON.stringify(s))); shapeIds.add(s.id); if (s.text) texts.push(s.text); }
  const edges = S.edges.filter(e => ok.has(e.from) && ok.has(e.to)).map(e => ({ ...e }));
  if (!cards.length && !ink.length && !sh.length) return { skipped };
  return { items: { v: 1, cards, strokes: ink, shapes: sh, edges }, text: texts.filter(Boolean).join('\n\n'), skipped, ids: [...ok] };
}
function clipNote(skipped: BoardNode[]): string {
  if (!skipped.length) return '';
  const kinds = [...new Set(skipped.map(n => n.kind === 'frame' ? 'folders' : n.kind === 'buffer' ? 'pages not loaded yet' : n.kind === 'artifact' ? 'artifacts' : 'live sessions (⑂ branches one)'))];
  return ` Not copied: ${skipped.length} (${kinds.join(', ')}).`;
}
function clipCopy(ev: ClipboardEvent, cut: boolean) {
  if (!canvasClipOk() || !ev.clipboardData) return;
  const sel = getSelection(); if (sel && !sel.isCollapsed && String(sel).trim()) return;   // selected text copies as text
  const got = copyItems(); if (!got) return;
  ev.preventDefault();
  if (!got.items) { toast('Nothing to copy.' + clipNote(got.skipped)); return; }
  const it = got.items;
  ev.clipboardData.setData(WB_MIME, JSON.stringify(it, (k, v) => k.startsWith('_') ? undefined : v));
  ev.clipboardData.setData('text/plain', got.text); clipRemember(got.text, it);
  const parts: string[] = []; if (it.cards.length) parts.push(it.cards.length + (it.cards.length === 1 ? ' card' : ' cards')); if (it.strokes.length) parts.push(it.strokes.length + ' strokes'); if (it.shapes.length) parts.push(it.shapes.length + (it.shapes.length === 1 ? ' shape' : ' shapes'));
  if (cut) {
    const gone = new Set(it.strokes.map(x => x.id)), owners = new Set(S.strokes.filter(x => gone.has(x.id)).map(x => x.owner || null));
    S.strokes = S.strokes.filter(x => !gone.has(x.id)); owners.forEach(o => renderInk(o));
    for (const s of it.shapes) removeShape(s.id);
    for (const id of got.ids) if (S.nodes[id]) removeNode(id);
    pickClear(); dirty();
  }
  // one image with nothing drawn on it also goes on the system clipboard as the image, for another program
  const one = it.cards.length === 1 && !it.strokes.length && !it.shapes.length && it.cards[0].kind === 'image' ? it.cards[0] : null;
  if (one && !cut) imageCopy(one, true).then(done => { if (!done) toast(`Copied ${parts.join(', ')}.${clipNote(got.skipped)}`); });
  else toast(`${cut ? 'Cut' : 'Copied'} ${parts.join(', ')}.${clipNote(got.skipped)}`, got.skipped.length ? 5000 : 2600);
}
// what a paste holds, in order: cards copied on a board, image files, then text
export function pasteData(dt: DataTransfer, at = pastePoint()): boolean {
  const items = dt.getData(WB_MIME);
  if (items) { try { if (pasteItems(JSON.parse(items), at)) return true; } catch {} }
  const text = dt.getData('text/plain'), mine = clipRecall(text);
  if (mine && pasteItems(mine, at)) return true;
  const files = [...(dt.files || [])].filter(f => /^image\//.test(f.type)), docs = [...(dt.files || [])].filter(isPdfFile);
  if (docs.length) pdfsOnCanvas(docs, at);
  if (files.length) imagesOnCanvas(files, at);
  if (files.length || docs.length) return true;
  if (text && text.trim()) { pasteText(text, at); return true; }
  return false;
}
// a lone http(s) URL becomes a web card, one short line a text label, anything longer a page
export function pasteText(text: string, at = pastePoint()) {
  const t = text.replace(/\r\n?/g, '\n').trim();
  if (VIEW !== 'canvas') setView('canvas');
  if (/^https?:\/\/\S+$/.test(t) && webUrlOk(t)) {
    const n = addNode({ kind: 'web', url: t, name: t.replace(/^https?:\/\//, '').split('/')[0], x: Math.round(at.x - 360), y: Math.round(at.y - 260), w: 720, h: 520 });
    toast(`${n.name}: a web card.`); return n;
  }
  if (!t.includes('\n') && t.length <= 120) {
    const s = addShape({ type: 'text', x: 0, y: Math.round(at.y - 14), text: t }); s.x = Math.round(at.x - s.w! / 2); renderShapes(); dirty();
    pickClear(); SEL.shapes.add(s.id); renderPicked(); pickChip(); return s;
  }
  const first = t.split('\n').find(l => l.trim())!.replace(/^#+\s*/, '').trim().slice(0, 40);
  const n = addNode({ kind: 'buffer', name: uniqueName(first || 'pasted', 'buffer'), text: t + '\n', x: Math.round(at.x - 230), y: Math.round(at.y - 160), w: 460, h: 320 });
  toast(`${n.name}: a page with the pasted text.`); return n;
}
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
export function pasteItems(p: ClipItems | null, at = pastePoint()) {
  if (!p || p.v !== 1) return null;
  const cards = (Array.isArray(p.cards) ? p.cards : []).filter(c => c && COPY_FIELDS[c.kind] && [c.x, c.y, c.w, c.h].every(finite));
  const okPts = (x: Stroke) => x && Array.isArray(x.pts) && x.pts.length && x.pts.every(q => Array.isArray(q) && finite(q[0]) && finite(q[1]));
  const ink = (Array.isArray(p.strokes) ? p.strokes : []).filter(okPts);
  const shapes = (Array.isArray(p.shapes) ? p.shapes : []).filter(s => s && SHAPE_TOOLS.has(s.type) && (s.type === 'arrow' ? [s.x1, s.y1, s.x2, s.y2] : [s.x, s.y, s.w, s.h]).every(finite));
  const boxes = [...cards.map(c => [c.x, c.y, c.x + c.w, c.y + c.h]),
    ...shapes.map(s => s.type === 'arrow' ? [Math.min(s.x1!, s.x2!), Math.min(s.y1!, s.y2!), Math.max(s.x1!, s.x2!), Math.max(s.y1!, s.y2!)] : [s.x, s.y, s.x + s.w, s.y + s.h]),
    ...ink.filter(x => !x.owner || !cards.some(c => c.id === x.owner)).map(x => { const xs = x.pts.map(q => q[0]), ys = x.pts.map(q => q[1]); return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]; })];
  if (!boxes.length) return null;
  if (VIEW !== 'canvas') setView('canvas');
  const x0 = Math.min(...boxes.map(b => b[0])), y0 = Math.min(...boxes.map(b => b[1])), x1 = Math.max(...boxes.map(b => b[2])), y1 = Math.max(...boxes.map(b => b[3]));
  const dx = Math.round(at.x - (x0 + x1) / 2), dy = Math.round(at.y - (y0 + y1) / 2), map = new Map<string, string>();
  pickClear();
  for (const c of cards) {
    const n: ClipCardFields = { kind: c.kind, name: uniqueName(String(c.name || c.kind), c.kind), x: Math.round(c.x + dx), y: Math.round(c.y + dy), w: clamp(Math.round(c.w), 60, 8000), h: clamp(Math.round(c.h), 40, 8000) };
    if (Array.isArray(c.tags)) n.tags = c.tags.filter(t => typeof t === 'string');
    for (const k of COPY_FIELDS[c.kind]!) if (c[k] !== undefined) n[k] = c[k];
    if (n.kind === 'image' && !imgUrl(n)) continue;
    if (n.kind === 'pdf' && !pdfUrl(n as PdfNode)) continue;
    if (n.kind === 'web' && !webUrlOk(n.url!)) n.url = '';
    if ((n.kind === 'buffer' || n.kind === 'ref') && typeof n.text !== 'string') n.text = '';
    addNode(n as AddNodeArg); map.set(c.id, n.id!); pickToggle(n.id!, true);
  }
  const owners = new Set<string | null | undefined>();
  for (const x of ink) {
    const owner = x.owner ? map.get(x.owner) : null;
    if (x.owner && !owner) continue;
    const s = { id: uid('s'), color: typeof x.color === 'string' ? x.color : inkColor, size: finite(x.size) ? x.size : undefined, sim: !!x.sim, owner,
      pts: x.pts.map(q => owner ? [q[0], q[1], finite(q[2]) ? q[2] : 0.5] : [q[0] + dx, q[1] + dy, finite(q[2]) ? q[2] : 0.5]) };
    S.strokes.push(s as Stroke); owners.add(owner); if (!owner) SEL.strokes.add(s.id);
  }
  const shapeMap = new Map(shapes.map(s => [s.id, uid('sh')]));
  for (const s of shapes) {
    const c = { ...s, id: shapeMap.get(s.id)! }; c.seed = hashSeed(c.id); delete c.in;   // folders are not copied: a pasted shape stands loose
    if (s.type === 'arrow') {
      Object.assign(c, { x1: s.x1! + dx, y1: s.y1! + dy, x2: s.x2! + dx, y2: s.y2! + dy });
      for (const e of ['a', 'b'] as const) { const to = s[e] && (map.get(s[e].id) || shapeMap.get(s[e].id)); if (to) c[e] = { ...s[e]!, id: to }; else delete c[e]; }
    } else Object.assign(c, { x: s.x + dx, y: s.y + dy });
    S.shapes.push(c); SEL.shapes.add(c.id);
  }
  for (const e of Array.isArray(p.edges) ? p.edges : []) if (map.has(e.from) && map.has(e.to)) S.edges.push({ id: uid('e'), from: map.get(e.from)!, to: map.get(e.to)!, type: e.type });
  owners.forEach(o => renderInk(o)); renderShapes(); renderEdges(); renderPicked(); pickChip(); dirty();
  const parts: string[] = []; if (map.size) parts.push(map.size + (map.size === 1 ? ' card' : ' cards')); if (ink.length) parts.push(ink.length + ' strokes'); if (shapes.length) parts.push(shapes.length + (shapes.length === 1 ? ' shape' : ' shapes'));
  toast('Pasted ' + parts.join(', ') + '.');
  return { cards: [...map.values()], shapes: [...shapeMap.values()] };
}
// the palette's way in (a touch screen has no Ctrl-V, and Safari fires no paste on the board): the async clipboard
export async function pasteFromClipboard() {
  if (clipboardHeld()) return;
  if (!navigator.clipboard?.read) {
    try { const t = await navigator.clipboard.readText(); if (clipboardHeld()) return; const mine = clipRecall(t); if (mine && pasteItems(mine)) return; if (t.trim()) return pasteText(t); } catch {}
    return toast('This browser does not let the page read the clipboard. Press Ctrl-V (⌘V) on the board instead.', 5000);
  }
  let items: ClipboardItem[]; try { items = await navigator.clipboard.read(); } catch { return toast('Clipboard read is not allowed here. Press Ctrl-V (⌘V) on the board instead.', 5000); }
  if (clipboardHeld()) return;
  let firstText = '';
  for (const it of items) if (it.types.includes('text/plain')) {
    const text = await (await it.getType('text/plain')).text();
    if (clipboardHeld()) return;
    const mine = clipRecall(text);
    if (mine && pasteItems(mine)) return;
    if (!firstText && text.trim()) firstText = text;
  }
  const files: File[] = [];
  for (const it of items) { const t = it.types.find(x => /^image\//.test(x)); if (t) files.push(new File([await it.getType(t)], 'image', { type: t })); }
  if (clipboardHeld()) return;
  if (files.length) return imagesOnCanvas(files);
  if (firstText) return pasteText(firstText);
  toast('The clipboard holds no image or text.');
}
export function imageFromFile() {
  const inp = Object.assign(el('input'), { type: 'file', accept: 'image/*', multiple: true });
  inp.onchange = () => { if (inp.files!.length) imagesOnCanvas(inp.files!, viewCenterWorld()); };
  inp.click();
}

export function registerImages(): void {
  viewCommands.register('wb-image-from-file', 'New image from a file…', onCanvas(imageFromFile));
  viewCommands.register('wb-canvas-paste', 'Paste onto the canvas: an image, text or copied cards', async () => {
    if (clipboardHeld()) return;
    if (VIEW !== 'canvas') setView('canvas');
    await pasteFromClipboard();
  });
  viewport.addEventListener('pointermove', e => { POINTER.x = e.clientX; POINTER.y = e.clientY; POINTER.in = true; }, { passive: true });
  viewport.addEventListener('pointerleave', () => { POINTER.in = false; });
  // drop image and PDF files on the canvas; any other file is refused here, not opened by the browser in place of the board
  viewport.addEventListener('dragover', e => { if (VIEW === 'canvas' && [...(e.dataTransfer?.types || [])].includes('Files')) { e.preventDefault(); e.dataTransfer!.dropEffect = 'copy'; } });
  viewport.addEventListener('drop', e => {
    if (VIEW !== 'canvas' || ![...(e.dataTransfer?.types || [])].includes('Files')) return;
    e.preventDefault();
    const files = [...e.dataTransfer!.files].filter(f => /^image\//.test(f.type)), docs = [...e.dataTransfer!.files].filter(isPdfFile);
    if (!files.length && !docs.length) return toast('Only images and PDFs can be dropped on the canvas.');
    const r = viewport.getBoundingClientRect(), at = s2w(e.clientX - r.left, e.clientY - r.top);
    if (docs.length) pdfsOnCanvas(docs, at);
    if (files.length) imagesOnCanvas(files, docs.length ? { x: at.x + 40, y: at.y + 40 } : at);
  });
  document.addEventListener('copy', ev => clipCopy(ev, false));
  document.addEventListener('cut', ev => clipCopy(ev, true));
  document.addEventListener('paste', ev => { if (canvasClipOk() && ev.clipboardData && pasteData(ev.clipboardData)) ev.preventDefault(); });
}
