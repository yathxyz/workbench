import { $ } from './dom';

// ------------------------------------------------------------------ state
export let S: Board = null!;         // persisted board
export function setBoard(value: typeof S): void { S = value; }
export const live: Record<string, LiveEntry> = {};   // id -> runtime objects (DOM, xterm, Edwin frame, backend)
export let BOOTED = false, BOARD_ETAG: string | null = null, HUB_STARTED: number | null | undefined = null, BOARD_CAM: Cam | undefined;   // BOARD_CAM: the board's stored camera, written back untouched (F-A7)
export function setBooted(value: typeof BOOTED): void { BOOTED = value; }
export function setBoardEtag(value: typeof BOARD_ETAG): void { BOARD_ETAG = value; }
export function setHubStarted(value: typeof HUB_STARTED): void { HUB_STARTED = value; }
export function setStoredCamera(value: typeof BOARD_CAM): void { BOARD_CAM = value; }
export let tool = 'select', inkColor = 'ink', penSeen = false, activeId: string | null = null, topZ = 10, focusedBuf: string | null = null;
export function setToolName(value: typeof tool): void { tool = value; }
export function setInkColor(value: typeof inkColor): void { inkColor = value; }
export function setPenSeen(value: typeof penSeen): void { penSeen = value; }
export function setActiveId(value: typeof activeId): void { activeId = value; }
export function nextZ(): number { return ++topZ; }
export function setFocusedBuffer(value: typeof focusedBuf): void { focusedBuf = value; }
export const camBack: Cam[] = [], camFwd: Cam[] = [];
// "New … here" (the right-click menu): the next newAt (canvas/nodes.ts) puts the item's top-left at this world point, in the folder under it.
// One shot: closing the shell picker or the address prompt without making the item drops it.
export const PLACE: { at: BoardPoint | null } = { at: null };

export const viewport = $('#viewport')!, world = $('#world')!, framesEl = $('#frames')!, nodesEl = $('#nodes')!;
export const edgesSvg = $<SVGSVGElement>('#edges')!, inkWorld = $<SVGSVGElement>('#ink-world')!, inkLive = $<SVGSVGElement>('#ink-live')!, shapesSvg = $<SVGSVGElement>('#shapes')!;
export const VW = () => viewport.clientWidth || innerWidth, VH = () => viewport.clientHeight || innerHeight;  // the side pane narrows the canvas
// The day it is now, asked each time: a tab stays open past midnight.
export function today(): string { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; }
export const clean: (name?: string | null) => string = name => String(name || '').replace(/[\/›#@]/g, '-').trim() || 'node';

// ------------------------------------------------------------------ tree helpers
export function parentOf(id: string): string | null { const e = S.edges.find(e => e.to === id && e.type === 'spawn'); return e ? e.from : null; }
export function pathOf(id: string): string {
  if (id === 'dock') return 'dock';
  const parts: string[] = []; let cur: string | null = id, guard = 0;
  while (cur && guard++ < 64) { const n = S.nodes[cur]; if (!n) break; parts.unshift(n.name); cur = parentOf(cur); }
  return parts.join('/');
}
export function childrenOf(id: string, type: EdgeType): BoardNode[] { return S.edges.filter(e => e.from === id && e.type === type).map(e => S.nodes[e.to]).filter(Boolean); }
export const nodeList = () => Object.values(S.nodes).filter(n => n.kind !== 'frame');
export const frameList = () => Object.values(S.nodes).filter(n => n.kind === 'frame');
export const FR: EdwinFrState = { on: false, ready: false, online: false, tried: false, state: null, Ed: null, L: null, booting: null, failed: null, byFrame: new WeakMap(), lastSeen: new Map(), offAt: new Map(), pending: new Map(), claimed: new Set(), anchorCache: {}, localAnchors: {}, perf: [], waiters: [], downers: new Set(), snapT: new Map(), snapMine: new Set(), moved: new Map(), hold: new Map() };
