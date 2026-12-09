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

// ------------------------------------------------------------------ views: one board, several ways to look at it
// Every view reads and writes the same S (nodes, edges, shapes) and the same page buffers,
// so switching never copies or forks data. The canvas stays mounted underneath the other views.
export let VIEW: ViewName = 'canvas';
export const VIEWS: ViewName[] = ['canvas', 'ranger', 'graph', 'editor', 'outline', 'tasks', 'review', 'agents'];
export const VIEW_NAMES: Record<ViewName, string> = { canvas: 'Canvas', ranger: 'Navigator', graph: 'Graph', editor: 'Editor', outline: 'Outline', tasks: 'Tasks', review: 'Review', agents: 'Agents' };
export const pages = () => nodeList().filter(n => n.kind === 'buffer');
export const pageText = (n: PageNode): string => FR.on && n.buf ? (frBufOf(n)?.text ?? n.snap ?? '') : roText(n);
export const isJournal = (n: BoardNode): boolean => /^\d{4}-\d\d-\d\d$/.test(n.name);
export function sortPages(list: PageNode[]): PageNode[] { return list.sort((a, b) => (isJournal(b) as unknown as number - (isJournal(a) as unknown as number)) || (isJournal(a) ? b.name.localeCompare(a.name) : a.name.localeCompare(b.name))); }
export function setView(v: string) {
  if (!VIEWS.includes(v as ViewName)) return;
  if (v !== VIEW) hashCancelRestore();
  if (v !== 'canvas') pdfQuoteJump?.finish();
  ringNote();   // the place being left, so the first switch away from it can come back
  const prev = VIEW; VIEW = v as ViewName;
  if (S && S.view !== v) { S.view = v as ViewName; dirty(); }
  document.body.dataset.view = v;
  $$('[data-view]').forEach(b => { b.classList.toggle('on', b.dataset.view === v); b.setAttribute('aria-selected', (b.dataset.view === v) as unknown as string); });
  $$('.view').forEach(p => { p.hidden = p.id !== 'v-' + v; });
  if (prev === 'graph' && v !== 'graph') graphStop();
  if (prev === 'agents' && v !== 'agents') meshClose();
  if (prev === 'tasks' && v !== 'tasks') brainTasksStop();
  if (v === 'agents') meshRender();
  if (v === 'graph') graphStart();
  if (v === 'editor') edEnsure();
  if (v === 'outline') renderOutline();
  if (v === 'tasks') { if (prev === 'tasks') void brainTasksRefresh(); else brainTasksStart(); }
  if (v === 'ranger') renderRanger();
  if (v === 'review') renderReview();
  $('#view-name')!.textContent = VIEW_NAMES[v as ViewName];
  if (v !== 'canvas') { if (tool !== 'select') setTool('select'); $('#st-addr')!.textContent = VIEW_NAMES[v as ViewName]; $('#st-zoom')!.textContent = ''; }
  else { $('#st-zoom')!.textContent = Math.round(cam().z * 100) + '%'; $('#st-addr')!.textContent = '–'; requestAnimationFrame(() => { for (const n of nodeList()) live[n.id]?.fitNow?.(); }); }
  ringNote();
}
// Pages changed somewhere: refresh whichever non-canvas view is showing.
export function refreshViews() {
  if (VIEW === 'editor') edInfo();
  else if (VIEW === 'outline') renderOutline();
  else if (VIEW === 'graph') graphRebuild();
  else if (VIEW === 'ranger') renderRanger();
}

export function registerSwitch(): void {
  $$('[data-view]').forEach(b => b.onclick = () => setView(b.dataset.view!));
}
