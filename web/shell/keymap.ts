import { OVL, RING } from '../board/persistence';
import { type CardNavDir, focusMove, optimise, swapWith } from '../canvas/arrangement';
import { cameraHistory, fitAll, zoomAt } from '../canvas/camera';
import { toggleTree } from '../canvas/cards';
import { setSpaceHeld, setTool } from '../canvas/input';
import { foldCycle, foldToggle, tileAspectCycle } from '../canvas/layout';
import { jumpNode } from '../canvas/nodes';
import { compact, LAYOUT_UNDO, layoutUndo, pickClear, PICKED, REMOVE_UNDO, removeSelection, removeUndo, SEL } from '../canvas/selection';
import { removeShape, selShape } from '../canvas/shapes';
import { TAG_FILTER, tagFilter, tagPrompt } from '../canvas/tags';
import { PDF_KC } from '../cards/pdf';
import { $ } from '../core/dom';
import { activeId, camBack, camFwd, FR, S, tool, VH, VW } from '../core/state';
import { attnNext, deskAlso, deskBack, deskDelete, deskGo, deskLayout, deskNew, deskOpenFolder, deskPin, deskPromote,
  deskQueryAsk, deskRename, deskRevert, deskSaveState, deskSend, deskSticky } from '../places/desks';
import { FOCUS, focusClose, focusCycle, focusHide, focusOpen, typeInto } from '../places/focus';
import { OVW, ovwClose, ovwGo, ovwMove, ovwOpen, ovwRender, ovwType } from '../places/overview';
import { perspSet } from '../places/perspectives';
import { ovlHide, ovlSend, ovlToggle, ringDone, ringOpen, ringStep } from '../places/ring';
import { WS, wsEnter, wsGo, wsLeave, wsToggleLast, wsTop } from '../places/workspace';
import { activeFolderOf, activeNode, arrangeDone, arrangeMove, arrangeOpen, arrangeSize, cardActions, folderMode,
  HINTS, hintsClose, hintsOpen, hintsType, LEADER, leaderKeyName, leaderName, leaderOpen, LEADERS, leaveCard, panBy,
  setLeader, toggleFullscreen } from './actions';
import { toast, toggleDockTerm } from './chrome';
import { askName, clearPalettePick, closeOverlays, cmd, onCanvas, openPalette } from './palette';
import { installViewCommands, viewCommands } from './view-commands';
import { installLayoutKeys } from '../views/layout-commands';
import { meshBack, meshByTask, meshEnter, meshMove } from '../views/agents';
import { G, graphCenter, graphSelect } from '../views/graph';
import { currentAddr, goAddr } from '../views/navigator';
import { setView, VIEW } from '../views/switch';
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
function graphOpen() { const b = G.sel && $('#g-card .ex-btns button') as HTMLButtonElement | null; if (b) b.click(); }

// The commands the keymaps of web/keys.ts name. A command returns false when it did nothing, so the browser keeps the key.
/* A command: the key event, the key's name, and 'leader' when the leader ran it. */
export type KeyCmdFn = (e?: KeyboardEvent, k?: string, via?: string) => unknown;
export let KC: Record<string, KeyCmdFn>;

