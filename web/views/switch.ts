import { ADOPTING, viewSave } from '../board/persistence';
import { AGENT_TOOLS, findNode } from '../board/tools';
import { cam } from '../canvas/camera';
import { setTool } from '../canvas/input';
import { jumpBuffer, jumpNode } from '../canvas/nodes';
import { makeArtifactView, syncArtifactPresentations } from '../cards/artifact';
import { dismissArtifactLink } from '../cards/artifact-link';
import { pdfQuoteJump } from '../cards/pdf';
import { $, el, isolatedText } from '../core/dom';
import { FR, live, nodeList, S, tool } from '../core/state';
import { frBufOf } from '../pages/edwin';
import { openPage } from '../pages/links';
import { roText } from '../pages/readonly';
import { ringNote } from '../places/ring';
import { toast } from '../shell/chrome';
import { mountFileFinder } from '../shell/file-finder';
import { cancelKeySurface } from '../shell/keyboard';
import { openPicker, palSearch } from '../shell/palette';
import { viewChoices, viewCommands } from '../shell/view-commands';
import { meshClose, meshHide, meshRender, mountAgents, openSessionTarget } from './agents';
import { edEnsure, edHide, edInfo, mountEditor, openEditorTarget } from './editor';
import { mountEditorBacklinks } from './editor-backlinks';
import { editorLayout, layoutTargets } from './editor-layout';
import { G, graphCenter, graphRebuild, graphSelect, graphStart, graphStop, mountGraph } from './graph';
import { imageView } from './image-reports';
import { hashCancelRestore, hashLeaveAddress, hideNavigator, mountNavigator, openNavigatorTarget, renderRanger } from './navigator';
import { mountOutline, openOutlineTarget, renderOutline } from './outline';
import { mountProcessList, prepareProcessList } from './process-list';
import { recordsView, recordTargets } from './records';
import { hideReview, mountReview, openReviewTarget, showReview } from './review';
import { brainTasksRefresh, brainTasksStart, brainTasksStop, mountTasks, openTaskTarget, prepareTaskTarget, taskFormUnsaved } from './tasks';
import { boardView, disposeViews, focusView, mountView, unmountView, viewById, viewsUnsaved, type BoardView } from './registry';
import { targetKind } from './targets';

// ------------------------------------------------------------------ views: one board, several ways to look at it
// Every view reads and writes the same S (nodes, edges, shapes) and the same page buffers,
// so switching never copies or forks data. The canvas stays mounted underneath the other views.
export let VIEW: ViewName = 'canvas';
// Both switching presentations and retargeting within one supersede deferred focus.
export let viewNavigation = 0;
// A visit starts when the owner asks, not when its asynchronous lookup finishes.
// Only allocate a controller for work that needs to observe the next visit.
let visit: AbortController | undefined;
export const currentVisit = () => (visit ??= new AbortController()).signal;
function endVisit() { const previous = visit; visit = undefined; previous?.abort(); }
export function beginVisit() { endVisit(); return currentVisit(); }
export const advanceViewNavigation = () => { endVisit(); return ++viewNavigation; };
// User focus choices can supersede a deferred focus without changing views or targets.
export let viewFocusIntent = 0;
export const advanceViewFocusIntent = () => ++viewFocusIntent;
export const pages = () => nodeList().filter(n => n.kind === 'buffer');
export const pageText = (n: PageNode): string => FR.on && n.buf ? (frBufOf(n)?.text ?? n.snap ?? '') : roText(n);
export const isJournal = (n: BoardNode): boolean => /^\d{4}-\d\d-\d\d$/.test(n.name);
export function sortPages(list: PageNode[]): PageNode[] { return list.sort((a, b) => (isJournal(b) as unknown as number - (isJournal(a) as unknown as number)) || (isJournal(a) ? b.name.localeCompare(a.name) : a.name.localeCompare(b.name))); }
// UI actions don't consume a result. Scheme, tools and bridge callers use the
// rejecting operation below; both paths display the same error.
export function setView(id: string, target?: JsonObject): void {
  void openView(id, target).catch(() => {});
}

