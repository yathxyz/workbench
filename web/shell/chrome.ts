import { dirty } from '../board/persistence';
import { badgeOf, mountTerm, termTheme } from '../canvas/cards';
import { renderLinks } from '../canvas/edges';
import { setTool, shellDefault } from '../canvas/input';
import { artMount } from '../cards/artifact';
import { $, el } from '../core/dom';
import { BOOTED, frameList, live, nodeList, penSeen, S, setPenSeen, tool } from '../core/state';
import { graphColors, graphDraw } from '../views/graph';
import { pickView, VIEW } from '../views/switch';
import { toggleSide } from '../views/tasks';

// ------------------------------------------------------------------ toast, ask, copy
let toastT: number | null = null;
export function toast(msg: string | Node, ms = 2600, act?: [string, () => unknown]): void {
  const t = $('#toast')!; t.replaceChildren(msg);
  if (act) { const b = el('button', 'mini', act[0]); b.onclick = () => { t.classList.remove('show'); act[1](); }; t.append(' ', b); }
  t.classList.add('show'); clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove('show'), ms);
}

// ------------------------------------------------------------------ docked terminal: a shell in the side pane
export function sideTab() {
  S.sideTab = 'term';
  if (!S.dockTerm) { S.dockTerm = { id: 'dock', kind: 'term', name: 'dock', backend: 'pty', env: {}, _spawn: BOOTED } as TermNode; if (shellDefault()) S.dockTerm.shell = shellDefault(); dirty(); }
  if (!live.dock) { live.dock = { el: $('#side-term')!, body: $('#side-term-body')!, hdr: null }; mountTerm(S.dockTerm, live.dock); }
}
export function toggleDockTerm() {
  const open = document.body.classList.contains('side-open');
  if (open) toggleSide(false);
  else {
    toggleSide(true);
    sideTab();
    // Restoring the dock at boot must not take the keyboard from the restored view.
    live.dock.term?.focus();
  }
}

// ------------------------------------------------------------------ chrome: docks, theme
export function toggleDock(which: string, open?: boolean) {
  const d = $('#dock-' + which)!; open = open ?? d.hidden as boolean; d.hidden = !open;
  $('#toggle-' + which)!.classList.toggle('on', open);
  S.docks = { ...(S.docks || {}), [which]: open }; dirty();
  if (which === 'draw' && !open && tool !== 'select') setTool('select');
}
export function setTheme(t: BoardTheme) {
  setTimeout(() => { for (const n of nodeList()) if (n.kind === 'artifact' && live[n.id]?.frame) artMount(n, live[n.id]); }, 0);
  S.theme = t; dirty();
  if (t === 'auto') delete document.documentElement.dataset.theme; else document.documentElement.dataset.theme = t;
  requestAnimationFrame(() => {
    for (const id in live) if (live[id].term) live[id].term.options.theme = termTheme();
    graphColors?.(); if (VIEW === 'graph') graphDraw(); renderLinks();
  });
}
// [[ completes to any page, folder, shell or agent: notes link to anything (zettelkasten). Edwin's popup offers the
// notes and open pages; the board adds its own cards and folders (Ed.hooks.linkNames, markdown.ts).
export function boardLinkNames(): { name: string; ann: string }[] {
  return [...nodeList().map(n => ({ name: n.name, ann: n.kind === 'buffer' ? 'page' : badgeOf(n) })), ...frameList().map(f => ({ name: f.name, ann: 'folder' }))];
}

// ------------------------------------------------------------------ device mode: desktop | phone | tablet
// One breakpoint; a pen promotes the session to tablet whatever the width. Views read document.body.dataset.mode.
/* The device mode Workbench lays itself out for. */
type DeviceMode = 'desktop' | 'phone' | 'tablet';
export const MODE: { v: DeviceMode } = { v: 'desktop' };
function setDeviceMode(v: DeviceMode) { if (MODE.v === v) return; MODE.v = v; document.body.dataset.mode = v; if (v !== 'desktop' && VIEW === 'canvas' && !S?.modeToastShown) { toast(v === 'phone' ? 'Phone mode: navigator, pages, review and the assistant. The canvas is a viewer here.' : 'Tablet mode: a pen draws anywhere.', 5000); if (S) S.modeToastShown = true; } }
export function detectMode() { setDeviceMode(penSeen ? 'tablet' : (innerWidth < 700 ? 'phone' : 'desktop')); }

export function registerChrome(): void {
  $('#toggle-draw')!.onclick = () => toggleDock('draw');
  $('#toggle-new')!.onclick = () => toggleDock('new');
  $('#view-name')!.onclick = pickView;
  matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', () => { if (!S?.theme || S.theme === 'auto') setTheme('auto'); });
}

export function registerChrome2(): void {
  window.addEventListener('resize', detectMode);
  window.addEventListener('pointerdown', e => { if (e.pointerType === 'pen' && MODE.v !== 'tablet') { setPenSeen(true); setDeviceMode('tablet'); } }, true);
}
