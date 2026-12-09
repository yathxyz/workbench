import { dirty } from '../board/persistence';
import { cam } from '../canvas/camera';
import { setTool } from '../canvas/input';
import { pdfQuoteJump } from '../cards/pdf';
import { $, $$ } from '../core/dom';
import { FR, live, nodeList, S, tool } from '../core/state';
import { frBufOf } from '../pages/edwin';
import { roText } from '../pages/readonly';
import { ringNote } from '../places/ring';
import { meshClose, meshRender } from './agents';
import { edEnsure, edInfo } from './editor';
import { graphRebuild, graphStart, graphStop } from './graph';
import { hashCancelRestore, renderRanger } from './navigator';
import { renderOutline } from './outline';
import { renderReview } from './review';
import { brainTasksRefresh, brainTasksStart, brainTasksStop } from './tasks';
import { boardView, disposeViews, mountView, viewById, type ViewContext } from './registry';

// ------------------------------------------------------------------ views: one board, several ways to look at it
// Every view reads and writes the same S (nodes, edges, shapes) and the same page buffers,
// so switching never copies or forks data. The canvas stays mounted underneath the other views.
export let VIEW: ViewName = 'canvas';
export const pages = () => nodeList().filter(n => n.kind === 'buffer');
export const pageText = (n: PageNode): string => FR.on && n.buf ? (frBufOf(n)?.text ?? n.snap ?? '') : roText(n);
export const isJournal = (n: BoardNode): boolean => /^\d{4}-\d\d-\d\d$/.test(n.name);
export function sortPages(list: PageNode[]): PageNode[] { return list.sort((a, b) => (isJournal(b) as unknown as number - (isJournal(a) as unknown as number)) || (isJournal(a) ? b.name.localeCompare(a.name) : a.name.localeCompare(b.name))); }
export function setView(v: string) {
  const next = viewById(v); if (!next) return;
  const changed = next.id !== VIEW;
  if (changed) hashCancelRestore();
  if (v !== 'canvas') pdfQuoteJump?.finish();
  ringNote();   // the place being left, so the first switch away from it can come back
  const prev = viewById(VIEW); VIEW = next.id;
  if (S && S.view !== VIEW) { S.view = VIEW; dirty(); }
  document.body.dataset.view = v;
  $$('[data-view]').forEach(b => { b.classList.toggle('on', b.dataset.view === v); b.setAttribute('aria-selected', (b.dataset.view === v) as unknown as string); });
  if (changed) prev?.hide();
  next.show();
  $('#view-name')!.textContent = next.title;
  if (next.id !== 'canvas') { if (tool !== 'select') setTool('select'); $('#st-addr')!.textContent = next.title; $('#st-zoom')!.textContent = ''; }
  ringNote();
}
// Pages changed somewhere: refresh whichever non-canvas view is showing.
export function refreshViews() {
  if (VIEW === 'editor') edInfo();
  else if (VIEW === 'outline') renderOutline();
  else if (VIEW === 'graph') graphRebuild();
  else if (VIEW === 'ranger') renderRanger();
}

function showCanvas() {
  $('#st-zoom')!.textContent = Math.round(cam().z * 100) + '%';
  $('#st-addr')!.textContent = '–';
  requestAnimationFrame(() => { for (const n of nodeList()) live[n.id]?.fitNow?.(); });
}

export function registerViews(): void {
  const context: ViewContext = { controls: $$('[data-view]'), select: setView };
  for (const view of [
    boardView('canvas', 'Canvas', showCanvas),
    boardView('ranger', 'Navigator', renderRanger),
    boardView('graph', 'Graph', graphStart, graphStop),
    boardView('editor', 'Editor', edEnsure),
    boardView('outline', 'Outline', renderOutline),
    boardView('tasks', 'Tasks', brainTasksStart, brainTasksStop, brainTasksRefresh),
    boardView('review', 'Review', renderReview),
    boardView('agents', 'Agents', meshRender, meshClose),
  ]) mountView(view, $(view.id === 'canvas' ? '#viewport' : '#v-' + view.id)!, context);
  addEventListener('pagehide', e => { if (!e.persisted) disposeViews(); });
}