// ---- K4 (§10.9): the board's keymaps are Edwin keymaps. When the frame runtime boots (Ed.hooks.beforeUserInit, so before
// the user's init.scm), every keymap of web/keys.ts becomes an Edwin keymap named wb-NAME-map (wb-canvas-map, wb-global-map,
// wb-leader-map, wb-leader-d-map …) and every board command a Scheme command wb-COMMAND (wb-hints, wb-desk-3, wb-card-left
// …) that runs it; the leader is a prefix key of global-map bound to wb-leader-map, so describe-key, where-is and
// describe-bindings know the board's keys from inside a page. The rows stay the board's data: a define-key on one of these
// keymaps (in ~/.config/edwin/init.scm, or evaluated in a page later) changes the board's binding, its which-key and the
// palette's labels at once. A binding to a wb- keymap is a prefix (under the leader only, as the board walks keys); one to
// any other Scheme command runs that command in the frame runtime. The checker runs over the result and says what breaks.
// Without the frame runtime (no edwind) the rows are the keys, as before.
class WbKeyStore extends Map<string, unknown> {
  owner = '';
  set(k: string, v: unknown) { super.set(k, v); if (this.owner) kmChanged(this.owner); return this; }
  delete(k: string) { const r = super.delete(k); if (this.owner) kmChanged(this.owner); return r; }
  clear() { super.clear(); if (this.owner) kmChanged(this.owner); }
}
export const KM4 = { obj: new Map<string, EdwinKeymap>(), name: new Map<EdwinKeymap, string>(), cmdOf: new Map<unknown, string>(), sym: new Map<string, string>(),
  ext: new Map<string, unknown>(), dirty: new Set<string>(), t: 0, leader: '', leaderWas: undefined as unknown, made: 0 };
