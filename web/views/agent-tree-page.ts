// The loaded part of a transcript: one unbroken run of its records, which grows at
// both ends, plus the owners and workers of those records. The reader sees turns, the
// agent's steps in them, and the calls of each step. An id is a position in one index
// of the transcript and can change when that is rebuilt (another generation). The key
// names the same entry in all of them, so everything the reader did hangs on keys.
export type Does = 'read' | 'search' | 'edit' | 'run' | 'web' | 'message' | 'helper' | 'other';
export interface Doing { label: string; does?: Does; summary: string; at?: number; done: boolean }
export interface TreeNode {
  id: number; key: string; parent: number | null; step?: number;
  kind: 'turn' | 'message' | 'thought' | 'tool' | 'result' | 'agent' | 'error' | 'gap' | 'note';
  does?: Does; label: string; summary: string; text?: string; body: boolean; children: number; errors: number; open: number;
  question: boolean; edit: boolean; error: boolean; at?: number; took?: number; state?: 'done' | 'failed' | 'stopped' | 'running'; files?: string[];
  doing?: Doing; branch?: number; agent?: string; observed?: string;
}
export interface AgentHead { observed: string; name: string; number?: string; spoken?: string; type?: string; state?: string; doing?: Doing; trail: { name: string; observed: string; agent?: string }[] }
export interface TreePage {
  revision: string; total: number; target: number | null; nodes: TreeNode[]; ancestors: TreeNode[]; agent: AgentHead;
  reset: boolean; notice?: string;
}
export interface Hit { node: TreeNode; line: string; marks: number[]; turn?: { id: number; key: string; summary: string } }
export interface Chunk { text: string; next: number | null }
export interface Part extends Chunk { id: number; title: string }
/* The whole text of a row, or its stored records. */
export interface Detail { raw: boolean; parts: Part[]; children: number }
/* Finished steps without words, or the calls after a step's words, on one line, with the thinking before each call. */
export interface Run { parts: TreeNode[]; steps: number; cut: boolean; open: boolean }
/* One visible row. A run's id is the negative of its first part's. */
export interface Line {
  id: number; node: TreeNode; level: number;
  start: boolean;       // the first row of a step
  folded?: boolean;     // a turn's
  run?: Run;
  results?: TreeNode[]; // of a call
  more?: number;        // workers of this call not loaded
  above?: number;       // records before the window, which begins here
}

const WINDOW = 2000;
const isWorker = (n: TreeNode) => n.kind === 'agent' || n.id >= 1e9;

export class TreeWindow {
  revision = '';
  total = 0;
  seen = 0;
  first = 1;
  last = 0;
  point = 0;
  notice = '';
  said = '';   // the notice in the last answer; this page adds its own to it
  follow = false;
  head?: AgentHead;
  readonly nodes = new Map<number, TreeNode>();
  readonly details = new Map<string, Detail>();
  readonly folded = new Set<string>();   // turns
  readonly opened = new Set<string>();   // what an open run holds
  /* The row that shows a record: itself, its call, its run or its turn. */
  readonly place = new Map<number, number>();
  // The step in progress stays unfolded. This moves with a follower only: a fold that
  // closed under a parked reader would pull the text away.
  private tail = Infinity;

  replace(page: TreePage, point: number) {
    if (!this.revision) this.seen = page.total;
    this.nodes.clear(); this.tail = Infinity;
    for (const n of [...page.ancestors, ...page.nodes]) this.nodes.set(n.id, n);
    this.first = page.nodes[0]?.id ?? 1; this.last = page.nodes.at(-1)?.id ?? 0;
    this.total = page.total; this.revision = page.revision; this.head = page.agent;
    this.notice = this.said = page.notice ?? ''; this.point = point;
    if (this.last === this.total) { this.settle(); this.seen = this.total; }
  }

  // Keeps the revision: this page tells nothing of what changed outside it.
  extend(page: TreePage): boolean {
    const from = page.nodes[0]?.id ?? 0, to = page.nodes.at(-1)?.id ?? 0, up = from < this.first;
    if (!from || from > this.last + 1 || to < this.first - 1) return false;
    for (const n of [...page.ancestors, ...page.nodes]) this.nodes.set(n.id, n);
    this.first = Math.min(this.first, from); this.last = Math.max(this.last, to);
    this.total = Math.max(this.total, this.last);
    this.trim(up);
    if (this.last === this.total && this.tail === Infinity) this.settle();
    return true;
  }

  // New records join a window that reaches the end; the reader stays where he is.
  update(delta: TreePage): boolean {
    const end = this.last === this.total;
    let changed = false;
    for (const n of [...delta.ancestors, ...delta.nodes]) {
      if (!end && !this.nodes.has(n.id) && !(isWorker(n) && this.nodes.has(n.parent!))) continue;
      this.nodes.set(n.id, n); changed = true;
    }
    this.revision = delta.revision; this.total = delta.total; this.head = delta.agent;
    if (end) this.last = this.total;
    if (this.follow && end) {
      if (this.seen !== this.total) this.point = this.total;
      this.seen = this.total; this.settle(); this.trim(false);
    }
    return changed;
  }

  private settle() {
    let id = this.last;
    while (id >= this.first && !this.nodes.get(id)?.step) id--;
    this.tail = this.nodes.get(id)?.step ?? Infinity;
  }

