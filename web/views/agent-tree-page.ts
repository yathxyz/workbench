// A page is a window of source records plus their owners, not a slice of a
// pre-indented transcript. In particular a result can arrive many calls later.
// An id is a position in one index of the transcript and can change when that is
// rebuilt (another generation). The key names the same entry in all of them.
export interface TreeNode {
  id: number; key: string; parent: number | null;
  kind: 'turn' | 'message' | 'tool' | 'result' | 'agent' | 'error' | 'gap' | 'note';
  label: string; summary: string; body: boolean; children: number; errors: number; open: number;
  question: boolean; edit: boolean; error: boolean; branch?: number; agent?: string; observed?: string;
}
export interface TreePage {
  revision: string; total: number; target: number | null; nodes: TreeNode[]; ancestors: TreeNode[];
  reset: boolean; notice?: string;
}
export interface BodyChunk { text: string; next: number | null }
export interface ChildPage { parent: number; after: number[] }
export interface TreeRow { node: TreeNode; depth: number; expanded: boolean; missing: number }

export class TreeWindow {
  revision = '';
  total = 0;
  seen = 0;
  first = 0;
  last = 0;
  point = 0;
  notice = '';
  follow = false;
  scope?: ChildPage;
  readonly nodes = new Map<number, TreeNode>();
  readonly bodies = new Map<number, BodyChunk & { offsets: number[] }>();
  readonly folds = new Map<string, boolean>();
  private readonly path = new Set<number>();

  // A move among visible rows doesn't change any folds. A jump reveals only
  // its owners, overriding even a manual fold if it would hide the destination.
  private reveal(id: number) {
    this.path.clear();
    const node = this.nodes.get(id);
    if (node?.kind === 'turn') this.path.add(id);
    for (let p = node?.parent; p; p = this.nodes.get(p)?.parent) {
      this.path.add(p); this.folds.delete(this.nodes.get(p)?.key ?? '');
    }
  }

  ancestors(id = this.point): TreeNode[] {
    const path: TreeNode[] = [];
    for (let n = this.nodes.get(id); n; n = n.parent ? this.nodes.get(n.parent) : undefined) path.push(n);
    return path.reverse();
  }

  replace(page: TreePage, point: number, scope?: ChildPage) {
    this.nodes.clear();
    for (const n of page.ancestors) this.nodes.set(n.id, n);
    for (const n of page.nodes) this.nodes.set(n.id, n);
    this.scope = scope;
    this.first = page.nodes[0]?.id ?? 0; this.last = page.nodes.at(-1)?.id ?? 0;
    for (const id of this.bodies.keys()) if (this.revision !== page.revision || !this.nodes.has(id)) this.bodies.delete(id);
    if (!this.revision || point === page.total) this.seen = page.total;
    this.total = page.total; this.revision = page.revision; this.notice = page.notice ?? '';
    this.point = point; this.reveal(point);
  }

  // Don't insert new rows above or below a parked viewport. Still update the
  // existing summaries and folded counts. A follower keeps just the last page
  // and its owners, including owners carried across the page boundary.
  update(delta: TreePage): boolean {
    const advance = this.follow && delta.total > this.total;
    let changed = false;
    const merge = (n: TreeNode) => {
      if (!advance && !this.nodes.has(n.id)) return;
      if (!n.body) this.bodies.delete(n.id);
      this.nodes.set(n.id, n); changed = true;
    };
    delta.ancestors.forEach(merge); delta.nodes.forEach(merge);
    this.revision = delta.revision; this.total = delta.total;
    if (delta.notice) this.notice = delta.notice;
    if (advance) {
      this.last = this.point = this.seen = this.total;
      this.first = Math.max(1, this.total - 63);
      const keep = new Set<number>();
      for (let id = this.first; id <= this.last; id++) keep.add(id);
      // Set iteration includes newly discovered ancestors and fork points.
      for (const id of keep) {
        const node = this.nodes.get(id);
        if (node?.parent) keep.add(node.parent);
        if (node?.branch) keep.add(node.branch);
      }
      for (const id of this.nodes.keys()) if (!keep.has(id)) { this.nodes.delete(id); this.bodies.delete(id); }
      this.reveal(this.point);
    } else if (changed) {
      // Resolving a question can make its tool eligible for automatic folding.
      // It must not fold over a reader who moved into it in the meantime.
      for (let p = this.nodes.get(this.point)?.parent; p; p = this.nodes.get(p)?.parent) this.path.add(p);
    }
    return changed;
  }

  rows(): TreeRow[] {
    const groups = new Map<number, TreeNode[]>();
    for (const n of this.nodes.values()) {
      const parent = n.parent && this.nodes.has(n.parent) ? n.parent : 0;
      const group = groups.get(parent);
      if (group) group.push(n); else groups.set(parent, [n]);
    }
    const rows: TreeRow[] = [];
    const visit = (parent: number, depth: number) => {
      const group = groups.get(parent); if (!group) return;
      // Forks sit above the continuation, without turning a linear conversation
      // into a staircase. Only parent edges determine ownership and folding.
      group.sort((a, b) => (a.branch ?? a.id) - (b.branch ?? b.id) || a.id - b.id);
      for (const n of group) {
        const kids = groups.get(n.id);
        const automatic = this.path.has(n.id) || (!n.branch && n.kind !== 'turn' &&
          (n.kind !== 'tool' || !!n.errors || !!n.open || !!kids?.some(k => k.kind === 'agent')));
        const expanded = !!n.children && (this.folds.get(n.key) ?? automatic);
        const level = depth + Number(!!n.branch);
        rows.push({ node: n, depth: level, expanded, missing: n.children - (kids?.length ?? 0) });
        if (expanded) visit(n.id, level + Number(n.kind === 'turn' || n.kind === 'tool'));
      }
    };
    visit(0, 0);
    return rows;
  }
}
