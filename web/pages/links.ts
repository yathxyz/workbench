import { addNode, jumpNode, viewCenterWorld } from '../canvas/nodes';
import { findFolder, jumpFolder } from '../canvas/selection';
import { $, el } from '../core/dom';
import { activeId, clean, FR, live, nodeList, S, TODAY } from '../core/state';
import { bufferAddress, fmtAddr, resolveBufferAddress } from './address';
import { frFocus, frOpenToday } from './edwin';
import { roScrollTo } from './readonly';
import { pageAnchors, pageState } from './text-doc';
import { toast } from '../shell/chrome';
import { runCommand } from '../shell/view-commands';
import { edOpen } from '../views/editor';
import { pageText, refreshViews, VIEW } from '../views/switch';

// ------------------------------------------------------------------ pages: [[links]], ((refs)), backlinks
// The outliner keys, link faces and ((ref)) overlays are Edwin's (markdown-mode, edwin/scm/markdown.scm).
export function findPage(name: string): PageNode | null { name = String(name).trim().toLowerCase(); return nodeList().find(n => n.kind === 'buffer' && n.name.toLowerCase() === name) as PageNode | undefined || null; }
function resolveRef(addr: string | undefined): { node: PageNode; pos: number; text: string } | null {
  addr = String(addr).trim(); let hit: { node: PageNode; pos: number } | null = null;
  const m = addr.match(/^([^#›]+)#([\w-]+)$/);
  if (m) {
    const n = findPage(m[1]);
    if (n && pageState(n)) for (const a of pageAnchors(n)) if (a.label === m[2]) hit = { node: n, pos: a.pos };
  } else if (addr.includes('›')) hit = resolveBufferAddress(addr);
  else { const n = findPage(addr); if (n && pageState(n)) hit = { node: n, pos: 0 }; }
  const hst = hit && pageState(hit.node); if (!hst) return null;
  const doc = hst.doc, line = doc.lineAt(Math.min(hit!.pos, doc.length));
  let text = (doc.sliceString(hit!.pos, line.to).trim() || line.text.trim()).replace(/^([-*+]|\d+\.)\s+|^#+\s+/, '');
  return { ...hit!, text: text.length > 90 ? text.slice(0, 88) + '…' : text || hit!.node.name };
}
// [[name]] opens any node with that name, or creates a page.
export function openPage(name: string | undefined, from?: BoardNode | null, quiet?: boolean): BoardNode {
  name = clean(name);
  const fo = !findPage(name) && findFolder(name); if (fo) { if (!quiet) jumpFolder(fo); return fo; }
  let n = findPage(name) || nodeList().find(m => m.name.toLowerCase() === name.toLowerCase());
  if (!n) {
    const base = from || S.nodes[activeId!], c = viewCenterWorld();
    const pos = base ? freeSpot(base.x + base.w + 60, base.y + 30, 420, 300) : freeSpot(c.x - 210, c.y - 150, 420, 300);
    n = addNode({ kind: 'buffer', name, ...pos, w: 420, h: 300, text: `# ${name}\n\n- ` }) as PageNode;
    if (!quiet) toast(`Created page ${name}`);
  }
  if (!quiet) { if (VIEW === 'editor') edOpen(n); else jumpNode(n, 1, () => focusEnd(n)); }
  return n;
}
export function focusEnd(n: BoardNode) {
  if (n.kind !== 'buffer') return;
  if (FR.on) frFocus(n, (f: EdwinFrame, b: EdwinBuffer) => f.setPoint(b.text.length));
  else roScrollTo(n, pageText(n).length);
}
export function openToday() {
  if (FR.on && VIEW !== 'editor') return frOpenToday();   // journal/YYYY-MM-DD.md through edwind
  if (VIEW === 'editor') return edOpen(openPage(TODAY, null, true));
  const n = findPage(TODAY);
  if (n) return jumpNode(n, 1, () => focusEnd(n));
  openPage(TODAY);
}
export function freeSpot(x: number, y: number, w: number, h: number): BoardPoint {
  for (let i = 0; i < 40; i++) {
    if (!nodeList().some(m => x < m.x + m.w + 20 && x + w + 20 > m.x && y < m.y + m.h + 20 && y + h + 20 > m.y)) break;
    y += 60;
  }
  return { x: Math.round(x), y: Math.round(y) };
}
/* A line of one page that links to another, as updateBacklinks collects it. */
interface PageBacklinkHit { q: BoardNode; pos: number; t: string; st: NonNullable<ReturnType<typeof pageState>> }
// One pass over every page: each line is lowercased once and its [[name]], ((name#…)) and ((name ›…)) targets are
// collected, so the cost is the board's text, not pages × pages × lines. A box is rebuilt only when its hits changed.
function updateBacklinks() {
  const pages = nodeList().filter(n => n.kind === 'buffer' && pageState(n));
  const names = new Set(pages.map(p => p.name.toLowerCase())), hitsOf = new Map<string, PageBacklinkHit[]>();
  const RX = /\[\[([^\[\]\n]+)\]\]|\(\(([^()#›\n]+?)\s*(?:#|›)/g;
  for (const q of pages) {
    const st = pageState(q)!, doc = st.doc, text = doc.toString();
    if (!text.includes('[[') && !text.includes('((')) continue;
    for (let i = 1; i <= doc.lines; i++) {
      const line = doc.line(i), low = line.text.toLowerCase(), seen = new Set<string>();
      if (!low.includes('[[') && !low.includes('((')) continue;
      for (const m of low.matchAll(RX)) {
        const name = m[1] !== undefined ? m[1] : m[2].trimEnd();
        if (!names.has(name) || seen.has(name)) continue;
        seen.add(name);
        if (!hitsOf.has(name)) hitsOf.set(name, []);
        hitsOf.get(name)!.push({ q, pos: line.from, t: line.text, st });
      }
    }
  }
  for (const p of pages) {
    const box = live[p.id].backlinks; if (!box) continue;
    const hits = (hitsOf.get(p.name.toLowerCase()) || []).filter(h => h.q !== p);
    const sig = hits.length + '\n' + hits.slice(0, 20).map(h => h.q.id + ':' + h.pos + ':' + h.t).join('\n');
    if (box._sig === sig) continue;
    box._sig = sig; box.replaceChildren();
    box.onclick = event => {
      const pos = (event.target as Element).closest<HTMLElement>('.bl')?.dataset.position;
      if (pos) runCommand('wb-page-jump-position', pos);
    };
    if (!hits.length) continue;
    box.append(el('h4', null, `Linked references · ${hits.length}`));
    for (const h of hits.slice(0, 20)) {
      const a = el('span', 'bl'); a.innerHTML = '<b></b> <span></span>';
      $('b', a)!.textContent = fmtAddr({ ...bufferAddress(h.q, h.st, h.pos), quote: '' });
      $('span', a)!.textContent = h.t.trim().replace(/^([-*+]|\d+\.)\s+/, '');
      a.dataset.position = JSON.stringify([h.q.id, h.pos]);
      box.append(a);
    }
  }
}
let crossT: number | null = null;
export function scheduleCrossRefresh() {
  clearTimeout(crossT as number | undefined);
  crossT = setTimeout(() => {
    updateBacklinks();
    refreshViews();
  }, 250);
}
