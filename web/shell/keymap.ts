import { OVL, RING } from '../board/persistence';
import { type CardNavDir, focusMove, optimise, swapWith } from '../canvas/arrangement';
import { cameraHistory, fitAll, zoomAt } from '../canvas/camera';
import { toggleTree } from '../canvas/cards';
import { setTool } from '../canvas/input';
import { foldCycle, foldToggle, tileAspectCycle } from '../canvas/layout';
import { jumpNode } from '../canvas/nodes';
import { compact, LAYOUT_UNDO, layoutUndo, pickClear, PICKED, REMOVE_UNDO, removeSelection, removeUndo, SEL } from '../canvas/selection';
import { removeShape, selShape } from '../canvas/shapes';
import { TAG_FILTER, tagFilter, tagPrompt } from '../canvas/tags';
import { camBack, camFwd, S, tool, VH, VW } from '../core/state';
import { attnNext, deskAlso, deskBack, deskDelete, deskGo, deskLayout, deskNew, deskOpenFolder, deskPin, deskPromote,
  deskQueryAsk, deskRename, deskRevert, deskSaveState, deskSend, deskSticky } from '../places/desks';
import { FOCUS, focusClose, focusCycle, focusHide, focusOpen, typeInto } from '../places/focus';
import { OVW, ovwClose, ovwGo, ovwMove, ovwOpen, ovwRender } from '../places/overview';
import { perspSet } from '../places/perspectives';
import { ovlHide, ovlSend, ovlToggle, ringDone, ringOpen, ringStep } from '../places/ring';
import { WS, wsEnter, wsGo, wsLeave, wsToggleLast, wsTop } from '../places/workspace';
import { activeFolderOf, activeNode, arrangeDone, arrangeMove, arrangeOpen, arrangeSize, cardActions, folderMode,
  HINTS, hintsClose, hintsOpen, leaderClose, leaderOpen, LEADER, LEADERS, leaderName, leaveCard, panBy, setLeader, toggleFullscreen } from './actions';
import { openHelp, refreshKeyLabels, toast, toggleDockTerm } from './chrome';
import { askName, clearPalettePick, closeOverlays, onCanvas, openPalette } from './palette';
import { frLeaderBind, fromLeader, keymap, leaderTarget, passKey } from './host-keys';
import { activeKeymaps, holdPan } from './keyboard';
import { installViewCommands, viewCommands } from './view-commands';
import { installLayoutKeys } from '../views/layout-commands';
import { meshBack, meshEnter, meshMove, meshSwitchSource, meshToggleGrouping } from '../views/agents';
import { G, graphCenter, graphOpenSelected, graphSelect } from '../views/graph';
import { VIEW } from '../views/switch';
import { PANE_W, setPaneW, toggleSide } from '../views/tasks';

// ---- graph keys: h j k l move the selection to the nearest node that way, Enter takes the card's first action
export function graphMove(dir: CardNavDir) {
  if (!G.N.size) return;
  const cur = G.sel && G.pos.get(G.sel);
  const from = cur || { x: G.cam.x, y: G.cam.y };
  let best: string | null = null, bd = Infinity;
  for (const [id, p] of G.pos) {
    if (id === G.sel) continue;
    const dx = p.x - from.x, dy = p.y - from.y;
    const ok = !cur || (dir === 'l' ? dx > 0 && Math.abs(dy) <= Math.abs(dx) * 1.2 : dir === 'h' ? dx < 0 && Math.abs(dy) <= Math.abs(dx) * 1.2 : dir === 'j' ? dy > 0 && Math.abs(dx) <= Math.abs(dy) * 1.2 : dy < 0 && Math.abs(dx) <= Math.abs(dy) * 1.2);
    if (!ok) continue;
    const d = Math.hypot(dx, dy); if (d < bd) { bd = d; best = id; }
  }
  if (best) { graphSelect(best); graphCenter(best); }
}

