import { AGENT_TOOLS, findNode } from '../board/tools';
import { cam } from '../canvas/camera';
import { jumpBuffer, jumpNode } from '../canvas/nodes';
import { $ } from '../core/dom';
import { live, nodeList, S } from '../core/state';
import { openPage } from '../pages/links';
import { mountFileFinder } from '../shell/file-finder';
import { openPicker, palSearch } from '../shell/palette';
import { viewChoices, viewCommands } from '../shell/view-commands';
import { meshClose, meshHide, meshRender, mountAgents, openSessionTarget } from './agents';
import { mountView } from './context';
import { edEnsure, edHide, mountEditor, openEditorTarget } from './editor';
import { mountEditorBacklinks } from './editor-backlinks';
import { editorLayout } from './editor-layout';
import { G, graphCenter, graphSelect, graphStart, graphStop, mountGraph } from './graph';
import { imageView } from './image-reports';
import { hideNavigator, mountNavigator, openNavigatorTarget, renderRanger } from './navigator';
import { mountOutline, openOutlineTarget, renderOutline } from './outline';
import { mountProcessList, prepareProcessList } from './process-list';
import { recordsView } from './records';
import { boardView, disposeViews, focusView } from './registry';
import { hideReview, mountReview, openReviewTarget, showReview } from './review';
import { openView, VIEW_TARGETS, type StaticViewName } from './switch';
import { brainTasksRefresh, brainTasksStart, brainTasksStop, mountTasks, openTaskTarget, prepareTaskTarget, taskFormUnsaved } from './tasks';

// The views that are always there, each with its pane and key.
let canvasFitFrame = 0;
const cancelCanvasFit = () => cancelAnimationFrame(canvasFitFrame);

function showCanvas() {
  $('#st-zoom')!.textContent = Math.round(cam().z * 100) + '%';
  $('#st-addr')!.textContent = '–';
  cancelCanvasFit();
  canvasFitFrame = requestAnimationFrame(() => { for (const n of nodeList()) live[n.id]?.fitNow?.(); });
}

function pickView(): void {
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
  addEventListener('pagehide', e => {
    if (e.persisted) return;
    meshClose(); // Page-owned terminal helper; unmounting Agents only parks it.
    disposeViews();
  });
}
