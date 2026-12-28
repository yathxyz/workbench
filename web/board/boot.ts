import { bootFetch, type BootFetched, bootScreen, resetBootTries } from './connection';
import { bindBoardScope, camLoad, cleanBoard, dirty, OVL, RING, SAVE, serialize, viewLoad, viewSave } from './persistence';
import { INFO, Rpc, setDaemonInfo, setRpc } from './rpc';
import { attnFocus } from './shell-tools';
import { applyCam, cam, camTarget, s2w } from '../canvas/camera';
import { mount, renderTree, toggleTree } from '../canvas/cards';
import { renderLinks } from '../canvas/edges';
import { commitStroke, renderInk } from '../canvas/ink';
import { depthOf, relayout, restack, separateAll } from '../canvas/layout';
import { acpButton } from '../cards/agent';
import { loadAgentDrafts } from '../cards/agent-drafts';
import { shelveDrafts } from '../cards/session-undo';
import { $, $$ } from '../core/dom';
import { FR, frameList, inkColor, live, nodeList, S, setBoard, setBoardEtag, setBooted, setHubStarted, setInkColor,
  setStoredCamera, today, viewport } from '../core/state';
import { toast } from '../core/toast';
import { appPath } from '../core/urls';
import { frBoot } from '../pages/edwin';
import { scheduleCrossRefresh } from '../pages/links';
import { perspEdgesRebuild } from '../places/filesystem';
import { focusRestoreTabs } from '../places/focus';
import { PERSP, PERSP_NAMES, perspChip, perspCur, perspSet } from '../places/perspectives';
import { RING_MAX } from '../places/ring';
import { detectMode, setTheme, sideTab, toggleDock } from '../shell/chrome';
import { finishedLoad } from '../views/finished';
import { madeLoad } from '../views/made';
import { unseenLoad } from '../views/unseen';
import { hashInit, RG } from '../views/navigator';
import { viewById } from '../views/registry';
import { setView, syncArtifactViews } from '../views/switch';
import { PANE_W, setPaneW, setTreeW, toggleSide, TREE_W, wirePaneGrip } from '../views/tasks';