  private trim(bottom: boolean) {
    if (this.last - this.first < WINDOW) return;
    if (bottom) this.last = this.first + WINDOW - 1; else this.first = this.last - WINDOW + 1;
    const keep = new Set<number>();
    for (let id = this.first; id <= this.last; id++) keep.add(id);
    // Set iteration includes the owners found on the way.
    for (const id of keep) { const parent = this.nodes.get(id)?.parent; if (parent) keep.add(parent); }
    for (const [id, n] of this.nodes) if (!keep.has(id) && !(isWorker(n) && keep.has(n.parent!))) this.nodes.delete(id);
  }

  // A jump opens what hides its destination.
  reveal(id: number) {
    for (let n = this.nodes.get(id); n; n = n.parent ? this.nodes.get(n.parent) : undefined) {
      if (n.kind === 'thought' || n.kind === 'tool' && !n.errors) this.opened.add(n.key);
      if (n.id !== id) this.folded.delete(n.key);
    }
  }

  lines(): Line[] {
    this.place.clear();
    const seen = new Set<TreeNode>(), kids = new Map<number, TreeNode[]>(), tops: TreeNode[] = [];
    const add = (n: TreeNode) => {
      if (seen.has(n)) return;
      seen.add(n);
      const owner = n.parent ? this.nodes.get(n.parent) : undefined;
      if (!owner) { tops.push(n); return; }
      add(owner);
      const group = kids.get(owner.id);
      if (group) group.push(n); else kids.set(owner.id, [n]);
    };
    for (let id = this.first; id <= this.last; id++) { const n = this.nodes.get(id); if (n) add(n); }
    for (const n of this.nodes.values()) if (isWorker(n) && seen.has(this.nodes.get(n.parent!)!)) add(n);
    const order = (a: TreeNode, b: TreeNode) => a.id - b.id;
    tops.sort(order); for (const group of kids.values()) group.sort(order);

    const out: Line[] = [];
    let above = this.first > 1 ? this.first - 1 : 0;
    const emit = (line: Line, ...shows: TreeNode[]) => {
      if (above && line.node.id >= this.first) { line.above = above; above = 0; }
      out.push(line);
      for (const n of [line.node, ...shows]) this.place.set(n.id, line.id);
    };
    const call = (n: TreeNode, level: number, start: boolean) => {
      const own = kids.get(n.id) ?? [], workers = own.filter(isWorker), results = own.filter(k => !isWorker(k));
      const alone = workers.length === 1 && /^(agent|task)$/i.test(n.label);
      if (!alone) emit({ id: n.id, node: n, level, start, results, more: workers.length >= 64 ? n.children - own.length : 0 }, ...results);
      workers.forEach((w, i) => emit({ id: w.id, node: w, level: alone ? level : level + 1, start: start && alone && !i }, ...(alone ? [n, ...results] : [])));
    };
    for (const top of tops) {
      const own = kids.get(top.id) ?? [], folded = this.folded.has(top.key), heads = top.kind === 'turn' || !!own.length;
      if (top.kind === 'tool') { call(top, 0, true); continue; }
      emit({ id: top.id, node: top, level: 0, start: !!top.step, folded: heads ? folded : undefined });
      if (folded) { for (const n of own) for (const k of [n, ...(kids.get(n.id) ?? [])]) this.place.set(k.id, top.id); continue; }
      const loud = new Set(own.filter(n => n.kind === 'tool' && (!n.state || n.open || n.branch || kids.get(n.id)?.some(isWorker))).map(n => n.step));
      let run: TreeNode[] = [], step: number | undefined;
      const flush = () => {
        const parts = run; run = [];
        // Thinking without a call after it belongs to what comes next.
        const loose = parts.splice(parts.findLastIndex(n => n.kind === 'tool') + 1);
        const first = parts[0], fold = parts.filter(n => n.kind === 'tool').length > 1, open = parts.some(n => this.opened.has(n.key));
        if (fold) {
          const run = { parts, open, steps: new Set(parts.map(n => n.step)).size,
            cut: first.id <= this.first && this.first > 1 || parts.at(-1)!.id >= this.last && this.last < this.total };
          emit({ id: -first.id, node: first, level: 1, start: true, run }, ...parts.flatMap(n => [n, ...(kids.get(n.id) ?? [])]));
        }
        let last: number | undefined;
        const show = (n: TreeNode, level: number) => {
          if (n.kind === 'tool') call(n, level, n.step !== last); else emit({ id: n.id, node: n, level, start: n.step !== last });
          last = n.step;
        };
        // What failed is in sight even when its step is folded.
        for (const n of parts) if (!fold || open || n.errors) show(n, fold ? 2 : 1);
        for (const n of loose) show(n, 1);
      };
      for (const n of own) {
        if ((n.kind === 'thought' || n.kind === 'tool' && !loud.has(n.step)) && n.step! < this.tail) { run.push(n); step = n.step; continue; }
        flush();
        const start = !!n.step && n.step !== step;
        if (n.kind === 'tool') call(n, 1, start); else emit({ id: n.id, node: n, level: 1, start });
        step = n.step ?? step;
      }
      flush();
    }
    return out;
  }
}
