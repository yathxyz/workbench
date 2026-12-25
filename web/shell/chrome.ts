import { dirty, syncBuffers, toJsonCanvas } from '../board/persistence';
import { badgeOf, mountTerm, termTheme } from '../canvas/cards';
import { renderLinks } from '../canvas/edges';
import { setTool, shellDefault } from '../canvas/input';
import { artMount } from '../cards/artifact';
import { $, $$, clipboardHeld, el } from '../core/dom';
import { BOOTED, frameList, live, nodeList, penSeen, S, setPenSeen, tool } from '../core/state';
import { graphColors, graphDraw, refreshGraphSelectionKey } from '../views/graph';
import { VIEW } from '../views/switch';
import { toggleSide } from '../views/tasks';
import { leaderKeyName } from './actions';
import { keymapNames, label, leaderMap, macKeys, rows, shortcuts } from './host-keys';
import { cmd, palItems, refreshPaletteKeys } from './palette';
import { runCommand } from './view-commands';

// ------------------------------------------------------------------ toast, ask, copy
let toastT: number | null = null;
export function toast(msg: string | Node, ms = 2600, act?: [string, () => unknown]): void {
  const t = $('#toast')!; t.replaceChildren(msg);
  // The button goes with the notice: unseen, it would still take a key and hold what it acts on.
  const end = () => { clearTimeout(toastT); t.classList.remove('show'); t.querySelector('button')?.remove(); };
  if (act) { const b = el('button', 'mini', act[0]); b.onclick = () => { end(); act[1](); }; t.append(' ', b); }
  t.classList.add('show'); clearTimeout(toastT); toastT = setTimeout(end, ms);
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

function renderHelpKeys(): void {
  const box = $('#help-bindings')!;
  const open = new Set($$<HTMLElement>('details[open]', box).map(d => d.dataset.map));
  if (!box.childElementCount) open.add('global');
  box.replaceChildren();
  for (const map of keymapNames()) {
    const bindings = rows(map);
    if (!bindings.length) continue;
    const group = el('details'), list = el('dl');
    group.dataset.map = map; group.open = open.has(map);
    for (const row of bindings) {
      const key = el('dt'); key.append(el('kbd', null, row.keys));
      list.append(key, el('dd', null, row.label));
    }
    const leader = map === 'leader' && leaderMap() ? ` · ${label(leaderKeyName())}` : '';
    group.append(el('summary', null, `wb-${map}-map${leader}`), list);
    box.append(group);
  }
}

export function refreshKeyLabels(): void {
  const tips = $$('[data-key-tip]'), names = tips.map(elt => elt.dataset.keyTip!);
  names.push('wb-palette-open');
  if (!$('#palette')!.hidden) for (const it of palItems) if (it.name) names.push(it.name);
  const keyOf = shortcuts(names);
  for (const elt of tips) {
    const keys = keyOf.get(elt.dataset.keyTip!);
    elt.title = elt.dataset.tip + (keys ? ` (${keys})` : '');
  }
  const keys = rows('global').filter(r => r.cmd === 'wb-palette-open');
  const shortcut = keys.find(r => r.key.startsWith(macKeys ? '<super-' : 'C-')) ?? keys[0];
  const badge = $('.k-pal')!;
  const badgeText = shortcut?.keys ?? keyOf.get('wb-palette-open');
  badge.hidden = !badgeText; badge.textContent = badgeText || '';
  const cancel = rows('dialog').find(r => r.cmd === 'wb-overlay-close')?.keys;
  $('#ask-close-key')!.textContent = cancel ? ` · ${cancel} to cancel` : '';
  refreshGraphSelectionKey();
  refreshPaletteKeys(keyOf);
  if (!$('#help')!.hidden) renderHelpKeys();
}

export function openHelp(): void {
  renderHelpKeys();
  $('#help')!.hidden = false;
  $('#help-close')!.focus({ preventScroll: true });
}

export function registerChrome(): void {
  cmd('wb-toolbar-draw', 'Show or hide drawing tools', () => toggleDock('draw'));
  cmd('wb-toolbar-new', 'Show or hide the add bar', () => toggleDock('new'));
  for (const [mode, title] of [['light', 'Modus Operandi (light)'], ['dark', 'Modus Vivendi (dark)'], ['auto', 'follow the system']] as const)
    cmd(`wb-theme-${mode}`, `Theme: ${title}`, () => setTheme(mode));

  const exportBox = $('#export-box')!, exportText = $<HTMLTextAreaElement>('#ex-text')!;
  cmd('wb-export-canvas', 'Export as JSON Canvas', async () => {
    syncBuffers(); exportText.value = await toJsonCanvas(); exportBox.hidden = false;
    $('#ex-close')!.focus({ preventScroll: true });
  });
  cmd('wb-export-copy', 'Copy exported JSON Canvas', async () => {
    if (exportBox.hidden || clipboardHeld(exportBox)) return;
    try { await navigator.clipboard.writeText(exportText.value); toast('Copied JSON Canvas'); }
    catch { exportText.select(); toast('Press Ctrl-C to copy'); }
  }, () => !exportBox.hidden);
  cmd('wb-export-download', 'Download exported JSON Canvas', () => {
    const link = el('a'), url = URL.createObjectURL(new Blob([exportText.value], { type: 'application/json' }));
    link.href = url; link.download = 'board.canvas'; link.click();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  }, () => !exportBox.hidden);

  for (const button of $$<HTMLButtonElement>('[data-chrome-command]'))
    button.onclick = () => runCommand(button.dataset.chromeCommand!);
  matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', () => { if (!S?.theme || S.theme === 'auto') setTheme('auto'); });
}

export function registerChrome2(): void {
  window.addEventListener('resize', detectMode);
  window.addEventListener('pointerdown', e => { if (e.pointerType === 'pen' && MODE.v !== 'tablet') { setPenSeen(true); setDeviceMode('tablet'); } }, true);
}
