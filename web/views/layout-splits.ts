import { ARTIFACT_KEYBOARD_HANDOFF } from '../cards/artifact';
import { clamp } from '../core/dom';
import { frWatchMoves } from '../pages/edwin';
import { recordValue, type LayoutGroup } from './layout-group';
import { advanceViewNavigation } from './switch';

type Axis = 'row' | 'column';
interface Leaf { group: LayoutGroup; parent?: Branch }
interface Branch { axis: Axis; fraction: number; first: Tree; second: Tree; parent?: Branch }
type Tree = Leaf | Branch;
interface Layout { tree: Tree; leaves: Leaf[]; active: Leaf }
interface Area { leaf: Leaf; left: number; right: number; top: number; bottom: number }

const GROUP_LIMIT = 12;
const percent = (n: JsonValue | undefined) => typeof n === 'number' && Number.isFinite(n) ? Math.round(clamp(n, 10, 90)) : 50;
const trackSizes = (lines: number[]) => lines.slice(1).map((end, i) => `minmax(0, ${end - lines[i]}fr)`).join(' ');

export class LayoutSplits {
  private layout?: Layout;
  private shown = false;
  private readonly events = new AbortController();
  private frame?: HTMLIFrameElement;
  private frameTimer?: number;

  private readonly root: HTMLElement;
  private readonly make: (pick: () => void) => LayoutGroup;
  private readonly changed: () => void;
  constructor(root: HTMLElement, make: (pick: () => void) => LayoutGroup, changed: () => void) {
    this.root = root; this.make = make; this.changed = changed;
    const { signal } = this.events;
    frWatchMoves(signal, map => { if (this.layout) for (const { group } of this.layout.leaves) group.followMove(map); });
    document.addEventListener('pointerdown', e => {
      if (!this.shown) return;
      this.followFrame();
      this.pickTarget(e.target);
    }, { capture: true, signal });
    document.addEventListener('focusin', e => {
      if (!this.shown) return;
      if (e.target instanceof HTMLIFrameElement) this.deferFrame();
      else this.stopFollowingFrame();
      this.pickTarget(e.target);
    }, { signal });
    // The accepted handoff can blur the iframe before the next focus sample.
    // Save its group synchronously while that frame is still the active element.
    root.addEventListener(ARTIFACT_KEYBOARD_HANDOFF, e => {
      if (this.visible() && e.target === document.activeElement) this.pickTarget(e.target);
    }, { signal });
    window.addEventListener('blur', this.deferFrame, { signal });
    document.addEventListener('visibilitychange', this.deferFrame, { signal });
  }

  private create(): Leaf {
    const group = this.make(() => this.activate(group));
    group.element.dataset.active = 'false';
    return { group };
  }

  private install(tree: Tree, leaves: Leaf[], active: Leaf) {
    const layout = this.layout = { tree, leaves, active };
    for (const leaf of leaves) this.root.append(leaf.group.element);
    active.group.element.dataset.active = 'true';
    this.arrange(layout);
    return layout;
  }

  private get current() {
    if (this.layout) return this.layout;
    const leaf = this.create();
    return this.install(leaf, [leaf], leaf);
  }

  get active(): LayoutGroup {
    this.followFrame();
    return this.current.active.group;
  }

  private visible() { return this.shown && this.root.isConnected && !this.root.closest('[hidden], [inert]'); }

  private pickTarget(target: EventTarget | null) {
    const layout = this.layout;
    if (!layout || !(target instanceof Element) || !this.root.contains(target) || target.closest('[hidden], [inert]')) return;
    const leaf = layout.leaves.find(({ group }) => group.element.contains(target));
    if (leaf) this.select(layout, leaf);
  }

  // A sandboxed iframe's input events don't bubble to the host. Window blur
  // covers entering one; while an iframe owns focus, sample for frame-to-frame
  // changes, which need not dispatch another blur on the host window.
  private deferFrame = (delay: number | Event = 0) => {
    if (!this.shown || !this.layout || this.layout.leaves.length < 2 || this.frameTimer !== undefined) return;
    this.frameTimer = window.setTimeout(() => {
      this.frameTimer = undefined;
      this.followFrame();
    }, typeof delay === 'number' ? delay : 0);
  };