type StaticViewName = Exclude<ViewName, `artifact:${string}`>;
const VIEW_TARGETS: Record<StaticViewName, readonly string[]> = {
  canvas: ['node', 'page'], ranger: ['address', 'file'], graph: ['node'], editor: ['file', 'buffer', 'page', 'scratch', 'process-list'],
  'editor-layout': layoutTargets,
  records: recordTargets,
  image: [],
  outline: ['node'], tasks: ['brain', 'agenda', 'task-capture'], review: ['deck'], agents: ['session', 'observed', 'agent-row', 'agent-tree'],
};
const ARTIFACT_VIEW = 'artifact:';

// Before consent, validate only the public address grammar, not the live registry.
const artifactId = (id: string) => /^[\w-]{1,64}$/.test(id); // wb-web's artifact storage key
export function validateArtifactViewRequest(id: string, target?: JsonObject): void {
  const kind = target === undefined ? undefined : targetKind(target);
  if (id === 'artifact' || id.startsWith(ARTIFACT_VIEW)) {
    if (id === 'artifact' ? kind !== 'artifact' : kind !== undefined) throw new Error('Invalid artifact view target');
    const nodeId = id === 'artifact' ? target!.id as string : id.slice(ARTIFACT_VIEW.length);
    if (!artifactId(nodeId)) throw new Error('Invalid artifact id');
  } else {
    if (!Object.hasOwn(VIEW_TARGETS, id)) throw new Error('Invalid view id');
    if (kind && !VIEW_TARGETS[id as StaticViewName].includes(kind)) throw new Error('Unsupported target kind for this view');
  }
}

function resolveViewRequest(id: string, target?: JsonObject): { view: BoardView; kind?: string } {
  if (!S) throw new Error('The board is still loading');
  if (typeof id !== 'string' || !id || id.length > 8192) throw new Error('Expected a view id');
  let kind = target === undefined ? undefined : targetKind(target);
  if (id === 'artifact') {
    if (kind !== 'artifact') throw new Error('An artifact view needs an artifact id');
    id = 'artifact:' + target!.id;
    kind = undefined;
  }
  const view = viewById(id);
  if (!view) throw new Error(`Unknown view: ${id}`);
  if (kind && (!view.targets?.includes(kind) || (!view.receive && !view.prepare))) throw new Error(`${view.title} cannot open a ${kind} target`);
  return { view, kind };
}

const NAVIGATION_TTL_MS = 30_000, NAVIGATION_COOLDOWN_MS = 2000;
const navigationCooldown = new WeakMap<ArtifactNode, number>();
let navigation: { source: ArtifactNode; revision: string; deadline: number; dismiss(): void } | undefined;

export function pendingArtifactNavigation(n: ArtifactNode): { revision: string; dismiss(): void } | undefined {
  return navigation?.source === n ? navigation : undefined;
}

