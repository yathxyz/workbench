import { clamp, el, uid } from '../core/dom';
import { nodeList } from '../core/state';
import { openPicker } from '../shell/palette';
import { commandButton, layoutCommand, sizeControl, type SizeControl } from './layout-commands';
import { LayoutGroup, layoutTabKinds } from './layout-group';
import type { LayoutMail } from './layout-mail';
import { LayoutPanel } from './layout-panel';
import { createLayoutSidebar, readLayoutSidebar, type LayoutSidebar, type SavedSidebar } from './layout-sidebar';
import { LayoutSplits } from './layout-splits';
import type { BoardView, ViewContext } from './registry';

export const layoutTargets = [...layoutTabKinds, 'session'] as const;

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
  private splits!: LayoutSplits;
  private splitSize!: SizeControl;
  private panel!: LayoutPanel;
  private get group() { return this.splits.active; }
  private entered = false;
  private openSidebar = true;
  private sidebarWidth = 224;
  private savedSidebar?: SavedSidebar;
  private saveTimer?: number;

  mount(root: HTMLElement, ctx: ViewContext) {
    this.root = root; this.ctx = ctx;
    const { signal } = ctx;
    const tools = el('div', 'layout-tools'), main = el('div', 'layout-main'), groups = el('div', 'layout-groups');
    const side = this.sidebarElement = el('nav', 'layout-sidebar'); side.setAttribute('aria-label', 'Files');
    layoutCommand(ctx, 'select-tab', 'Go to tab number', n => this.group.select(n - 1), undefined, 'Tab number: ');
    this.splits = new LayoutSplits(groups, pick => new LayoutGroup(ctx, () => this.scheduleSave(), pick), () => {
      this.updateSplitSize(); this.scheduleSave();
    });
    ctx.onDispose(() => this.splits.dispose());
    main.append(side, groups); root.append(tools, main);
    this.sidebar = createLayoutSidebar(ctx, side, target => { void ctx.open(this.id, target).catch(() => {}); }, () => this.save());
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
    const right = layoutCommand(ctx, 'split-right', 'Split right', () => this.splits.split('row'), 'C-c l 3');
    const below = layoutCommand(ctx, 'split-below', 'Split below', () => this.splits.split('column'), 'C-c l 2');
    const other = layoutCommand(ctx, 'other-group', 'Other group', () => this.splits.other(), 'C-c l o');
    const drop = layoutCommand(ctx, 'close-group', 'Close group', () => this.splits.close(), 'C-c l 0');
    const fraction = layoutCommand(ctx, 'split-size', 'Set split size', n => this.splits.resize(n), undefined, 'First group size (%): ');
    this.splitSize = sizeControl('Split size', 10, 90, fraction); this.splitSize.wrapper.hidden = true;
    tools.append(commandButton('Split right', right), commandButton('Split below', below),
      commandButton('Other group', other), commandButton('Close group', drop), this.splitSize.wrapper);
    this.panel = new LayoutPanel(ctx, tools, () => this.scheduleSave(), () => this.group.focus());
    ctx.onDispose(() => this.panel.dispose());
    root.append(this.panel.element);
    ctx.onDispose(() => root.replaceChildren());
    document.addEventListener('visibilitychange', () => { if (document.hidden && !root.hidden) this.save(); }, { signal });
    addEventListener('pagehide', () => { if (!root.hidden || this.saveTimer !== undefined) this.save(); }, { signal });
  }
  private updateSplitSize() {
    const fraction = this.splits.fraction();
    this.splitSize.wrapper.hidden = fraction === undefined;
    if (fraction !== undefined) this.splitSize.input.value = String(fraction);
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
    if (this.entered) this.ctx.state.write({ sidebar: this.savedSidebar ?? this.sidebar.snapshot() ?? null, sidebarOpen: this.openSidebar,
      sidebarWidth: this.sidebarWidth, splits: this.splits.snapshot(), panel: this.panel.snapshot() });
  }
  show(targeted = false) {
    if (!this.root.hidden) return;
    if (!this.entered) {
      const s = this.ctx.state.read(); this.savedSidebar = readLayoutSidebar(s?.sidebar);
      if (typeof s?.sidebarWidth === 'number') this.sidebarWidth = clamp(s.sidebarWidth, 140, 600);
      if (typeof s?.sidebarOpen === 'boolean') this.openSidebar = s.sidebarOpen;
      this.splits.restore(s?.splits, s?.group, !targeted);
      this.panel.restore(s?.panel);
      this.entered = true;
    }
    this.root.hidden = false; this.applySidebar();
    if (!targeted) { this.splits.show(false); this.panel.show(); }
    this.updateSplitSize();
  }
  receive(target: JsonObject) {
    const session = target.kind === 'session';
    this.splits.show(!session);
    if (session) {
      try { this.panel.open(target); } finally { this.panel.show(); }
    } else {
      this.panel.show(); return this.group.open(target);
    }
  }
  /** Show one HTML mail part in a new tab of the active group (wb-show-mail-html). */
  showMail(mail: LayoutMail) {
    this.splits.show(true); this.panel.show();
    return this.group.openMail(mail);
  }
  syncBoard() { if (this.entered) this.splits.syncBoard(); }
  hide() {
    if (this.root.hidden) return;
    this.panel.hide(); this.splits.hide(); this.sidebar.hide(); this.save(); this.root.hidden = true;
  }
  dispose() {
    this.hide();
    if (this.saveTimer !== undefined) this.save();
    this.entered = false;
    this.openSidebar = true; this.sidebarWidth = 224; this.savedSidebar = undefined;
  }
}
export const editorLayout = new EditorLayout();