  private followFrame() {
    const target = document.activeElement;
    if (!this.visible() || !this.layout || this.layout.leaves.length < 2 || document.hidden ||
        !(target instanceof HTMLIFrameElement) || !this.root.contains(target) || target.closest('[hidden], [inert]')) {
      this.stopFollowingFrame();
      return;
    }
    if (target !== this.frame) {
      this.frame = target;
      this.pickTarget(target);
    }
    this.deferFrame(100);
  }

  private stopFollowingFrame() {
    if (this.frameTimer !== undefined) window.clearTimeout(this.frameTimer);
    this.frameTimer = undefined;
    this.frame = undefined;
  }

  private select(layout: Layout, leaf: Leaf) {
    if (layout.active === leaf) return;
    layout.active.group.element.dataset.active = 'false';
    layout.active = leaf;
    leaf.group.element.dataset.active = 'true';
    advanceViewNavigation();
    this.changed();
  }

  activate(group: LayoutGroup) {
    if (!this.visible()) return;
    const layout = this.current;
    if (layout.active.group === group) return;
    const leaf = layout.leaves.find(item => item.group === group);
    if (!leaf) return;
    this.select(layout, leaf);
  }

  private replace(layout: Layout, old: Tree, replacement: Tree) {
    const parent = replacement.parent = old.parent;
    if (!parent) layout.tree = replacement;
    else if (parent.first === old) parent.first = replacement;
    else parent.second = replacement;
  }

  // The split tree determines each leaf's rectangle, but all live groups stay
  // direct grid children. Inserting a new group or collapsing a split changes
  // tracks, not the DOM ancestry of a surviving editor or iframe.
  private arrange({ tree, leaves }: Layout) {
    const xs = new Set([0, 1]), ys = new Set([0, 1]), areas: Area[] = [];
    const visit = (node: Tree, left: number, right: number, top: number, bottom: number) => {
      if ('group' in node) areas.push({ leaf: node, left, right, top, bottom });
      else if (node.axis === 'row') {
        const x = left + (right - left) * node.fraction / 100;
        xs.add(x);
        visit(node.first, left, x, top, bottom);
        visit(node.second, x, right, top, bottom);
      } else {
        const y = top + (bottom - top) * node.fraction / 100;
        ys.add(y);
        visit(node.first, left, right, top, y);
        visit(node.second, left, right, y, bottom);
      }
    };
    visit(tree, 0, 1, 0, 1);
    const columns = [...xs].sort((a, b) => a - b), rows = [...ys].sort((a, b) => a - b);
    for (const { leaf, left, right, top, bottom } of areas) {
      const style = leaf.group.element.style;
      style.gridColumn = `${columns.indexOf(left) + 1} / ${columns.indexOf(right) + 1}`;
      style.gridRow = `${rows.indexOf(top) + 1} / ${rows.indexOf(bottom) + 1}`;
    }
    this.root.style.gridTemplateColumns = trackSizes(columns);
    this.root.style.gridTemplateRows = trackSizes(rows);
    this.root.toggleAttribute('data-split', leaves.length > 1);
  }

  split(axis: Axis) {
    if (!this.visible()) return;
    this.followFrame();
    const layout = this.current, { active, leaves } = layout;
    if (leaves.length >= GROUP_LIMIT) throw new Error(`Editor layout already has ${GROUP_LIMIT} groups`);
    const leaf = this.create();
    leaf.group.restore(active.group.selectedState(), false);
    const branch: Branch = { axis, fraction: 50, first: active, second: leaf };
    this.replace(layout, active, branch);
    active.parent = leaf.parent = branch;
    const index = leaves.indexOf(active) + 1;
    this.root.insertBefore(leaf.group.element, leaves[index]?.group.element ?? null);
    leaves.splice(index, 0, leaf);
    this.arrange(layout);
    leaf.group.show();
    this.changed();
    if (!active.group.element.contains(document.activeElement)) active.group.focus();
    this.followFrame();
  }