// Edwin calls this after its shipped Scheme and before the user's init.scm. Publish only once:
// user definitions and even replacement map values remain live for the lifetime of the tab.
let installed: EdwinLisp | undefined;
export function frKeymaps() {
  const { Ed, L } = window;
  if (installed === L) return;
  installed = L;
  for (const name of ['board', 'workspace', 'tab', 'editor', 'outline', 'text', 'ranger', 'review', 'tasks', 'pdf', 'palette']) keymap(name);
  const leader = keymap('leader');
  for (const [key, name] of [['m', 'leader-m'], ['M', 'leader-M'], ['d', 'leader-d'], ['v', 'leader-v'], [':', 'extended'], ['V', 'views']]) {
    Ed.defineKey(leader, key, keymap(name));
  }
  Ed.defineKey(keymap('leader-d'), 'a', keymap('leader-da'));
  installViewCommands(L, Ed);
  installLayoutKeys(Ed);
  frLeaderBind();
  L.call('provide', [L.intern('wb-keys')]);
  const stateMaps = Ed.hooks.stateMaps;
  Ed.hooks.stateMaps = buffer => {
    const previous = stateMaps?.(buffer) ?? [];
    // Edwin's native help uses the Workbench layers only when the host has the keys;
    // ordinary Edwin buffers, including those sharing a page replica, retain their maps.
    const command = Ed.E.thisCommand;
    if (command instanceof L.Sym && /^(describe-bindings|where-is)$/.test(command.name) &&
      !document.activeElement?.closest('.edwin-frame')) return [...activeKeymaps(), ...previous];
    return previous;
  };
  let refreshPending = false;
  const refreshBindings = () => {
    if (refreshPending) return;
    refreshPending = true;
    queueMicrotask(() => {
      refreshPending = false;
      refreshKeyLabels();
      if (LEADER.prefix) leaderOpen(LEADER.prefix);
    });
  };
  // Scheme define-key and keymap-set call this same public mutator. Observe it
  // after installation so init.scm and later mutations invalidate only labels.
  const defineKey = Ed.defineKey.bind(Ed);
  Ed.defineKey = (...args) => {
    const result = defineKey(...args);
    refreshBindings();
    return result;
  };
  const postCommand = Ed.hooks.postCommand;
  Ed.hooks.postCommand = (command, buffer, failed) => {
    postCommand?.(command, buffer, failed);
    // Evaluation can replace a map or command rather than mutate its entries.
    if (/eval|load|evil-ex/.test(L.cmdName(command))) refreshBindings();
  };
  refreshBindings();
}

const VIEWS = ['canvas', 'ranger', 'graph', 'editor', 'outline', 'tasks', 'review', 'agents'];
const DESK_KEYS = ')!@#$%^&*(';