export function openFromArtifact(open: typeof openView, id: string, target: JsonObject | undefined, source: ArtifactNode, revision: string, permitted: () => boolean, life: AbortSignal): void {
  // Only Graph can open directly; openView handles any missing target in the host.
  if (id === 'graph') {
    if (permitted()) void open(id, target).catch(() => {});
    return;
  }
  const now = performance.now(), deadline = now + NAVIGATION_TTL_MS;
  if (navigation && navigation.deadline <= now) navigation.dismiss();
  if (navigation || (navigationCooldown.get(source) ?? 0) > now) return;
  const review = $<HTMLButtonElement>('#navigation-review')!, dialog = $<HTMLDialogElement>('#navigation-dialog')!;
  const details = $('#navigation-target', dialog)!, confirm = $('#navigation-open', dialog)!, cancel = $('#navigation-cancel', dialog)!;
  const clear = () => {
    clearTimeout(expire); life.removeEventListener('abort', dismiss); navigation = undefined;
    review.disabled = true; review.onclick = null;
    dialog.onclose = dialog.oncancel = confirm.onclick = cancel.onclick = null;
    dialog.close(); details.replaceChildren();
  };
  const dismiss = () => { navigationCooldown.set(source, performance.now() + NAVIGATION_COOLDOWN_MS); clear(); };
  const expire = setTimeout(dismiss, NAVIGATION_TTL_MS);
  navigation = { source, revision, deadline, dismiss }; life.addEventListener('abort', dismiss, { once: true });
  review.disabled = false;
  review.onclick = e => {
    if (!e.isTrusted) return;
    if (performance.now() >= deadline || !permitted()) return dismiss();
    const key = id === 'artifact' ? ARTIFACT_VIEW + target!.id : id;
    const artifact = key.startsWith(ARTIFACT_VIEW), view = viewById(key);
    const field = (label: string, value: HTMLElement) => { const p = el('p', null, label + ': '); p.append(value); return p; };
    const fields = [
      field('Artifact name', isolatedText(source.name)),
      field('Artifact ID', isolatedText(source.id, 'ltr')),
      field('Revision', isolatedText(revision, 'ltr')),
      field('Requested view', el('strong', null, artifact ? 'Artifact' : view!.title)),
    ];
    if (artifact) {
      fields.push(field('Destination ID', isolatedText(key.slice(ARTIFACT_VIEW.length), 'ltr')));
      if (view) fields.push(field('Destination name', isolatedText(view.title)));
    } else if (target) {
      for (const [key, value] of Object.entries(target)) fields.push(field(key, isolatedText(String(value))));
    }
    details.replaceChildren(...fields);
    dialog.onclose = () => { if (!dialog.open) dismiss(); };
    dialog.oncancel = ev => { ev.preventDefault(); dismiss(); };
    cancel.onclick = dismiss;
    confirm.onclick = event => {
      if (!event.isTrusted) return;
      if (performance.now() >= deadline || !permitted()) return dismiss();
      clear(); void open(id, target).catch(() => {}); // openView presents errors to the owner, not to the requesting page
    };
    dialog.showModal();
  };
}

export async function openView(id: string, target?: JsonObject): Promise<void> {
  endVisit();
  try {
    const { view: next, kind } = resolveViewRequest(id, target);
    let deliver: (() => void | Promise<void>) | undefined;
    if (kind && next.prepare) {
      const request = currentVisit();
      try {
        const pending = next.prepare(target!, request);
        if (pending) deliver = await pending;
        if (request.aborted) return;
      } catch (e) {
        if (request.aborted) return;
        throw e;
      }
      if (!deliver && !next.receive) throw new Error(`${next.title} could not resolve the target`);
    }
    if (kind) hashCancelRestore();
    showView(next, !!kind);
    if (deliver) await deliver();
    else if (kind) await next.receive!(target!);
  } catch (e) {
    toast(isolatedText(e instanceof Error ? e.message : String(e)), 6000);
    throw e;
  }
}

/** Open a view on something the host itself made, outside the public target vocabulary: deliver puts it there. */
export async function openViewOn(id: ViewName, deliver: () => void | Promise<void>): Promise<void> {
  endVisit();
  try {
    if (!S) throw new Error('The board is still loading');
    const next = viewById(id);
    if (!next) throw new Error(`Unknown view: ${id}`);
    hashCancelRestore();
    showView(next, true);
    await deliver();
  } catch (e) {
    toast(isolatedText(e instanceof Error ? e.message : String(e)), 6000);
    throw e;
  }
}

