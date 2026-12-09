import { clamp, el, uid } from '../core/dom';
import { nodeList } from '../core/state';
import { cmd, openPicker } from '../shell/palette';
import { commandButton, layoutCommand, sizeControl, type SizeControl } from './layout-commands';
import { LayoutGroup, layoutTabKinds } from './layout-group';
import { createLayoutSidebar, type LayoutSidebar } from './layout-sidebar';
import type { BoardView, ViewContext } from './registry';

export const layoutTargets = layoutTabKinds;

// The registry mounts the chrome once. Read this device's state on first show,
// after the board identity is known; another window never updates this instance.
class EditorLayout implements BoardView {
  readonly id = 'editor-layout';
  readonly title = 'Editor layout';
  readonly targets = layoutTargets;
  private root!: HTMLElement;
  private ctx!: ViewContext;
  private sidebar!: LayoutSidebar;
  private sidebarElement!: HTMLElement;
  private sidebarButton!: HTMLButtonElement;
  private width!: SizeControl;
  private group!: LayoutGroup;
  private entered = false;
  private openSidebar = true;
  private sidebarWidth = 224;
  private savedSidebar?: JsonObject;
  private saveTimer?: number;

  mount(root: HTMLElement, ctx: ViewContext) {
    this.root = root; this.ctx = ctx;
    const tools = el('div', 'layout-tools'), main = el('div', 'layout-main'), groups = el('div', 'layout-groups');
    const side = this.sidebarElement = el('nav', 'layout-sidebar'); side.setAttribute('aria-label', 'Files');
    const select = layoutCommand(ctx, 'select-tab', 'Go to tab number', n => this.group.select(n - 1), undefined, 'Tab number: ');
    this.group = new LayoutGroup(ctx, () => this.scheduleSave(), (_, index) => select(index + 1));
    groups.append(this.group.element); main.append(side, groups); root.append(tools, main);
    this.sidebar = createLayoutSidebar(side, target => { void ctx.open(this.id, target).catch(() => {}); }, () => this.save());
    const toggle = layoutCommand(ctx, 'toggle-sidebar', 'Toggle files sidebar', () => {
      this.openSidebar = !this.openSidebar; this.applySidebar(); this.save();
    }, 'C-c l s');
    const resize = layoutCommand(ctx, 'sidebar-width', 'Set sidebar width', n => {
      this.sidebarWidth = Math.round(clamp(n, 140, 600)); this.applyWidth(); this.save();
    }, undefined, 'Sidebar width (pixels): ');
    this.sidebarButton = commandButton('Files', toggle);
    this.width = sizeControl('Sidebar width', 140, 600, resize); tools.append(this.sidebarButton, this.width.wrapper);
    const next = layoutCommand(ctx, 'next-tab', 'Next tab', () => this.group.cycle(1), 'C-x t o');
    const previous = layoutCommand(ctx, 'previous-tab', 'Previous tab', () => this.group.cycle(-1), 'C-x t O');
    const close = layoutCommand(ctx, 'close-tab', 'Close tab', () => this.group.closeTab(), 'C-x t 0');
    const scratch = layoutCommand(ctx, 'new-tab', 'New scratch tab', () => this.group.open({ kind: 'scratch', id: uid('scratch-') }), 'C-x t 2');
    const artifact = layoutCommand(ctx, 'open-artifact', 'Open artifact in tab', () => {
      openPicker('Open artifact in tab', nodeList().filter(n => n.kind === 'artifact').map(n => ({
        k: 'artifact', l: n.name, s: n.id, run: () => ctx.open(this.id, { kind: 'artifact', id: n.id }),
      })));
    });
    tools.append(commandButton('New tab', scratch), commandButton('Open artifact…', artifact), commandButton('Previous tab', previous),
      commandButton('Next tab', next), commandButton('Close tab', close));
    document.addEventListener('visibilitychange', () => { if (document.hidden && !root.hidden) this.save(); });
    addEventListener('pagehide', () => { if (!root.hidden) this.save(); });
    cmd('View: Editor layout', () => ctx.open(this.id));
  }
  private applyWidth() {
    this.root.style.setProperty('--layout-side', this.sidebarWidth + 'px'); this.width.input.value = String(this.sidebarWidth);
  }
  private applySidebar() {
    this.sidebarElement.hidden = this.width.wrapper.hidden = !this.openSidebar;
    this.sidebarButton.setAttribute('aria-expanded', String(this.openSidebar)); this.applyWidth();
    if (this.openSidebar) { this.sidebar.show(this.savedSidebar); this.savedSidebar = undefined; }
    else this.sidebar.hide();
  }
  private scheduleSave() {
    if (this.entered && this.saveTimer === undefined) this.saveTimer = window.setTimeout(() => this.save(), 120);
  }
  private save() {
    window.clearTimeout(this.saveTimer); this.saveTimer = undefined;
    if (this.entered) this.ctx.state.write({ sidebar: this.savedSidebar ?? this.sidebar.snapshot(), sidebarOpen: this.openSidebar,
      sidebarWidth: this.sidebarWidth, group: this.group.snapshot() });
  }
  show(targeted = false) {
    if (!this.root.hidden) return;
    if (!this.entered) {
      const s = this.ctx.state.read(); this.savedSidebar = s?.sidebar && typeof s.sidebar === 'object' && !Array.isArray(s.sidebar) ? s.sidebar : undefined;
      if (typeof s?.sidebarWidth === 'number') this.sidebarWidth = clamp(s.sidebarWidth, 140, 600);
      if (typeof s?.sidebarOpen === 'boolean') this.openSidebar = s.sidebarOpen;
      this.group.restore(s?.group, !targeted);
      this.entered = true;
    }
    this.root.hidden = false; this.applySidebar();
    if (!targeted) this.group.show();
  }
  receive(target: JsonObject) { return this.group.open(target); }
  syncBoard() { if (this.entered) this.group.syncBoard(); }
  hide() {
    if (this.root.hidden) return;
    this.group.hide(); this.sidebar.hide(); this.save(); this.root.hidden = true;
  }
  dispose() { this.hide(); this.group.dispose(); }
}
export const editorLayout = new EditorLayout();