export function registerKeymap(): void {
  const { register, bind } = viewCommands;
  const command = (name: `wb-${string}`, doc: string, handler: () => unknown, ...keys: string[]) => {
    register(name, doc, () => { handler(); });
    for (let i = 0; i < keys.length; i += 2) for (const key of keys[i + 1].split(' ')) bind(keys[i], key, name);
  };
  const target = (id?: string) => id === undefined ? activeNode() : S.nodes[id] || null;
  const optionalId = { optional: 'string' } as const;
  const optional = (name: `wb-${string}`, doc: string, handler: (id?: string) => unknown, map: string, key: string, when?: () => unknown) => {
    register(name, doc, (id?: string) => { handler(id); }, optionalId, when);
    bind(map, key, name);
  };

  command('wb-palette-open', 'Find anything (palette)', () => { clearPalettePick(); openPalette(''); }, 'global', 'C-k <super-k>', 'leader', '/');
  command('wb-palette-commands', 'Find a command', () => { clearPalettePick(); openPalette('>'); }, 'global', 'C-S-p <super-shift-p> :');
  command('wb-dock-toggle', 'Toggle the docked terminal', toggleDockTerm, 'global', 'C-` C-j <super-j>', 'term', 'C-`');
  command('wb-pane-wider', 'Make the side pane wider', () => { toggleSide(true); setPaneW((S.paneW || PANE_W) + 80, true); }, 'global', 'C-M-[');
  command('wb-pane-narrower', 'Make the side pane narrower', () => { toggleSide(true); setPaneW((S.paneW || PANE_W) - 80, true); }, 'global', 'C-M-]');
  command('wb-tree-toggle', 'Toggle the folder tree', () => toggleTree(), 'global', 'M-b');
  VIEWS.forEach((id, i) => bind('global', `M-${i + 1}`, `wb-view-${id}`));
  command('wb-esc', 'Step out of the tool, selection, tab, workspace or tag filter', () => {
    if (VIEW === 'graph' && G.sel) graphSelect(null);
    else if (tool !== 'select') setTool('select');
    else if (PICKED.size) pickClear();
    else if (OVL.on) ovlHide();
    else if (FOCUS.cur) focusHide();
    else if (WS.cur) wsLeave();
    else if (TAG_FILTER) tagFilter('');
    else passKey();
  }, 'global', 'ESC');
  command('wb-help', 'Help: keys and gestures', openHelp, 'global', '?', 'leader', '?');
  command('wb-overlay-close', 'Close the dialog', closeOverlays, 'dialog', 'ESC');

  for (const [dir, key, dx, dy] of [['left', 'h', -1, 0], ['down', 'j', 0, 1], ['up', 'k', 0, -1], ['right', 'l', 1, 0]] as const) {
    const upper = key.toUpperCase();
    command(`wb-card-${dir}`, `Select the card to the ${dir}`, () => focusMove(key), 'canvas', key, 'leader', key);
    command(`wb-card-swap${dir[0].toUpperCase()}${dir.slice(1)}`, `Swap with the card to the ${dir}`, () => swapWith(key), 'canvas', upper, 'leader', upper);
    command(`wb-pan-${dir}`, `Pan ${dir}`, () => panBy(dx, dy), 'canvas', `<${dir}>`);
    command(`wb-graph-${dir}`, `Select the graph node to the ${dir}`, () => graphMove(key), 'graph', key);
    command(`wb-arrange-${dir}`, `Move the card ${dir}`, () => arrangeMove(dx, dy), 'arrange', key);
    command(`wb-overview-${dir}`, `Move ${dir} in the desk overview`, () => ovwMove(dx, dy), 'overview', `<${dir}>`);
  }
  command('wb-hints', 'Label visible cards and their actions', () => {
    if (fromLeader()) leaveCard(leaderTarget());
    hintsOpen('pick');
  }, 'canvas', 'f', 'graph', 'f', 'leader', ';');
  command('wb-card-actions', 'Open actions of the selected card', cardActions, 'canvas', '.');
  command('wb-graph-actions', 'Open actions of the selected graph node', cardActions, 'graph', '.');
  command('wb-arrange', 'Arrange the selected card with the keys', onCanvas(arrangeOpen), 'canvas', 'm');
  optional('wb-card-enter', 'Enter the selected folder or type into the selected card', id => {
    const n = target(id);
    if (n) n.kind === 'frame' ? wsEnter(n) : typeInto(n); else passKey();
  }, 'canvas', 'RET');
  bind('leader', 'RET', 'wb-card-enter');
  optional('wb-card-tab', 'Open the selected card as a focus tab', id => {
    const n = target(id);
    if (n) focusOpen(n); else passKey();
  }, 'canvas', 'S-RET', activeNode);
  bind('leader', 'f', 'wb-card-tab');
  command('wb-fold-toggle', 'Fold or unfold the folder', () => { if (FOCUS.cur && !fromLeader()) passKey(); else foldToggle(); }, 'canvas', 'TAB', 'leader', 'TAB');
  command('wb-fold-cycle', 'Fold the other folders or unfold all', () => { if (FOCUS.cur && !fromLeader()) passKey(); else foldCycle(); }, 'canvas', 'S-TAB', 'leader', 'S-TAB');
  command('wb-zoom-in', 'Zoom in', onCanvas(() => zoomAt(VW() / 2, VH() / 2, 1.25)), 'canvas', '= +');
  command('wb-zoom-out', 'Zoom out', onCanvas(() => zoomAt(VW() / 2, VH() / 2, 0.8)), 'canvas', '-');
  optional('wb-zoom-card', 'Zoom to the selected card at 100%', id => {
    const n = target(id);
    if (!n) return toast('Select a card first: h j k l, or f for hints.');
    onCanvas(() => jumpNode(n, 1))();
  }, 'canvas', 'z', activeNode);
  command('wb-fit', 'Fit everything', onCanvas(() => fitAll()), 'canvas', '!', 'leader', 'z');
  command('wb-camera-back', 'Back to the previous view', onCanvas(() => cameraHistory(camBack, camFwd)), 'canvas', 'M-<left>');
  command('wb-camera-forward', 'Go forward to the next camera position', onCanvas(() => cameraHistory(camFwd, camBack)), 'canvas', 'M-<right>');
  command('wb-compact', 'Compact the selection, or everything if nothing is selected', onCanvas(() => compact(PICKED.size ? 'selection' : 'all')), 'canvas', 'c', 'leader', 'c');
  command('wb-optimise-board', 'Optimise the board layout', onCanvas(() => optimise(null)), 'canvas', 'C', 'leader', 'o');
  command('wb-optimise-folder', 'Optimise the active folder layout', onCanvas(() => {
    const folder = activeFolderOf();
    if (folder) optimise(folder); else toast('Pick a folder or something inside one.');
  }), 'leader', 'O');
  optional('wb-tag', 'Tag the active node…', id => tagPrompt(target(id)), 'canvas', '#');
  bind('leader', '#', 'wb-tag');
  command('wb-selection-remove', 'Remove the selection', () => {
    if (PICKED.size || SEL.strokes.size || SEL.shapes.size) removeSelection();
    else if (selShape) removeShape(selShape);
    else passKey();
  }, 'canvas', 'DEL <deletechar>');
  command('wb-undo-layout', 'Undo a layout change or removal', () => {
    if (LAYOUT_UNDO) layoutUndo();
    else if (REMOVE_UNDO) removeUndo();
    else passKey();
  }, 'canvas', 'C-z <super-z>');
  // ClipboardEvents and native editing own copy, cut and paste, not a second set of key handlers.
  command('wb-pan-hold', 'Hold and drag to pan', holdPan, 'canvas', 'SPC');
  for (const [key, name] of [['v', 'select'], ['r', 'rect'], ['d', 'diamond'], ['o', 'ellipse'], ['a', 'arrow'], ['s', 'area'], ['p', 'pen'], ['t', 'text'], ['e', 'erase']] as const) {
    command(`wb-tool-${name}`, `Select the ${name} tool`, () => setTool(name), 'canvas', key);
  }

  command('wb-agents-next', 'Select the next agent session', () => meshMove(1), 'agents', 'j <down>');
  command('wb-agents-prev', 'Select the previous agent session', () => meshMove(-1), 'agents', 'k <up>');
  command('wb-agents-enter', 'Open or focus the selected session', meshEnter, 'agents', 'RET');
  command('wb-agents-back', 'Go back to the session list', meshBack, 'agents', 'ESC');
  command('wb-agents-source', 'Switch between Transcript and Terminal', meshSwitchSource, 'agents', 't');
  command('wb-agents-group', 'Group sessions by task or repository', meshToggleGrouping, 'agents', 'g');
  command('wb-graph-open', 'Open the selected graph node', graphOpenSelected, 'graph', 'RET');

  for (let i = 0; i <= 9; i++) {
    const digit = String(i);
    command(`wb-desk-${i}`, i === 0 ? 'Go to the Board' : `Go to desk ${i}`, () => deskGo(i), 'global', `M-${DESK_KEYS[i]}`, 'leader', digit);
    command(`wb-desk-send-${i}`, i === 0 ? 'Take the selection off this desk' : `Send the selection to desk ${i}`, () => deskSend(i), 'leader-m', digit);
    command(`wb-desk-follow-${i}`, `Send the selection to ${i === 0 ? 'the Board' : `desk ${i}`} and go there`, () => deskSend(i, { follow: true }), 'leader-M', digit);
    if (i) command(`wb-desk-also-${i}`, `Keep the selection here and on desk ${i}`, () => deskSend(i, { keep: true }), 'leader-da', digit);
    command(`wb-overview-${i}`, `Go to desk ${i} from the overview`, () => ovwGo(i), 'overview', digit);
    if (i) command(`wb-ring-${i}`, `Go to recent place ${i}`, () => { if (i < RING.list.length) { RING.sel = i; ringDone(true); } }, 'ring', digit);
  }
  command('wb-desk-prev', 'Go to the previous desk', deskBack, 'leader', '`');
  command('wb-desk-new', 'Make a new desk with the selection', () => deskNew(), 'leader-d', 'n');
  command('wb-desk-query', 'Make or change a query desk', deskQueryAsk, 'leader-d', 'q');
  command('wb-desk-rename', 'Rename this desk', deskRename, 'leader-d', 'r');
  command('wb-desk-pin', 'Pin or unpin this desk', deskPin, 'leader-d', 'p');
  command('wb-desk-off', 'Take the selection off this desk', () => deskSend(0), 'leader-d', 'x');
  command('wb-desk-which', 'Show the desks holding the selected item', deskAlso, 'leader-d', 'i');
  command('wb-desk-delete', 'Delete this desk without removing its cards', deskDelete, 'leader-d', 'k');
  command('wb-desk-promote', 'Promote the selection to the Board', deskPromote, 'leader-d', 'b');
  command('wb-desk-sticky', 'Toggle the selected cards on every desk', deskSticky, 'leader-d', 's');
  command('wb-desk-layout', 'Cycle the desk layout: free, tile, columns', deskLayout, 'leader-d', 't');
  command('wb-desk-open', 'Open the active folder as a desk', deskOpenFolder, 'leader-d', 'o');
  command('wb-desk-revert', 'Revert this desk to its saved state', deskRevert, 'leader-d', 'u');
  command('wb-desk-keep', 'Make this the saved state of the desk', deskSaveState, 'leader-d', 'w');
  command('wb-attn-next', 'Go to the next item that needs attention', attnNext, 'leader', '!');
  command('wb-overlay', 'Toggle the scratch overlay', ovlToggle, 'leader', 'x');
  command('wb-overlay-send', 'Move the selection into or out of the scratch overlay', ovlSend, 'leader-m', 'x');
  command('wb-overview', 'Show an overview of every desk', () => {
    if (fromLeader()) leaveCard(leaderTarget());
    ovwOpen();
  }, 'leader', 'g');
  command('wb-overview-close', 'Leave the overview without moving', ovwClose, 'overview', 'ESC');
  command('wb-overview-go', 'Go to the selected desk', () => ovwGo(), 'overview', 'RET');
  command('wb-overview-back', 'Delete a letter from the overview search', () => { OVW.q = OVW.q.slice(0, -1); ovwRender(); }, 'overview', 'DEL');
  command('wb-ring', 'Show recent desks, tabs and views', () => {
    if (fromLeader()) leaveCard(leaderTarget());
    ringOpen();
  }, 'leader', 'w');
  command('wb-ring-next', 'Select the next recent place', () => ringStep(1), 'ring', 'w TAB <down> <right>');
  command('wb-ring-prev', 'Select the previous recent place', () => ringStep(-1), 'ring', 'W S-TAB <up> <left>');
  command('wb-ring-go', 'Go to the selected recent place', () => ringDone(true), 'ring', 'RET SPC');
  command('wb-ring-close', 'Close recent places without moving', () => ringDone(false), 'ring', 'ESC');
  command('wb-hints-cancel', 'Close hints', hintsClose, 'hints', 'ESC');
  command('wb-hints-back', 'Delete a letter from the hint', () => {
    HINTS.typed = HINTS.typed.slice(0, -1);
    for (const item of HINTS.items) item.el.hidden = !item.label.startsWith(HINTS.typed);
  }, 'hints', 'DEL');
  command('wb-arrange-narrower', 'Make the selected card narrower', () => arrangeSize(-1, 0), 'arrange', 'H');
  command('wb-arrange-taller', 'Make the selected card taller', () => arrangeSize(0, 1), 'arrange', 'J');
  command('wb-arrange-shorter', 'Make the selected card shorter', () => arrangeSize(0, -1), 'arrange', 'K');
  command('wb-arrange-wider', 'Make the selected card wider', () => arrangeSize(1, 0), 'arrange', 'L');
  command('wb-arrange-done', 'Keep the arrangement', () => arrangeDone(false), 'arrange', 'RET m');
  command('wb-arrange-cancel', 'Restore the previous arrangement', () => arrangeDone(true), 'arrange', 'ESC');

  command('wb-up', 'Hide the focus tab or leave the workspace', () => FOCUS.cur ? focusHide() : wsLeave(), 'leader', 'u');
  optional('wb-tab-close', 'Close this focus tab', id => focusClose(id ?? FOCUS.cur), 'leader', 'q', () => !!FOCUS.cur);
  command('wb-tab-next', 'Go to the next focus tab', () => focusCycle(1), 'leader', 'n');
  command('wb-tab-prev', 'Go to the previous focus tab', () => focusCycle(-1), 'leader', 'p');
  for (const [key, mode] of [['e', 'free'], ['b', 'pack'], ['t', 'tile'], ['s', 'stack']] as const) {
    optional(`wb-folder-${mode}`, `Set the folder layout to ${mode}`, id => folderMode(mode, false, id), 'leader', key);
    optional(`wb-folder-${mode}*`, `Set the folder and nested folder layouts to ${mode}`, id => folderMode(mode, true, id), 'leader', key.toUpperCase());
  }
  for (const [key, perspective] of [['m', 'manual'], ['p', 'process'], ['f', 'fs'], ['t', 'tag'], ['j', 'journal'], ['l', 'link']] as const) {
    optional(`wb-persp-${perspective}`, `Switch to the ${perspective} perspective`, quiet => perspSet(perspective, quiet === 'quiet'), 'leader-v', key);
  }
  bind('leader', 'a', 'wb-address');
  command('wb-fullscreen', 'Toggle browser fullscreen', toggleFullscreen, 'leader', 'F');
  command('wb-leave', 'Leave the card without deselecting it', () => leaveCard(leaderTarget()), 'leader', 'ESC');
  command('wb-cancel', 'Cancel the leader', leaderClose, 'leader', 'C-g');
  command('wb-which-key', 'Show the leader bindings', () => leaderOpen());
  for (const [name, key] of [['ctrl-space', 'C-SPC'], ['ctrl-alt-space', 'C-M-SPC'], ['f1', 'F1']] as const) {
    register(`wb-leader-${name}`, 'Leader key: use ' + LEADERS[key].label, () => setLeader(key), undefined, () => leaderName() !== key);
  }
  command('wb-ws-last', 'Return to the last workspace', wsToggleLast);
  command('wb-workspace-switch', 'Switch workspace…', () => {
    const list = wsTop();
    askName('Workspace number: ' + list.map((f, i) => (i + 1) + ' ' + f.name).join('  ·  '), '', v => wsGo(+String(v).trim()));
  });
  command('wb-tile-aspect-cycle', 'Cycle the tiled folder aspect ratio', onCanvas(() => {
    const folder = activeFolderOf();
    if (folder) tileAspectCycle(folder); else toast('Pick a folder or something inside one.');
  }));
}
