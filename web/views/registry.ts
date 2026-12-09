// A view owns an existing element for the lifetime of the page. The canvas is the
// surface underneath the panels: switching away must not hide or detach its cards.
export interface ViewContext {
  controls: HTMLElement[];
  select(id: ViewName): void;
}
export interface BoardView {
  readonly id: ViewName;
  readonly title: string;
  mount(element: HTMLElement, context: ViewContext): void;
  show(): void;
  hide(): void;
  dispose(): void;
}

export function boardView(id: ViewName, title: string, enter: () => void, leave?: () => void, refresh = enter): BoardView {
  let pane: HTMLElement;
  let controls: HTMLElement[];
  let shown = false;
  return {
    id, title,
    mount(element, context) {
      pane = element;
      controls = context.controls.filter(button => button.dataset.view === id);
      for (const button of controls) button.onclick = () => context.select(id);
    },
    show() {
      if (id !== 'canvas') pane.hidden = false;
      const draw = shown ? refresh : enter;
      shown = true;
      draw();
    },
    hide() {
      if (id !== 'canvas') pane.hidden = true;
      if (shown) leave?.();
      shown = false;
    },
    dispose() {
      this.hide();
      for (const button of controls) button.onclick = null;
    },
  };
}

const views = new Map<string, BoardView>();
export const viewById = (id: string) => views.get(id);
export const viewIds = () => Array.from(views.values(), view => view.id);

export function mountView(view: BoardView, element: HTMLElement, context: ViewContext): void {
  if (views.has(view.id)) throw new Error('Duplicate view: ' + view.id);
  view.mount(element, context);
  views.set(view.id, view);
}

export function disposeViews(): void {
  for (const view of views.values()) view.dispose();
  views.clear();
}