  other() {
    if (!this.visible()) return;
    this.followFrame();
    const layout = this.current, { active, leaves } = layout;
    if (leaves.length === 1) return;
    const next = leaves[(leaves.indexOf(active) + 1) % leaves.length];
    this.select(layout, next);
    next.group.focus();
  }

  close() {
    if (!this.visible()) return;
    this.followFrame();
    const layout = this.current, { active, leaves } = layout, parent = active.parent;
    if (!parent) return;
    const index = leaves.indexOf(active), first = parent.first === active;
    const next = leaves[index + (first ? 1 : -1)];
    this.replace(layout, parent, first ? parent.second : parent.first);
    leaves.splice(index, 1);
    active.group.dispose();
    this.arrange(layout);
    this.select(layout, next);
    next.group.focus();
  }

  fraction(): number | undefined { return this.layout?.active.parent?.fraction; }

  resize(n: number) {
    if (!this.visible() || !Number.isFinite(n)) return;
    this.followFrame();
    const layout = this.current, parent = layout.active.parent, size = percent(n);
    if (!parent || parent.fraction === size) return;
    parent.fraction = size;
    this.arrange(layout);
    this.changed();
  }

  snapshot(): JsonObject {
    const { tree, leaves, active } = this.current;
    const save = (node: Tree): JsonObject => 'group' in node ? { group: node.group.snapshot() } :
      { axis: node.axis, fraction: node.fraction, first: save(node.first), second: save(node.second) };
    return { tree: save(tree), active: leaves.indexOf(active) };
  }

  restore(tree: JsonValue | undefined, legacyGroup: JsonValue | undefined, seed: boolean) {
    this.stopFollowingFrame();
    if (this.layout) for (const { group } of this.layout.leaves) group.dispose();
    const leaves: Leaf[] = [];
    let budget = GROUP_LIMIT * 2 - 1;
    const load = (raw: JsonValue | undefined): Tree | undefined => {
      if (budget-- <= 0 || !recordValue(raw)) return;
      if (raw.axis === 'row' || raw.axis === 'column') {
        const first = load(raw.first), second = load(raw.second);
        if (!first || !second) return first ?? second;
        const branch: Branch = { axis: raw.axis, fraction: percent(raw.fraction), first, second };
        first.parent = second.parent = branch;
        return branch;
      }
      if (!recordValue(raw.group) || !Array.isArray(raw.group.tabs)) return;
      const leaf = this.create();
      leaf.group.restore(raw.group, false);
      leaves.push(leaf);
      return leaf;
    };
    let node = recordValue(tree) ? load(tree.tree) : undefined;
    if (!node) {
      const leaf = this.create();
      leaf.group.restore(legacyGroup, seed);
      leaves.push(leaf);
      node = leaf;
    }
    const selected = recordValue(tree) && typeof tree.active === 'number' && Number.isSafeInteger(tree.active) ? tree.active : 0;
    this.install(node, leaves, leaves[clamp(selected, 0, leaves.length - 1)]);
    if (this.visible()) for (const { group } of leaves) group.show();
    this.changed();
  }

  show(targeted: boolean) {
    if (this.shown) return;
    this.shown = true;
    const { leaves, active } = this.current;
    // The target receiver opens its own tab; don't race it with a restore of
    // that group's old selection. The other groups still restore independently.
    for (const leaf of leaves) if (!targeted || leaf !== active) leaf.group.show();
  }

  hide() {
    if (!this.shown) return;
    this.shown = false;
    this.stopFollowingFrame();
    if (this.layout) for (const { group } of this.layout.leaves) group.hide();
  }

  dispose() {
    this.shown = false;
    this.stopFollowingFrame();
    this.events.abort();
    if (this.layout) for (const { group } of this.layout.leaves) group.dispose();
    this.layout = undefined;
  }

  syncBoard() { if (this.layout) for (const { group } of this.layout.leaves) group.syncBoard(); }
}
