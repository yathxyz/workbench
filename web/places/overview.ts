import { attnBad } from '../board/shell-tools';
import { depthOf, LABEL_H, stashed } from '../canvas/layout';
import { jumpNode } from '../canvas/nodes';
import { jumpFolder } from '../canvas/selection';
import { $, el } from '../core/dom';
import { S, VH, VW } from '../core/state';
import { runCommand } from '../shell/view-commands';
import { setView } from '../views/switch';
import { VIEW } from '../views/visit';

// ---- the overview (leader g): the Board as a far-zoom drawing (folders as frames, cards as named boxes). Letters search
// the names, Backspace takes a letter back, Enter goes to the first match, a click goes to that item, Esc stays.
export const OVW: { on: boolean; q: string } = { on: false, q: '' };
export function ovwOpen() {
  if (VIEW !== 'canvas') setView('canvas');
  OVW.on = true; OVW.q = ''; ovwRender();
}
export function ovwClose() { OVW.on = false; $('#overview')?.remove(); }
const ovwMatch = (n: BoardNode) => !!OVW.q && n.name.toLowerCase().includes(OVW.q);
const top = (n: BoardNode) => n.y - (n.kind === 'frame' ? LABEL_H : 0);
// what the canvas shows, folders first so that cards draw over them
const ovwItems = () => Object.values(S.nodes).filter(n => n.kind !== 'ghost' && !stashed(n))
  .sort((a, b) => Number(b.kind === 'frame') - Number(a.kind === 'frame') || depthOf(a) - depthOf(b));
export function ovwRender() {
  let box = $('#overview') as HTMLElement | null; if (!box) { box = el('div'); box.id = 'overview'; document.body.append(box); }
  const items = ovwItems(), hits = items.filter(ovwMatch).length, bad = attnBad();
  const head = el('div', 'ov-head', OVW.q ? `Search: ${OVW.q} · ${hits} match${hits === 1 ? '' : 'es'}` : 'Letters search · Enter goes to the first match · a click goes there · Esc stays');
  const map = el('div', 'ov-map' + (OVW.q ? ' search' : ''));
  if (items.length) {
    const x0 = Math.min(...items.map(n => n.x)), y0 = Math.min(...items.map(top)), x1 = Math.max(...items.map(n => n.x + n.w)), y1 = Math.max(...items.map(n => n.y + n.h));
    const k = Math.min(0.5, VW() * 0.86 / (x1 - x0), VH() * 0.7 / (y1 - y0));
    Object.assign(map.style, { width: Math.round((x1 - x0) * k) + 'px', height: Math.round((y1 - y0) * k) + 'px' });
    for (const n of items) {
      const b = el('div', 'ov-box' + (n.kind === 'frame' ? ' f' : '') + (ovwMatch(n) ? ' hit' : '') + (bad.has(n.id) ? ' bad' : ''), n.name);
      Object.assign(b.style, { left: Math.round((n.x - x0) * k) + 'px', top: Math.round((top(n) - y0) * k) + 'px', width: Math.max(3, Math.round(n.w * k)) + 'px', height: Math.max(3, Math.round((n.y + n.h - top(n)) * k)) + 'px' });
      b.dataset.id = n.id; b.title = n.name; b.onclick = () => runCommand('wb-overview-go', n.id); map.append(b);
    }
  }
  box.replaceChildren(head, map);
}
export function ovwType(ch: string) { OVW.q += ch.toLowerCase(); ovwRender(); }
export function ovwGo(id?: string) {
  const hits = ovwItems().filter(ovwMatch), n = id === undefined ? hits.find(h => h.kind !== 'frame') || hits[0] : S.nodes[id];
  ovwClose();
  if (n) n.kind === 'frame' ? jumpFolder(n) : jumpNode(n);
}
