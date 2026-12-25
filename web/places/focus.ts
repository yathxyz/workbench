import { dirty, viewSave } from '../board/persistence';
import { applyCam, cam, camStop, lastLod, w2s } from '../canvas/camera';
import { activate } from '../canvas/cards';
import { renderLinks } from '../canvas/edges';
import { KIND_GLYPH, placeAny, relayout, stashed } from '../canvas/layout';
import { jumpNode } from '../canvas/nodes';
import { jumpFolder, reveal } from '../canvas/selection';
import { pdfLayout, pdfSoon } from '../cards/pdf';
import { $, el } from '../core/dom';
import { FR, live, S, VH, VW } from '../core/state';
import { frFocus } from '../pages/edwin';
import { ringNote } from './ring';
import { runCommand, viewCommands } from '../shell/view-commands';
import { setView } from '../views/switch';
import { advanceViewFocusIntent, VIEW, viewFocusIntent } from '../views/visit';

// ---- focus tabs: a node fills the main area at 100 %; the canvas is untouched underneath; tabs persist
/* The focus tabs: their ids, the one shown, the camera it left and the card's own rectangle. */
interface FocusTabsState { tabs: string[]; cur: (string & {}) | null; saved: Cam | null; rect: (BoardPoint & BoardSize) | null }
export const FOCUS: FocusTabsState = { tabs: [], cur: null, saved: null, rect: null };
const FT_TOP = 56, FT_H = 34, FT_BOTTOM = 34;
function focusStrip() {
  const strip = $('#focus-tabs') as HTMLElement | null; if (!strip) return;
  FOCUS.tabs = FOCUS.tabs.filter(id => S.nodes[id]);
  strip.hidden = !FOCUS.tabs.length; strip.replaceChildren();
  S.focusTabs = [...FOCUS.tabs]; viewSave();
  if (!FOCUS.tabs.length) return;
  const home = el('button', 'ft' + (FOCUS.cur ? '' : ' on')); home.innerHTML = '<span class="g">◻</span>canvas'; home.onclick = () => runCommand('wb-focus-hide'); strip.append(home);
  for (const id of FOCUS.tabs) {
    const n = S.nodes[id], b = el('button', 'ft' + (FOCUS.cur === id ? ' on' : '')); b.setAttribute('role', 'tab');
    const g = el('span', 'g'); g.textContent = KIND_GLYPH[n.kind] || '·'; const nm = document.createTextNode(n.name); const x = el('span', 'x', '✕'); x.title = 'Close this tab (back to the canvas)';
    b.append(g, nm, x); b.onclick = ev => { if (ev.target === x) { ev.stopPropagation(); runCommand('wb-tab-close', id); } else runCommand('wb-tab-show', id); };
    strip.append(b);
  }
}
export function focusRememberRect({ x, y, w, h }: BoardNode) { FOCUS.rect = { x, y, w, h }; }
export function focusGeometry(n: BoardNode) {
  const w = Math.max(200, VW() - 2), h = Math.max(120, VH() - FT_TOP - FT_H - FT_BOTTOM - 2);
  n.w = w; n.h = h; placeAny(n);
  Object.assign(cam(), { z: 1, x: n.x - 1, y: n.y - FT_TOP - FT_H - 1 }); applyCam();
  live[n.id]?.fitNow?.();
  // The resumed quote jump can find cached text before the resize observer runs.
  if (n.kind === 'pdf' && pdfLayout(n)) pdfSoon(0);
}
export function focusShow(id: string) {
  const n = S.nodes[id]; if (!n || n.kind === 'frame') return;
  ringNote();   // the place being left, as setView does
  if (VIEW !== 'canvas') setView('canvas');
  const flight = camStop(false, id);
  if (!FOCUS.cur) FOCUS.saved = { ...(flight?.target ?? cam()) };
  else if (FOCUS.cur !== id) focusRestoreNode();
  if (FOCUS.cur !== id) { reveal(n); focusRememberRect(n); }
  FOCUS.cur = id; activate(id);
  live[id]?.el!.classList.add('focused'); document.body.classList.add('focus');
  focusGeometry(n); focusStrip(); ringNote();
  if (flight?.card === id) flight.done?.();   // the card is at reading size; finish its quote jump, cursor placement, etc.
}
function focusRestoreNode() {
  const n = FOCUS.cur && S.nodes[FOCUS.cur]; const L = n && live[n.id];
  if (n && FOCUS.rect) { Object.assign(n, FOCUS.rect); placeAny(n); if (n.in && S.nodes[n.in]) relayout(S.nodes[n.in]); L?.fitNow?.(); }
  L?.el!.classList.remove('focused'); document.body.classList.remove('focus');
  FOCUS.cur = null; FOCUS.rect = null;
}
export function focusOpen(n: BoardNode | null | undefined) { if (!n) return; if (n.kind === 'frame') return jumpFolder(n); if (!FOCUS.tabs.includes(n.id)) FOCUS.tabs.push(n.id); focusShow(n.id); }
// Enter on the active card puts the keyboard in it where it stands: a shell's cursor, an agent's composer, a page's
// text, a web card's address. A card that is off screen, in a closed deck or drawn as a far-zoom snapshot is brought
// into view at reading size first. A card with no text input opens as a focus tab, as Shift-Enter does for any card.
export function cardInput(n: BoardNode): { focus(): void } | null { const L = live[n.id]; return L && (L.term || L.ta || (FR.on && n.kind === 'buffer' && L.host && { focus: () => frFocus(n) }) || (n.kind === 'web' && $('.web-bar input', L.body) as HTMLInputElement | null)) || null; }
export function typeInto(n: BoardNode) {
  const intent = advanceViewFocusIntent();
  const t = cardInput(n); if (!t) return focusOpen(n);
  const go = () => { if (intent === viewFocusIntent && VIEW === 'canvas') { activate(n.id); t.focus(); } };
  if (FOCUS.cur === n.id) return go();
  const a = w2s(n.x, n.y), b = w2s(n.x + n.w, n.y + n.h);
  if (lastLod || stashed(n) || a.x < 0 || a.y < 0 || b.x > VW() || b.y > VH()) jumpNode(n, 1, go); else go();
}
export function focusHide() {
  if (!FOCUS.cur) { focusStrip(); return; }
  focusRestoreNode();
  if (FOCUS.saved) { Object.assign(cam(), FOCUS.saved); applyCam(); FOCUS.saved = null; }
  focusStrip(); renderLinks(); dirty(); ringNote();
}
export function focusClose(id: string | null) {
  if (!id || (FOCUS.cur !== id && !FOCUS.tabs.includes(id))) return;
  const wasCur = FOCUS.cur === id;
  FOCUS.tabs = FOCUS.tabs.filter(x => x !== id);
  if (wasCur) focusHide(); else focusStrip();
  dirty();
}
export function focusCycle(d: number) { if (!FOCUS.tabs.length) return; const i = FOCUS.tabs.indexOf(FOCUS.cur!); focusShow(FOCUS.tabs[(i + d + FOCUS.tabs.length) % FOCUS.tabs.length]); }
export function focusRestoreTabs() { FOCUS.tabs = (S?.focusTabs || []).filter(id => S.nodes[id]); focusStrip(); }

export function registerFocus(): void {
  viewCommands.register('wb-focus-hide', 'Focus: back to the canvas', focusHide, undefined, () => !!FOCUS.cur);
  viewCommands.register('wb-tab-show', 'Show an open focus tab', id => {
    if (id !== undefined && FOCUS.tabs.includes(id)) focusShow(id);
  }, { optional: 'string' }, () => false);
  window.addEventListener('resize', () => { if (FOCUS.cur && S?.nodes[FOCUS.cur]) focusGeometry(S.nodes[FOCUS.cur]); });
}
