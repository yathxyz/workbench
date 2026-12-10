import type { frViewFrame } from '../pages/edwin';
import type { viewCommands } from '../shell/view-commands';
import type { sessionClient } from './sessions';
import type { brainClient } from './brain';

export interface ViewContext {
  frame: typeof frViewFrame;
  files(path: string, source?: string): Promise<{ path: string; entries: LsEntry[] }>;
  brain: typeof brainClient;
  sessions: typeof sessionClient;
  commands: typeof viewCommands;
  state: { read(): JsonObject | null; write(value: JsonObject): void };
  open(viewId: string, target?: JsonObject): Promise<void>;
}
export interface BoardView {
  readonly id: ViewName;
  readonly title: string;
  mount(element: HTMLElement, context: ViewContext): void;
  show(targeted?: boolean): void;
  readonly targets?: readonly string[];
  receive?(target: JsonObject): void | Promise<void>;
  hide(): void;
  dispose(): void;
}

interface Panel {
  enter(): void;
  mount?(context: ViewContext): void;
  leave?(): void;
  refresh?(): void;
  targets?: readonly string[];
  receive?(target: JsonObject): void | Promise<void>;
  // The target itself chooses the editor buffer; don't start a competing default open.
  enterOnTarget?: boolean;
}

export function boardView(id: ViewName, title: string, panel: Panel): BoardView {
  let pane: HTMLElement;
  let shown = false;
  return {
    id, title, targets: panel.targets, receive: panel.receive,
    mount(element, context) {
      pane = element;
      panel.mount?.(context);
    },
    show(targeted = false) {
      if (id === 'canvas') pane.inert = false; else pane.hidden = false;
      const wasShown = shown;
      shown = true;
      if (targeted && (wasShown || panel.enterOnTarget === false)) return;
      if (wasShown && panel.refresh) panel.refresh(); else panel.enter();
    },
    hide() {
      if (id === 'canvas') pane.inert = true; else pane.hidden = true;
      if (shown) panel.leave?.();
      shown = false;
    },
    dispose() { this.hide(); },
  };
}

const views = new Map<string, { view: BoardView; pane: HTMLElement }>();
export const viewById = (id: string) => views.get(id)?.view;
export const viewIds = () => Array.from(views.values(), ({ view }) => view.id);

// Put keyboard navigation at the destination without forcing its first input.
export function focusView(id: ViewName, force = false): void {
  const pane = views.get(id)!.pane;
  if (force || !pane.contains(document.activeElement)) pane.focus({ preventScroll: true });
}

export function mountView(view: BoardView, element: HTMLElement, context: ViewContext): void {
  if (views.has(view.id)) throw new Error('Duplicate view: ' + view.id);
  element.tabIndex = -1;
  view.mount(element, context);
  views.set(view.id, { view, pane: element });
}

export function unmountView(id: string): void {
  viewById(id)?.dispose();
  views.delete(id);
}

export function disposeViews(): void {
  for (const { view } of views.values()) view.dispose();
  views.clear();
}