// ------------------------------------------------------------------ seed board
const PLANS = `# Canvas workspace

## Rollout

- Ship terminals as trees first. Ink second.
- Code freeze on Friday before the demo.
  - Runbook lives in [[log]]; the build runs in [[ops]].
- DOING Wire the side-pane assistant into every view
- TODO Try the [[graph]] layout on a bigger board
- DONE Outline pages with backlinks

## Ideas

- Pipe a terminal selection into [[log]].
- Circle words with the pen; the circle follows its line.
- Search finds pages and commands: try \`plans › Rollout ¶2\`.
`;
function seed(): Board {
  const B: Board = { v: 5, nodes: {}, edges: [], strokes: [], shapes: [], views: {}, cam: { x: 0, y: 0, z: 0.5 }, fresh: true };
  const add: (n: BoardNode) => void = n => { B.nodes[n.id] = n; };
  // canvas-workbench: a free folder (no gravity) with a nested box of machines
  add({ id: 'fCW', kind: 'frame', name: 'canvas-workbench', shape: 'folder', mode: 'free', x: 0, y: 0, w: 2130, h: 1100 });
  add({ id: 'fMach', kind: 'frame', name: 'machines', shape: 'box', mode: 'free', in: 'fCW', x: 1050, y: 70, w: 1040, h: 1000 });
  add({ id: 'plans', kind: 'buffer', name: 'plans', in: 'fCW', x: 40, y: 50, w: 560, h: 470, text: PLANS,
    anchors: [{ id: 'a-freeze', label: 'freeze', pos: PLANS.indexOf('freeze on'), quote: 'freeze on Friday', prefix: 'Code ' }] });
  add({ id: 'log', kind: 'buffer', name: 'log', in: 'fCW', x: 640, y: 50, w: 370, h: 400, text: '# log\n\n- Select text in [[ops]], then press ⇢ on ops.\n' });
  add({ id: 'agent', kind: 'term', backend: 'pty', cmd: '', name: 'claude', tags: ['agent'], env: {}, in: 'fCW', x: 40, y: 560, w: 560, h: 400 });
  add({ id: 'ops', kind: 'term', backend: 'pty', name: 'ops', in: 'fMach', x: 1090, y: 110, w: 640, h: 360, env: { PROJECT: 'canvas' } });
  add({ id: 'build', kind: 'term', backend: 'pty', name: 'build', in: 'fMach', x: 1090, y: 580, w: 440, h: 300, spawnFrom: 'ops', env: { PROJECT: 'canvas', STAGE: 'build' } });
  add({ id: 'logs', kind: 'term', backend: 'pty', name: 'logs', in: 'fMach', x: 1580, y: 580, w: 440, h: 300, spawnFrom: 'ops', env: { PROJECT: 'canvas', STAGE: 'logs' } });
  // scratch: a round folder in pack mode; items flow into rows
  add({ id: 'fScratch', kind: 'frame', name: 'scratch', shape: 'round', mode: 'pack', x: 0, y: 1220, w: 1240, h: 700 });
  add({ id: 'reading', kind: 'buffer', name: 'reading', in: 'fScratch', order: 2, x: 0, y: 1220, w: 420, h: 260, text: '# reading\n\n- Logseq: pages are outlines; links make the graph.\n- Excalidraw: sketch over everything, arrows bind.\n- LATER Compare with [[plans]] and the journal.\n' });
  add({ id: 'scratchpad', kind: 'buffer', name: 'scratchpad', in: 'fScratch', order: 3, x: 0, y: 1220, w: 340, h: 260, text: '# scratchpad\n\n- Drag any node in here: it joins the row where you drop it.\n- Drag it out again and it stays where you leave it.\n' });
  // homelab: a folder stacked into a deck; its items keep their places for when it is spread
  add({ id: 'fLab', kind: 'frame', name: 'homelab', shape: 'folder', mode: 'stack', prevMode: 'free', x: 2250, y: 40, w: 300, h: 230, openW: 1000, openH: 560 });
  add({ id: 'hosts', kind: 'buffer', name: 'hosts', in: 'fLab', order: 0, x: 2280, y: 70, w: 420, h: 500, text: '# hosts\n\n- nas: 192.0.2.12, zfs pool `tank`\n- pi: 192.0.2.20, runs the backups\n- TODO Rotate the backup key on [[pi]]\n' });
  add({ id: 'labsh', kind: 'term', backend: 'pty', name: 'sh', in: 'fLab', order: 1, x: 2740, y: 70, w: 480, h: 290, env: { SITE: 'homelab' } });
  add({ id: 'backup', kind: 'buffer', name: 'backup-rotation', in: 'fLab', order: 2, x: 2740, y: 390, w: 480, h: 180, text: '# backup-rotation\n\nNotes for the backup rotation: check the hosts page, run the steps in sh.\n' });
  add({ id: 'journal', kind: 'buffer', name: today(), x: 2250, y: 640, w: 380, h: 470,
    text: `# ${today()}\n\n- Folders are containers on the canvas. Drag anything by its header into a folder.\n- Each folder is ◻ free, ▦ packed or ❐ stacked: the buttons sit on its tab.\n- Freeze reminder: ((plans#freeze))\n- TODO Drag [[reading]] out of scratch and drop it in canvas-workbench\n- TODO Spread the homelab deck (double-click it), then stack it again\n- DONE Sketch the [[canvas]] layout\n- ` });
  B.edges.push({ id: 'e1', from: 'ops', to: 'build', type: 'spawn' }, { id: 'e2', from: 'ops', to: 'logs', type: 'spawn' },
    { id: 'e4', from: 'ops', to: 'log', type: 'pipe' }, { id: 'e5', from: 'labsh', to: 'hosts', type: 'pipe' });
  B.shapes.push(
    { id: 'sh-idea', type: 'ellipse', color: 'red', x: 1150, y: 940, w: 250, h: 92, text: 'cache the build?', seed: 11 },
    { id: 'sh-arrow', type: 'arrow', color: 'red', x1: 0, y1: 0, x2: 0, y2: 0, seed: 12, a: { id: 'sh-idea', dx: 125, dy: 0 }, b: { id: 'build', dx: 190, dy: 302 } },
    { id: 'sh-note', type: 'text', color: 'blue', x: 1770, y: 470, w: 250, h: 62, text: 'children inherit\nfolder + env', seed: 13 },
    { id: 'sh-q', type: 'diamond', color: 'ink', x: 2700, y: 700, w: 220, h: 110, text: 'ship it?', seed: 14 },
  );
  return B;
}
// Hand-drawn ellipse around "freeze on Friday", anchored to its line, made after layout so it fits the real glyphs.
function seedInk() {
  const n = S.nodes.plans as PageNode | undefined, t = !FR.on && live.plans?.snap?.firstChild; if (!n || !t) return;   // without edwind the text is laid out in a read-only page
  const i = (n.text || '').indexOf('freeze on Friday'); if (i < 0) return;
  const rg = document.createRange(); rg.setStart(t, i); rg.setEnd(t, i + 16);
  const a = rg.getBoundingClientRect(); if (!a.width) return;
  const r = viewport.getBoundingClientRect(), p0 = s2w(a.left - r.left, a.top - r.top), p1 = s2w(a.right - r.left, a.bottom - r.top);
  const cx = (p0.x + p1.x) / 2, cy = (p0.y + p1.y) / 2, rx = (p1.x - p0.x) / 2 + 12, ry = (p1.y - p0.y) / 2 + 7;
  const pts: [number, number, number][] = [];
  for (let t = 0; t <= 1.12; t += 0.02) {
    const ang = -2.6 + t * Math.PI * 2, wob = 1 + 0.04 * Math.sin(t * 9);
    pts.push([cx + Math.cos(ang) * rx * wob + t * 4, cy + Math.sin(ang) * ry * wob, 0.35 + 0.4 * Math.sin(t * Math.PI)]);
  }
  const prev = inkColor; setInkColor('red');
  commitStroke(pts, false, 3);
  setInkColor(prev);
}

