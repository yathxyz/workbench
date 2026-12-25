import type { frViewFrame } from '../pages/edwin';
import { registerViewDestination, type ViewCommandScope } from '../shell/view-commands';
import type { sessionClient } from './sessions';
import type { brainClient } from './brain';
import { viewContext } from './context';
import { advanceViewNavigation, VIEW } from './switch';

export interface ViewContext {
  readonly signal: AbortSignal;
  onDispose(dispose: () => void): void;
  frame: typeof frViewFrame;
  files(path: string, source?: string): Promise<{ path: string; entries: LsEntry[] }>;
  brain: typeof brainClient;
  sessions: typeof sessionClient;
  commands: ViewCommandScope;
  state: { read(): JsonObject | null; write(value: JsonObject): void };
  open(viewId: string, target?: JsonObject): Promise<void>;
}
export interface BoardView {
  readonly id: ViewName;
  readonly title: string;
  mount(element: HTMLElement, context: ViewContext): void;
  show(targeted?: boolean): void;
  readonly targets?: readonly string[];
  // Resolve a target that may not be visible to this service before leaving
  // the source view. The returned delivery runs only if this open still owns navigation.
  prepare?(target: JsonObject, signal: AbortSignal): Promise<() => void | Promise<void>> | undefined;
  receive?(target: JsonObject): void | Promise<void>;
  // The view holds a draft that is saved nowhere, on the screen or put aside.
  unsaved?(): boolean;
  hide(): void;
  dispose(): void;
}

interface Panel {
  enter(targeted: boolean): void;
  mount?(context: ViewContext): void;
  leave?(): void;
  refresh?(): void;
  targets?: readonly string[];
  prepare?: BoardView['prepare'];
  receive?(target: JsonObject): void | Promise<void>;
  unsaved?(): boolean;
  // The target itself chooses the editor buffer; don't start a competing default open.
  enterOnTarget?: boolean;
}

export function boardView(id: ViewName, title: string, panel: Panel): BoardView {
  let pane: HTMLElement;
  let shown = false;
  return {
    id, title, targets: panel.targets, prepare: panel.prepare, receive: panel.receive, unsaved: panel.unsaved,
    mount(element, context) {
      pane = element;
      panel.mount?.(context);
    },
    show(targeted = false) {
      if (id === 'canvas') pane.inert = false; else pane.hidden = false;
      const wasShown = shown;
      shown = true;
      if (targeted && (wasShown || panel.enterOnTarget === false)) return;
      if (wasShown && panel.refresh) panel.refresh(); else panel.enter(targeted);
    },
    hide() {
      if (id === 'canvas') pane.inert = true; else pane.hidden = true;
      if (shown) panel.leave?.();
      shown = false;
    },
    dispose() { this.hide(); },
  };
}

const views = new Map<string, { view: BoardView; pane: HTMLElement; life: AbortController }>();
export const viewById = (id: string) => views.get(id)?.view;
export const mapViews = <T>(select: (view: BoardView) => T): T[] => Array.from(views.values(), ({ view }) => select(view));
export const viewsUnsaved = () => mapViews(view => view.unsaved?.() ?? false).includes(true);

const viewWatchers = new Set<{ refresh: () => void }>();
let viewNotifyQueued = false;
export function watchViews(refresh: () => void, life: AbortSignal): void {
  if (life.aborted) return;
  const watcher = { refresh };
  viewWatchers.add(watcher);
  life.addEventListener('abort', () => viewWatchers.delete(watcher), { once: true });
  refresh();
}
function notifyViews(): void {
  if (viewNotifyQueued || !viewWatchers.size) return;
  viewNotifyQueued = true;
  queueMicrotask(() => { viewNotifyQueued = false; for (const { refresh } of viewWatchers) refresh(); });
}

// Put keyboard navigation at the destination without forcing its first input.
export function focusView(id: ViewName, force = false): void {
  const pane = views.get(id)!.pane;
  if (force || !pane.contains(document.activeElement)) pane.focus({ preventScroll: true });
}

export function mountView(view: BoardView, element: HTMLElement, open: ViewContext['open'], shortcut: string): void {
  if (views.has(view.id)) throw new Error('Duplicate view: ' + view.id);
  element.tabIndex = -1;
  const life = new AbortController();
  const context = viewContext(view.id, open, life.signal);
  try {
    view.mount(element, context);
    context.onDispose(registerViewDestination(view, shortcut));
  } catch (error) {
    life.abort();
    throw error;
  }
  views.set(view.id, { view, pane: element, life });
  notifyViews();
}

export function unmountView(id: string): void {
  const mounted = views.get(id);
  if (!mounted) return;
  views.delete(id);
  notifyViews();
  if (id === VIEW) advanceViewNavigation();
  try { mounted.view.dispose(); }
  finally { mounted.life.abort(); }
}

export function disposeViews(): void {
  for (const id of views.keys()) unmountView(id);
}