const kmEdName = (map: string) => 'wb-' + map + '-map', kmCmdName = (cmd: string) => 'wb-' + cmd.replace(/\./g, '-');
export function frKeymaps() {
  const Ed = FR.Ed!, L = FR.L!, rowOf = new Map<string, WBKeyRow>();
  for (const rows of Object.values(WBKeys.MAPS)) for (const r of rows) if (!rowOf.has(r[1])) rowOf.set(r[1], r);
  for (const c of [...new Set([...Object.keys(KC), ...WBKeys.commands()])].sort()) {
    const name = kmCmdName(c), what = rowOf.get(c)?.[2] || c;
    if (!c.startsWith('view.')) L.CMD(name, '', '', what[0].toUpperCase() + what.slice(1) + ` (the board's ${c}).`, () => { kmRun(c); return false; });
    KM4.sym.set(name, c);
  }
  installViewCommands(L, Ed);
  installLayoutKeys(L, Ed);
  for (const [name, c] of KM4.sym) KM4.cmdOf.set(L.get(name), c);
  for (const name of Object.keys(WBKeys.MAPS)) kmMake(name);
  for (const [name, km] of KM4.obj) for (const r of WBKeys.MAPS[name]) km.map.set(r[0], r[1][0] === '>' ? KM4.obj.get(r[1].slice(1)) : L.intern(kmCmdName(r[1])));
  for (const km of KM4.obj.values()) (km.map as WbKeyStore).owner = KM4.name.get(km)!;
  frLeaderBind();
  L.call('provide', [L.intern('wb-keys')]);   // (when (featurep 'wb-keys) (define-key wb-canvas-map "g" 'wb-hints)): init.scm runs in edwind and Edwin on the desktop too
}
function kmMake(name: string): EdwinKeymap {
  const km = new FR.Ed!.Keymap(kmEdName(name)); km.map = new WbKeyStore();
  KM4.obj.set(name, km); KM4.name.set(km, name); FR.L!.set(kmEdName(name), km); return km;
}
// The leader of the board is a prefix in Edwin's global map; picking another leader moves it there and gives the old key back.
export function frLeaderBind() {
  const L = FR.L, lm = KM4.obj.get('leader'); if (!L || !lm) return;
  const g = L.get('global-map') as EdwinKeymap | undefined; if (!g?.map) return;
  if (KM4.leader) { if (KM4.leaderWas === undefined) g.map.delete(KM4.leader); else g.map.set(KM4.leader, KM4.leaderWas); }
  KM4.leader = leaderKeyName(); KM4.leaderWas = g.map.get(KM4.leader); g.map.set(KM4.leader, lm);
}
// A board command run from Edwin (M-x wb-hints, or a key a user bound to it): as the leader runs it, from the card that has the keys.
function kmRun(c: string) {
  setTimeout(() => {
    if (c.startsWith('edwin:')) return kmRunEdwin(c);
    if (c[0] === '>') return leaderOpen(c.slice(1));
    LEADER.target = document.activeElement as HTMLElement | null; KC[c]?.(undefined, undefined, 'leader');
  });
}
function kmRunEdwin(c: string) {
  const Ed = FR.Ed, L = FR.L, def = KM4.ext.get(c); if (!Ed || !L) return;
  try { if (L.Sym && def instanceof L.Sym) Ed.feedKey('<cmd:' + def.name + '>'); else L.call('call-interactively', [def]); }
  catch (e) { toast('Edwin: ' + (e?.message || e)); }
}
function kmChanged(name: string) { KM4.dirty.add(name); if (!KM4.t) KM4.t = setTimeout(kmFlush) as unknown as number; }
// What a binding in an Edwin keymap is on the board: a board command, a prefix ('>' and the keymap), or 'edwin:NAME'.
function kmCmd(def: unknown, from: string): string | null {
  const Ed = FR.Ed!, L = FR.L!;
  if (def instanceof Ed.Keymap) {
    if (KM4.name.has(def)) return '>' + KM4.name.get(def);
    if (!from.startsWith('leader')) return null;   // the board walks a sequence of keys only after the leader
    const name = 'leader-edwin-' + (++KM4.made), store = new WbKeyStore();   // a prefix define-key made under the leader ("y a")
    for (const [k, v] of def.map) store.set(k, v);
    def.map = store; KM4.obj.set(name, def); KM4.name.set(def, name); WBKeys.MAPS[name] = []; KM4.dirty.add(name); store.owner = name;
    return '>' + name;
  }
  if (def instanceof L.Sym) {
    if (KM4.sym.has(def.name)) return KM4.sym.get(def.name)!;
    let v: unknown; try { v = L.get(def.name); } catch {}
    if (v instanceof Ed.Keymap) return kmCmd(v, from);
    KM4.ext.set('edwin:' + def.name, def); return 'edwin:' + def.name;
  }
  if (KM4.cmdOf.has(def)) return KM4.cmdOf.get(def)!;
  if (def === undefined || def === null || def === false) return null;
  let nm = ''; try { nm = L.cmdName(def); } catch {}
  const key = 'edwin:' + (nm && !/[\s#<]/.test(nm) ? nm : 'lambda-' + (KM4.ext.size + 1));
  KM4.ext.set(key, def); return key;
}
export function kmFlush() {
  KM4.t = 0; if (!FR.Ed) return;
  const label = new Map<string, WBKeyRow>(); for (const rows of Object.values(WBKeys.MAPS)) for (const r of rows) if (!label.has(r[1])) label.set(r[1], r);
  for (const name of [...KM4.dirty]) {
    KM4.dirty.delete(name);
    const km = KM4.obj.get(name); if (!km) continue;
    const was = new Map(WBKeys.MAPS[name].map(r => [r[0], r])), rows: WBKeyRow[] = [];
    for (const [key, def] of km.map) {
      const cmd = kmCmd(def, name); if (!cmd) { FR.Ed.message(`${kmEdName(name)}: ${key} is not a board command or a wb- keymap; the board ignores it`); continue; }
      const old = was.get(key), like = label.get(cmd);
      rows.push(old && old[1] === cmd ? old : [key, cmd, like ? like[2] : cmd[0] === '>' ? 'prefix' : 'Edwin: ' + cmd.slice(6)]);
    }
    WBKeys.MAPS[name] = rows;
  }
  for (const [c, def] of KM4.ext) if (!KC[c]) KC[c] = () => kmRun(c);
  WBKeys.reindex();
  const r = WBKeys.check({ commands: new Set(Object.keys(KC)) });
  if (r.errors.length) { console.warn('keys after define-key:', r.errors); FR.Ed.message(`Board keys: ${r.errors[0]}${r.errors.length > 1 ? ` (and ${r.errors.length - 1} more; see the console)` : ''}`); }
  if (LEADER.on) leaderOpen(LEADER.prefix || undefined);
}

export function registerKeymap(): void {
  // Only the shipped view shortcuts have dedicated commands. Runtime instances use wb-open-view.
  const views: Record<string, KeyCmdFn> = {};
  for (const [, c] of WBKeys.MAPS.global) if (c.startsWith('view.')) {
    const id = c.slice(5), name = `wb-view-${id}` as const;
    views[c] = () => FR.ready ? viewCommands.run(name).catch(e => toast(e.message || String(e))) : setView(id);
  }
  KC = {
    ...PDF_KC,
    'palette.open': () => { clearPalettePick(); openPalette(''); },
    'palette.commands': () => { clearPalettePick(); openPalette('>'); },
    'dock.toggle': () => toggleDockTerm(),
    'pane.wider': () => { toggleSide(true); setPaneW((S.paneW || PANE_W) + 80, true); },
    'pane.narrower': () => { toggleSide(true); setPaneW((S.paneW || PANE_W) - 80, true); },
    'tree.toggle': () => toggleTree(),
    ...views,
    'agents.next': () => meshMove(1), 'agents.prev': () => meshMove(-1), 'agents.enter': () => meshEnter(), 'agents.back': () => meshBack(),
    'agents.source': () => $('#mesh-detail .mesh-switch')?.click(),
    'agents.group': () => meshByTask.click(),
    ...Object.fromEntries([0, 1, 2, 3, 4, 5, 6, 7, 8, 9].flatMap(i => [['desk.' + i, () => deskGo(i)], ['desk.send.' + i, () => deskSend(i)],
      ['desk.follow.' + i, () => deskSend(i, { follow: true })], ['desk.also.' + i, () => deskSend(i, { keep: true })]])),
    'desk.prev': () => deskBack(), 'desk.new': () => deskNew(), 'desk.query': () => deskQueryAsk(), 'desk.rename': () => deskRename(), 'desk.pin': () => deskPin(),
    'desk.off': () => deskSend(0), 'desk.which': () => deskAlso(), 'desk.delete': () => deskDelete(),
    'desk.promote': () => deskPromote(), 'desk.sticky': () => deskSticky(), 'desk.layout': () => deskLayout(), 'desk.open': () => deskOpenFolder(), 'desk.revert': () => deskRevert(), 'desk.keep': () => deskSaveState(),
    'attn.next': () => attnNext(), overlay: () => ovlToggle(), 'overlay.send': () => ovlSend(),
    overview: (e, k, via) => { if (via === 'leader') leaveCard(LEADER.target); ovwOpen(); }, 'overview.close': () => ovwClose(), 'overview.go': () => ovwGo(),
    'overview.left': () => ovwMove(-1, 0), 'overview.right': () => ovwMove(1, 0), 'overview.up': () => ovwMove(0, -1), 'overview.down': () => ovwMove(0, 1),
    'overview.letter': (e, k) => ovwType(k!), 'overview.back': () => { OVW.q = OVW.q.slice(0, -1); ovwRender(); },
    ...Object.fromEntries([0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map(i => ['overview.' + i, () => ovwGo(i)])),
    ring: (e, k, via) => { if (via === 'leader') leaveCard(LEADER.target); ringOpen(); }, 'ring.next': () => ringStep(1), 'ring.prev': () => ringStep(-1),
    'ring.go': () => ringDone(true), 'ring.close': () => ringDone(false), ...Object.fromEntries([1, 2, 3, 4, 5, 6, 7, 8, 9].map(i => ['ring.' + i, () => { if (i < RING.list.length) { RING.sel = i; ringDone(true); } }])),
    'ws.last': () => wsToggleLast(),
    esc: () => { if (VIEW === 'graph' && G.sel) graphSelect(null); else if (tool !== 'select') setTool('select'); else if (PICKED.size) pickClear(); else if (OVL.on) ovlHide(); else if (FOCUS.cur) focusHide(); else if (WS.cur) wsLeave(); else if (TAG_FILTER) tagFilter(''); else return false; },
    help: () => { $('#help')!.hidden = false; },
    'overlay.close': () => closeOverlays(),
    // canvas
    ...Object.fromEntries(([['left', 'h'], ['down', 'j'], ['up', 'k'], ['right', 'l']] as [string, CardNavDir][]).flatMap(([d, k]) => [['card.' + d, () => focusMove(k)], ['card.swap' + d[0].toUpperCase() + d.slice(1), () => swapWith(k)],
      ['graph.' + d, () => graphMove(k)], ['arrange.' + d, () => arrangeMove(({ h: -1, l: 1 } as Partial<Record<CardNavDir, number>>)[k] || 0, ({ k: -1, j: 1 } as Partial<Record<CardNavDir, number>>)[k] || 0)]])),
    'arrange.narrower': () => arrangeSize(-1, 0), 'arrange.wider': () => arrangeSize(1, 0), 'arrange.shorter': () => arrangeSize(0, -1), 'arrange.taller': () => arrangeSize(0, 1),
    'arrange.done': () => arrangeDone(false), 'arrange.cancel': () => arrangeDone(true), arrange: () => arrangeOpen(),
    hints: (e, k, via) => { if (via === 'leader') leaveCard(LEADER.target); hintsOpen('pick'); },
    'hints.letter': (e, k) => hintsType(k!), 'hints.back': () => { HINTS.typed = HINTS.typed.slice(0, -1); for (const it of HINTS.items) it.el.hidden = !it.label.startsWith(HINTS.typed); }, 'hints.cancel': () => hintsClose(),
    // the browser keeps these keys: its copy, cut and paste events reach the board's handlers (F-A32)
    'clip.copy': () => false, 'clip.cut': () => false, 'clip.paste': () => false,
    'card.actions': () => cardActions(), 'graph.actions': () => cardActions(), 'graph.open': () => graphOpen(),
    'card.enter': () => { const n = activeNode(); if (!n) return false; n.kind === 'frame' ? wsEnter(n) : typeInto(n); },
    'card.tab': () => { const n = activeNode(); if (!n) return false; focusOpen(n); },
    'fold.toggle': (e, k, via) => { if (FOCUS.cur && via !== 'leader') return false; foldToggle(); },
    'fold.cycle': (e, k, via) => { if (FOCUS.cur && via !== 'leader') return false; foldCycle(); },
    'pan.left': () => panBy(-1, 0), 'pan.right': () => panBy(1, 0), 'pan.up': () => panBy(0, -1), 'pan.down': () => panBy(0, 1),
    'zoom.in': () => zoomAt(VW() / 2, VH() / 2, 1.25), 'zoom.out': () => zoomAt(VW() / 2, VH() / 2, 0.8),
    'zoom.card': () => { const n = activeNode(); if (!n) return toast('Select a card first: h j k l, or f for hints.'); jumpNode(n, 1); },
    fit: () => fitAll(),
    'camera.back': () => cameraHistory(camBack, camFwd),
    'camera.forward': () => cameraHistory(camFwd, camBack),
    compact: () => compact(PICKED.size ? 'selection' : 'all'),
    'optimise.board': () => optimise(null),
    'optimise.folder': () => { const f = activeFolderOf(); f ? optimise(f) : toast('Pick a folder or something inside one.'); },
    tag: () => tagPrompt(activeNode()),
    'selection.remove': () => { if (PICKED.size || SEL.strokes.size || SEL.shapes.size) removeSelection(); else if (selShape) removeShape(selShape); else return false; },
    'undo.layout': () => { if (!(LAYOUT_UNDO || REMOVE_UNDO)) return false; LAYOUT_UNDO ? layoutUndo() : removeUndo(); },
    'pan.hold': () => { setSpaceHeld(true); return false; },
    ...Object.fromEntries(['select', 'rect', 'diamond', 'ellipse', 'arrow', 'area', 'pen', 'text', 'erase'].map(t => ['tool.' + t, () => setTool(t)])),
    // leader
    up: () => FOCUS.cur ? focusHide() : wsLeave(),
    'tab.close': () => FOCUS.cur && focusClose(FOCUS.cur), 'tab.next': () => focusCycle(1), 'tab.prev': () => focusCycle(-1),
    ...Object.fromEntries((['free', 'pack', 'tile', 'stack'] as FrameMode[]).flatMap(m => [['folder.' + m, () => folderMode(m)], ['folder.' + m + '*', () => folderMode(m, true)]])),
    address: () => askName('Address (board:/path · fs:@host/dir · note:Title#Heading · tag:x · journal:2026/10/10 · link:Page)', currentAddr(), v => goAddr(v)),
    fullscreen: () => toggleFullscreen(),
    leave: () => leaveCard(LEADER.target),
    cancel: () => {},
    ...Object.fromEntries((['manual', 'process', 'fs', 'tag', 'journal', 'link'] as PerspName[]).map(p => ['persp.' + p, () => perspSet(p)])),
  };
  { const missing = [...WBKeys.commands()].filter(c => !KC[c]); if (missing.length) console.error('keys: bound but not defined: ' + missing.join(', ')); }
  cmd('Workspace: enter the active folder', () => { const n = (activeId && S.nodes[activeId]) as BoardNode | null; if (n?.kind === 'frame') wsEnter(n); else toast('Pick a folder first.'); }, '@card.enter');
  cmd('Workspace: step out', () => wsLeave(), '@esc', () => !!WS.cur);
  cmd('Workspace: switch…', () => { const list = wsTop(); askName('Workspace number: ' + list.map((f, i) => (i + 1) + ' ' + f.name).join('  ·  '), '', v => wsGo(+String(v).trim())); });
  cmd('Workspace: last', () => wsToggleLast(), '@ws.last');
  cmd('Focus: open the active node as a tab', () => { const n = activeId && S.nodes[activeId]; if (n) focusOpen(n); else toast('Pick a node first.'); }, '@card.tab');
  cmd('Type into the active node', () => { const n = activeId && S.nodes[activeId]; if (n && n.kind !== 'frame') typeInto(n); else toast('Pick a node first.'); }, '@card.enter');
  cmd('Focus: back to the canvas', () => focusHide(), '@esc', () => !!FOCUS.cur);
  cmd('Focus: close this tab', () => focusClose(FOCUS.cur), '@tab.close', () => !!FOCUS.cur);
  cmd('Focus: next tab', () => focusCycle(1), '@tab.next', () => FOCUS.tabs.length > 1);
  cmd('Layout: optimise the board', onCanvas(() => optimise(null)), '@optimise.board');
  cmd('Folder: next tile aspect ratio (⊞ again on a tiled folder)', onCanvas(() => { const n = activeId && S.nodes[activeId]; const f = n && (n.kind === 'frame' ? n : n.in && S.nodes[n.in] as FrameNode); f ? tileAspectCycle(f) : toast('Pick a folder or something inside one.'); }));
  cmd('Layout: optimise the active folder', onCanvas(() => KC['optimise.folder']()), '@optimise.folder');
  cmd('Fullscreen (browser)', () => toggleFullscreen(), '@fullscreen');
  cmd('Leader key: which-key list', () => leaderOpen(), 'Ctrl-Space');
  cmd('Hints: label the cards and buttons on screen, type one to pick it', () => KC.hints(), '@hints');
  cmd('Card: actions of the selected card…', () => cardActions(), '@card.actions', () => !!activeNode());
  cmd('Card: arrange it with the keys (move, resize)', onCanvas(() => arrangeOpen()), '@arrange', () => !!activeNode());
  cmd('Zoom in', onCanvas(() => KC['zoom.in']()), '@zoom.in');
  cmd('Zoom out', onCanvas(() => KC['zoom.out']()), '@zoom.out');
  cmd('Zoom to the selected card', onCanvas(() => KC['zoom.card']()), '@zoom.card', () => !!activeNode());
  for (const k of Object.keys(LEADERS) as LeaderName[]) cmd('Leader key: use ' + LEADERS[k].label, () => setLeader(k), '', () => leaderName() !== k);
}
