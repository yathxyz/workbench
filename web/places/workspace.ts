import { dirty, viewSave } from '../board/persistence';
import { animateTo, camArea, camTarget, fitAll, pushHistory } from '../canvas/camera';
import { activate, placeFrame } from '../canvas/cards';
import { renderLinks } from '../canvas/edges';
import { descendants, LABEL_H, relayout, restack, SEP, separate, settle, tileFolder } from '../canvas/layout';
import { reveal } from '../canvas/selection';
import { $ } from '../core/dom';
import { frameList, live, pathOf, S } from '../core/state';
import { deskOff, deskReveal } from './desks';
import { HOSTCONN, hostOf, hostRetry } from './filesystem';
import { FOCUS, focusHide } from './focus';
import { toast } from '../shell/chrome';
import { setView, VIEW } from '../views/switch';

// ------------------------------------------------------------------ workspaces, focus tabs, leader key, optimiser
// ---- workspaces: an entered aggregator is the desktop; everything outside dims; Esc steps up a level
/* Ids are typed string & {} so that `cur && S.nodes[cur]` is a node or null, never ''. */
export const WS: { cur: (string & {}) | null; last: (string & {}) | null } = { cur: null, last: null };
export function wsTop() { return frameList().filter(f => !f.in || !S.nodes[f.in]).sort((a, b) => a.y - b.y || a.x - b.x); }
export function wsApply(animateCam = true): void {
  const f = WS.cur && S.nodes[WS.cur];
  if (WS.cur && !f) WS.cur = null;
  const inside = f ? new Set([f.id, ...descendants(f.id).map(d => d.id)]) : null;
  for (const n of Object.values(S.nodes)) live[n.id]?.el!.classList.toggle('outside', !!inside && !inside.has(n.id));
  document.body.classList.toggle('in-ws', !!f);
  const h = f && hostOf(f), label = f ? '⌂ ' + pathOf(f.id) + (h ? ' @' + h.name : '') : '';
  const st = $('#st-ws'); if (st) st.textContent = label;
  const bar = $('#ws-bar') as HTMLElement | null; if (bar) { bar.hidden = !f; if (f) $('#ws-name', bar)!.textContent = label; }   // the way out stays on screen (user, 18:15)
  for (const n of Object.values(S.nodes)) if (n.kind === 'frame') live[n.id]?.el!.classList.toggle('ws-cur', !!f && n.id === f.id);
  S.ws = f ? f.id : null; viewSave();
}
export function wsEnter(f: BoardNode | null | undefined, quiet?: boolean) {
  if (!f || f.kind !== 'frame') return;
  if (VIEW !== 'canvas') setView('canvas');
  deskReveal(f);
  if (FOCUS.cur) focusHide();
  if (WS.cur !== f.id) WS.last = WS.cur;
  WS.cur = f.id; reveal(f); pushHistory(); activate(f.id);
  wsFill(f);
  { const h = hostOf(f); if (h?.url && HOSTCONN[h.url]?.down) hostRetry(h.url); }
  animateTo(camTarget(f.x, f.y - LABEL_H, f.w, f.h + LABEL_H, 1));
  wsApply(); dirty();
  if (!quiet) toast(`Workspace ${pathOf(f.id)}: the other folders are dimmed. ⇱ Leave at the top, Esc, or a click on a dimmed folder steps out.`);
}
// a tiled folder in the screen's ratio is a desktop: entering it as a workspace grows it to the screen's size (at zoom 1)
// when it is smaller, so its panes take the whole view. It keeps that size afterwards; ⊞ or a drag changes it again.
export function wsFill(f: FrameNode) {
  if (f.mode !== 'tile' || f.aspect !== 'screen') return;
  const p = f.in && S.nodes[f.in] as FrameNode | undefined; if (p && p.mode === 'tile') return;
  const a = camArea(), W = Math.round(a.vw * 0.88), H = Math.round(a.vh * 0.86) - LABEL_H;
  if (f.w >= W - 1 && f.h >= H - 1) return;
  settle(); f.w = Math.max(f.w, W); f.h = Math.max(f.h, H); tileFolder(f); placeFrame(f);
  SEP.keep = f; if (p) relayout(p); else separate(null, f); SEP.keep = null; restack(); renderLinks(); dirty();
}
export function wsLeave() {
  const f = WS.cur && S.nodes[WS.cur]; const p = f?.in && S.nodes[f.in];
  WS.last = WS.cur; WS.cur = p ? p.id : null;
  if (p) { activate(p.id); pushHistory(); animateTo(camTarget(p.x, p.y - LABEL_H, p.w, p.h + LABEL_H, 1)); } else fitAll();
  wsApply(); dirty();
}
export function wsGo(i: number) { const list = wsTop(); const f = list[i - 1]; if (f) wsEnter(f); else toast(`No workspace ${i}: there are ${list.length} top-level folders.`); }
export function wsToggleLast() { const f = WS.last && S.nodes[WS.last]; if (f) wsEnter(f); else if (WS.cur) wsLeave(); }
export function wsRestore() { if (S?.ws && S.nodes[S.ws] && !deskOff(S.nodes[S.ws])) { WS.cur = S.ws; wsApply(false); } }