function showView(next: BoardView, targeted: boolean) {
  const changed = next.id !== VIEW;
  if (changed || targeted) { cancelKeySurface(); ++viewNavigation; }
  if (changed) {
    navigation?.dismiss();
    dismissArtifactLink();
    hashCancelRestore();
    if (next.id !== 'ranger' && next.id !== 'canvas') hashLeaveAddress();
  }
  if (next.id !== 'canvas') pdfQuoteJump?.finish();
  ringNote();   // the place being left, so the first switch away from it can come back
  const prev = viewById(VIEW); VIEW = next.id;
  S.view = next.id; // serialized in this device's view, never in the shared board
  document.body.dataset.view = next.id;
  if (changed) prev?.hide();
  next.show(targeted);
  if (changed) focusView(next.id);
  $('#view-name')!.textContent = next.title;
  if (next.id !== 'canvas') { if (tool !== 'select') setTool('select'); $('#st-addr')!.textContent = next.title; $('#st-zoom')!.textContent = ''; }
  ringNote();
  if (changed && ADOPTING) viewSave(); // defer until adoption finishes, even though ringNote is paused
}
// Pages changed somewhere: refresh whichever non-canvas view is showing.
export function refreshViews() {
  if (VIEW === 'editor') edInfo();
  else if (VIEW === 'outline') renderOutline();
  else if (VIEW === 'graph') graphRebuild();
  else if (VIEW === 'ranger') renderRanger();
}

let canvasFitFrame = 0;
const cancelCanvasFit = () => cancelAnimationFrame(canvasFitFrame);

function showCanvas() {
  $('#st-zoom')!.textContent = Math.round(cam().z * 100) + '%';
  $('#st-addr')!.textContent = '–';
  cancelCanvasFit();
  canvasFitFrame = requestAnimationFrame(() => { for (const n of nodeList()) live[n.id]?.fitNow?.(); });
}

const artifacts = new Map<string, ArtifactNode>();

export function registerArtifactView(n: ArtifactNode): void {
  // Only ids accepted by the artifact store can become executable destinations.
  // This also bounds the depth of a dynamically declared keyboard prefix.
  if (!artifactId(n.id)) return;
  if (artifacts.get(n.id) === n) return;
  const { view, element } = makeArtifactView(n);
  document.body.append(element);
  const key = 'a ' + [...n.id].join(' ') + ' RET';
  mountView(view, element, openView, key);
  artifacts.set(n.id, n);
  editorLayout.syncBoard();
}

// Board adoption updates surviving nodes in place. A removed/replaced node
// cannot lend its sandbox, outstanding calls or grants to its successor.
export function syncArtifactViews(): void {
  syncArtifactPresentations();
  for (const [id, node] of artifacts) if (S.nodes[id] !== node) {
    const key = 'artifact:' + id;
    if (VIEW === key) setView('canvas');
    unmountView(key);
    artifacts.delete(id);
  }
  for (const n of nodeList()) if (n.kind === 'artifact') registerArtifactView(n);
  const active = viewById(VIEW);
  if (active && VIEW.startsWith('artifact:')) $('#view-name')!.textContent = active.title;
  editorLayout.syncBoard();
}

export function pickView(): void {
  openPicker('Switch view', viewChoices());
}

function openCanvasTarget(t: JsonObject): void {
  const n = Object.hasOwn(S.nodes, t.id as string) && S.nodes[t.id as string];
  if (!n || (t.kind === 'page' && n.kind !== 'buffer')) throw new Error('No such ' + t.kind + ': ' + t.id);
  if (!live[n.id]?.el?.contains(document.activeElement)) focusView('canvas', true);
  if (n.kind === 'buffer' && typeof t.pos === 'number') jumpBuffer(n, t.pos);
  else jumpNode(n);
}