// ------------------------------------------------------------------ boot
export async function boot() {
  // @font-face fonts load lazily: wait for the faces xterm and the Edwin frames measure (at most 1.5 s)
  try { await Promise.race([Promise.all([document.fonts.load('13px "JetBrainsMono Nerd Font Mono"'), document.fonts.load('13px "Noto Sans"')]), new Promise(r => setTimeout(r, 1500))]); } catch {}
  let b: BootFetched<Board | null>, info: BootFetched<DaemonInfo>;
  try { b = await bootFetch<Board | null>('/api/board'); info = await bootFetch<DaemonInfo>('/api/info'); } catch (e) { return bootScreen(e); }
  const v = b.body?.v;
  if (!(b.body === null && b.etag === '"empty"') && v !== 0 && v !== 5) return bootScreen({ kind: 'format', v: b.body === null ? 'null' : v });
  setBoardEtag(b.etag); setDaemonInfo(info.body); setHubStarted(INFO!.hub?.startedAt); resetBootTries();
  FR.on = INFO!.edit === true;
  setBoard(v === 5 ? b.body! : seed());   // the server's empty board and Reset Board both start from the seed
  bindBoardScope(b.scope); loadAgentDrafts();
  setStoredCamera(S.cam); S.cam = camLoad() || { x: 0, y: 0, z: 1, ...(S.cam as Partial<Cam>) };
  // F-A22: the view comes from this device; a board from before it lends its own view once, and one saved inside a
  // perspective is turned back into the manual layout here.
  const view: Partial<BoardViewState> = viewLoad() || { focusTabs: S.focusTabs, persp: S.persp };
  const gone = cleanBoard(S);
  shelveDrafts(S.nodes);
  if (gone.size && view.ring) view.ring = view.ring.filter(k => !k.startsWith('tab:') || !gone.has(k.slice(4)));
  delete S.manual; S.persp = 'manual'; S.focusTabs = Array.isArray(view.focusTabs) ? view.focusTabs : [];
  // Persisted artifact destinations must exist when Edwin publishes commands, before the user's init.
  syncArtifactViews();
  // Only wait for the local command runtime, never the first /edit connection.
  await frBoot().catch(() => {});
  setRpc(new Rpc());
  if ('serviceWorker' in navigator && window.isSecureContext) navigator.serviceWorker.register(appPath('/sw.js')).catch(() => {});
  // No /api/hosts at boot: wb-web answers it 404 by design (multi-host is a v1 non-goal; DESIGN §3.5.5), so the call
  // only put an error in the console of every load.
  perspChip(); acpButton();
  { const f = new URLSearchParams(location.search).get('focus'); if (f) { history.replaceState(null, '', location.origin + location.pathname + location.hash); setTimeout(() => attnFocus(f), 600); } }   // opened by a notification (F-A12)
  if (separateAll()) { restack(); renderLinks(); }
  S.views = S.views || {}; S.strokes = S.strokes || []; S.shapes = S.shapes || [];
  setTheme(S.theme || 'auto'); setPaneW(S.paneW || PANE_W, false); setTreeW(S.treeW || TREE_W, false); wirePaneGrip();
  RG.bm = S.rgBookmarks || {};
  toggleSide(S.side ?? innerWidth >= 1500);
  for (const [k, v] of Object.entries(S.docks || {})) toggleDock(k, v);
  frameList().sort((a, b) => depthOf(a) - depthOf(b)).forEach(mount);
  nodeList().forEach(mount);
  frameList().sort((a, b) => depthOf(b) - depthOf(a)).forEach(f => relayout(f));
  restack(); toggleTree(S.tree ?? innerWidth >= 900); renderTree();
  renderLinks(); renderInk(null); scheduleCrossRefresh();
  const fresh = S.fresh; delete S.fresh;
  if (fresh) { Object.assign(cam(), camTarget(-30, -50, 2960, 1180, 1)); applyCam(); } else applyCam();
  if (fresh) requestAnimationFrame(() => setTimeout(() => { seedInk(); dirty(); }, 60));
  if (fresh) setTimeout(() => toast('Search finds pages and commands · Switch view to Navigator · drag items into folders · Help lists the keys', 7000), 600);
  const savedView = view.view || S.view;
  if (savedView && !viewById(savedView)) toast('Saved view is no longer available: ' + savedView);
  setView(savedView && viewById(savedView) ? savedView : fresh && innerWidth < 760 ? 'ranger' : 'canvas');
  ($$('.needs-mesh') as HTMLElement[]).forEach(e => { e.hidden = !INFO?.mesh; });
  void finishedLoad(); void madeLoad(); void unseenLoad();
  sideTab();
  detectMode();
  PERSP.cams = view.perspCams || {};
  RING.list = Array.isArray(view.ring) ? view.ring.filter(k => typeof k === 'string').slice(0, RING_MAX) : [];
  OVL.ids = Array.isArray(view.overlay) ? view.overlay.filter(id => S.nodes[id] && S.nodes[id].kind !== 'frame') : [];
  if (view.persp && view.persp !== 'manual' && PERSP_NAMES[view.persp]) { perspSet(view.persp, true); if (perspCur() === 'fs') setTimeout(() => { perspEdgesRebuild(); renderLinks(); }, 300); }
  restack(); focusRestoreTabs();
  setBooted(true); SAVE.lastJson = serialize(); viewSave();
  hashInit();   // navigate the mounted board before a later user action can take over
}
