import { dirty } from '../board/persistence';
import { pathD, renderInk, strokeOpts, strokeWorldPts } from '../canvas/ink';
import { setTool } from '../canvas/input';
import { newAt } from '../canvas/nodes';
import { SEL } from '../canvas/selection';
import { $, clipboardHeld, el, V } from '../core/dom';
import { S } from '../core/state';
import { toast } from '../shell/chrome';
import { confirmBoardRemoval } from '../shell/confirm';
import { runCommand } from '../shell/view-commands';

// ------------------------------------------------------------------ node kinds around terminals: browser, artifacts, sketch
// Browser window: a page in a frame. Sites that send X-Frame-Options or a frame-ancestors CSP stay blank; ↗ opens them outside.
// Only http(s) pages: a javascript: or data: URL from a board or a tool would run script (SEC-1).
export const webUrlOk = (u: string): boolean => { try { return /^https?:$/.test(new URL(u).protocol); } catch { return false; } };
export function normUrl(u: string): string {
  u = String(u || '').trim();
  if (!u || /^(?:javascript|data):/i.test(u)) return '';
  // A DNS name followed by a numeric port also looks like a URI scheme.
  if (/^[a-z\d.-]+:\d+(?:[/?#]|$)/i.test(u) || !/^[a-z][a-z\d+.-]*:/i.test(u)) u = 'https://' + u;
  return webUrlOk(u) ? u : '';
}
export function newWeb(url: string) {
  const u = normUrl(url); const name = u ? u.replace(/^https?:\/\//, '').split('/')[0] : 'web';
  return newAt('web', { url: u, name, w: 720, h: 520 });
}
export function mountWeb(n: WebNode, L: LiveEntry) {
  const bar = el('form', 'web-bar'); const inp = el('input'); inp.type = 'text'; inp.value = n.url || ''; inp.placeholder = 'https://'; inp.spellcheck = false;
  const go = el('button'); go.type = 'submit'; go.textContent = 'Go';
  const out = el('button'); out.type = 'button'; out.textContent = '↗'; out.title = 'Open in a browser tab';
  bar.append(inp, go, out);
  const f = el('iframe', 'web-frame'); f.title = n.name; f.setAttribute('referrerpolicy', 'no-referrer');
  f.setAttribute('sandbox', 'allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-pointer-lock allow-modals');
  const note = el('div', 'web-note'); note.textContent = 'Blank? That site refuses to be framed; ↗ opens it in a tab.';
  L.body!.append(bar, f, note); L.frame = f; L.urlInput = inp; L.note = note;
  inp.addEventListener('pointerdown', e => e.stopPropagation());
  bar.onsubmit = e => { e.preventDefault(); e.stopPropagation(); runCommand('wb-web-go', n.id); };
  out.onclick = e => { e.stopPropagation(); runCommand('wb-web-open', n.id); };
  webGo(n, L);
}
export function webGo(n: WebNode, L: LiveEntry) {
  const f = L.frame as HTMLIFrameElement | undefined; if (!f) return;
  const ok = webUrlOk(n.url);
  L.note!.textContent = n.url && !ok ? 'Refused: only http and https pages open in a web card.' : 'Blank? That site refuses to be framed; ↗ opens it in a tab.';
  if (!ok) { f.removeAttribute('src'); return; }
  f.src = n.url;
}
// Sketch: a card the pen writes on. Ink attaches to the node (existing stroke model), so it moves and nests with it.
export function newSketch() {
  const n = newAt('sketch', { w: 480, h: 360 });
  if (typeof setTool === 'function') setTool('pen');
  return n;
}
export function mountSketch(n: SketchNode, L: LiveEntry) { if (!$('.sk-hint', L.body)) { const h = el('div', 'sk-hint'); h.textContent = 'Write or draw here with the pen tool.'; L.body!.append(h); } }
export function sketchClear(n: SketchNode): void {
  const strokes = S.strokes.filter(x => x.owner === n.id);
  if (!strokes.length) return;
  confirmBoardRemoval({ title: 'Clear sketch ink?', message: `Remove the ink on ${n.name}. The card stays.`, confirm: 'Clear ink' }, () => {
    if (S.nodes[n.id] !== n) return false;
    let i = 0;
    for (const stroke of S.strokes) if (stroke.owner === n.id && stroke !== strokes[i++]) return false;
    return i === strokes.length;
  }, () => {
    S.strokes = S.strokes.filter(x => x.owner !== n.id); renderInk(n.id); dirty(); toast('Ink cleared');
  });
}
// Copy as PNG / Copy as SVG (F-A42): a sketch card's ink, or the selected strokes, on the system clipboard for another
// program (Krita takes either; Inkscape and the browser take the SVG). Both draw the ink as the board draws it (the
// perfect-freehand outline of each stroke) in the light theme's ink colours, on a transparent ground, cut to the ink
// with a margin. The PNG is drawn at twice the board's scale. An SVG goes as image/svg+xml where the browser writes
// that type, else as its text.
const SK_INK: Record<string, string> = { ink: '#000000', red: '#a60000', blue: '#0031a9' }, SK_PAD = 16;
// the ink to copy: the selected strokes, else card N's own ink
export function sketchInk(n?: BoardNode | null): Stroke[] {
  if (!n && SEL.strokes.size) return S.strokes.filter(s => SEL.strokes.has(s.id) && !s.aid);
  return n ? S.strokes.filter(s => s.owner === n.id && !s.aid) : [];
}
function sketchShape(list: Stroke[]): { box: { x0: number; y0: number; w: number; h: number }; polys: { color: string; pts: number[][] }[] } | null {
  const polys = list.map(s => ({ color: SK_INK[s.color] || SK_INK.ink, pts: V.getStroke(strokeWorldPts(s).map((p, i) => [p[0], p[1], s.pts[i]?.[2] ?? 0.5]), strokeOpts(s)) as number[][] })).filter(p => p.pts.length > 1);
  if (!polys.length) return null;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const p of polys) for (const [x, y] of p.pts) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
  x0 = Math.floor(x0 - SK_PAD); y0 = Math.floor(y0 - SK_PAD);
  return { box: { x0, y0, w: Math.ceil(x1 + SK_PAD) - x0, h: Math.ceil(y1 + SK_PAD) - y0 }, polys };
}
export function sketchSvg(list: Stroke[]): string | null {
  const sh = sketchShape(list); if (!sh) return null;
  const { x0, y0, w, h } = sh.box, local = (pts: number[][]) => pts.map(([x, y]) => [x - x0, y - y0]);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">\n`
    + sh.polys.map(p => `<path fill="${p.color}" d="${pathD(local(p.pts))}"/>`).join('\n') + '\n</svg>\n';
}
export async function sketchPng(list: Stroke[], k = 2): Promise<Blob | null> {
  const sh = sketchShape(list); if (!sh) return null;
  const { x0, y0, w, h } = sh.box, s = Math.min(k, 8192 / Math.max(w, h)), cv = document.createElement('canvas');
  cv.width = Math.max(1, Math.round(w * s)); cv.height = Math.max(1, Math.round(h * s));
  const g = cv.getContext('2d')!; g.setTransform(s, 0, 0, s, -x0 * s, -y0 * s);
  for (const p of sh.polys) { g.fillStyle = p.color; g.fill(new Path2D(pathD(p.pts))); }
  return new Promise(res => cv.toBlob(res, 'image/png'));
}
export async function sketchCopy(as: 'png' | 'svg', n?: BoardNode | null) {
  if (clipboardHeld()) return;
  const list = sketchInk(n), what = n ? n.name : list.length + (list.length === 1 ? ' stroke' : ' strokes');
  if (!list.length) return toast(n ? 'Nothing drawn on this card yet.' : 'Select some ink first (the area tool).');
  try {
    if (as === 'svg') {
      const svg = sketchSvg(list)!;
      const rich = typeof navigator.clipboard?.write === 'function' && typeof ClipboardItem !== 'undefined' && (ClipboardItem as unknown as { supports?: (t: string) => boolean }).supports?.('image/svg+xml');
      if (rich) await navigator.clipboard.write([new ClipboardItem({ 'image/svg+xml': new Blob([svg], { type: 'image/svg+xml' }), 'text/plain': new Blob([svg], { type: 'text/plain' }) })]);
      else await navigator.clipboard.writeText(svg);
      return toast(`${what}: the ink is on the clipboard as SVG${rich ? '' : ' text'}.`);
    }
    if (!navigator.clipboard?.write || typeof ClipboardItem === 'undefined') return toast('This browser cannot put images on the clipboard; Copy as SVG works.', 5000);
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': sketchPng(list).then(b => { if (!b) throw new Error('could not draw the ink'); return b; }) })]);
    toast(`${what}: the ink is on the clipboard as PNG (transparent, 2×).`);
  } catch (e) { toast('Could not copy the ink: ' + (e?.message || e), 5000); }
}