export function registerViews(): void {
  viewCommands.register('wb-view-select', 'Switch view', pickView);
  const keys: Record<StaticViewName, string> = { canvas: '1', ranger: '2', graph: '3', editor: '4', outline: '5', tasks: '6', review: '7', agents: '8', 'editor-layout': 'l', records: 'r', image: 'i' };
  for (const view of [
    boardView('canvas', 'Canvas', { enter: showCanvas, leave: cancelCanvasFit, targets: VIEW_TARGETS.canvas, receive: openCanvasTarget }),
    boardView('ranger', 'Navigator', { mount: mountNavigator, enter: renderRanger, leave: hideNavigator, targets: VIEW_TARGETS.ranger, receive: openNavigatorTarget }),
    boardView('graph', 'Graph', { mount: mountGraph, enter: graphStart, leave: graphStop, targets: VIEW_TARGETS.graph, receive(t) {
      const id = t.id as string;
      if (!G.N.has(id)) throw new Error('No visible graph node: ' + id);
      graphSelect(id); graphCenter(id);
    } }),
    boardView('editor', 'Editor', { mount(ctx) {
      mountEditor(ctx); mountProcessList(ctx); mountEditorBacklinks(ctx); mountFileFinder(ctx);
    }, enter: edEnsure, leave: edHide, enterOnTarget: false,
      targets: VIEW_TARGETS.editor, prepare: prepareProcessList, receive: openEditorTarget }),
    editorLayout,
    imageView,
    boardView('outline', 'Outline', { mount: mountOutline, enter: () => renderOutline(), enterOnTarget: false, targets: VIEW_TARGETS.outline, receive: openOutlineTarget }),
    boardView('tasks', 'Tasks', { mount: mountTasks, enter: brainTasksStart, leave: brainTasksStop, refresh: brainTasksRefresh, targets: VIEW_TARGETS.tasks, prepare: prepareTaskTarget, receive: openTaskTarget, unsaved: taskFormUnsaved }),
    recordsView,
    boardView('review', 'Review', { mount: mountReview, enter: showReview, leave: hideReview, enterOnTarget: false, targets: VIEW_TARGETS.review, receive: openReviewTarget }),
    boardView('agents', 'Agents', { mount: mountAgents, enter: meshRender, leave: meshHide, enterOnTarget: false, targets: VIEW_TARGETS.agents, receive: openSessionTarget }),
  ]) {
    mountView(view, $(view.id === 'canvas' ? '#viewport' : '#v-' + view.id)!, openView, keys[view.id as StaticViewName]);
  }

  AGENT_TOOLS.push({
    name: 'open_view', description: 'Open a view, optionally on data. Examples: editor on {kind:\"file\",path}, tasks on {kind:\"brain\",id}, agents on {kind:\"session\",sid}, artifact on {kind:\"artifact\",id}. A string target retains the board tool’s canvas search, graph node or editor page-name behavior.',
    inputSchema: { type: 'object', properties: { view: { type: 'string' }, page: { type: 'string' }, target: { oneOf: [{ type: 'string' }, { type: 'object' }] } }, required: ['view'] },
    async run({ view, target, page }: { view: string; target?: string | JsonObject; page?: string }) {
      if (view === 'editor' && (page || typeof target === 'string')) {
        const name = page || target as string, n = findNode(name) || openPage(name, null, true);
        await openView(view, { kind: 'page', id: n.id }); return 'editor showing ' + n.name;
      }
      if (typeof target === 'string') {
        if (view === 'canvas') { await openView(view); const hit = palSearch(target, false)[0]; if (!hit?.run) throw new Error('No match: ' + target); await hit.run(); }
        else if (view === 'graph') { const n = findNode(target); if (!n) throw new Error('Unknown node: ' + target); await openView(view, { kind: 'node', id: n.id }); }
        else throw new Error(view + ' needs a plain target object');
      } else await openView(view, target);
      return 'showing ' + view;
    },
  });
  addEventListener('beforeunload', e => {
    if (viewsUnsaved()) { e.preventDefault(); e.returnValue = ''; }
  });
  addEventListener('pagehide', e => {
    if (e.persisted) return;
    meshClose(); // Page-owned terminal helper; unmounting Agents only parks it.
    disposeViews();
  });
}
