import { el } from '../core/dom';
import type { TreeNode } from './agent-tree-page';

// What the model had in front of it at an entry (§3.8.3), as the session's records say.
export interface Context {
  revision: string; before: boolean; last: TreeNode | null; total: number; nodes: TreeNode[]; next: number | null;
  tokens?: { input: number; output: number; node: number };
  attached: { total: number; items: { kind: 'instructions' | 'skill' | 'file'; path: string }[] };
  compacted?: { node: number; entries?: number; trigger?: string; tokensBefore?: number; tokensAfter?: number };
  unknown?: string;
  draft?: { text: string; cut: boolean; files: number };
  fork: { possible: boolean; reason?: string; cwd?: string };
}
export type ReadContext = (query: { context: number; after?: number; revision?: string }) => Promise<Context>;

export const count = (n: number, one: string, many: string) => `${n.toLocaleString()} ${n === 1 ? one : many}`;

export function facts(c: Context): HTMLElement[] {
  const out: HTMLElement[] = [], line = (text: string) => { out.push(el('div', '', text)); };
  if (c.tokens) line(`${c.tokens.input.toLocaleString()} tokens read and ${c.tokens.output.toLocaleString()} written at #${c.tokens.node}, from the records`);
  const gone = c.compacted;
  if (gone) {
    const size = gone.tokensBefore && gone.tokensAfter ? `, ${gone.tokensBefore.toLocaleString()} → ${gone.tokensAfter.toLocaleString()} tokens` : '';
    line(`${gone.entries === undefined ? 'Earlier entries were' : count(gone.entries, 'earlier entry was', 'earlier entries were')} compacted into a summary at #${gone.node}${size}`);
  }
  if (c.attached.total) {
    const more = el('details'), list = el('ul');
    more.append(el('summary', '', `${count(c.attached.total, 'file, skill or instruction', 'files, skills and instructions')} attached`), list);
    list.append(...c.attached.items.map(a => el('li', '', `${a.kind}: ${a.path}`)));
    if (c.attached.total > c.attached.items.length) list.append(el('li', 'muted', `and ${c.attached.total - c.attached.items.length} older`));
    out.push(more);
  }
  return out;
}

export function entries(c: Context, read: (after: number) => Promise<Context>): HTMLElement {
  if (!c.total) return el('div', '', 'Nothing: this is where the conversation starts.');
  const box = el('details'), list = el('ol'), more = el('button', 'tb', 'More entries');
  const add = (page: Context) => {
    list.append(...page.nodes.map(n => { const row = el('li', '', n.summary === n.label ? n.label : `${n.label} ${n.summary}`); row.value = n.id; return row; }));
    more.hidden = page.next === null;
    more.onclick = async () => {
      more.disabled = true;
      try {
        const next = await read(page.next!);
        // The answer goes to the end of the round, which can move.
        if (next.total === c.total && next.last?.id === c.last?.id) add(next);
        else more.replaceWith(el('div', 'muted', 'This went on meanwhile. Choose Context again to see all of it.'));
      }
      catch (e) { more.textContent = (e as Error).message + ' Try again'; }
      finally { more.disabled = false; }
    };
  };
  add(c);
  box.append(el('summary', '', count(c.total, 'entry', 'entries')), list, more);
  return box;
}

export async function contextBox(node: TreeNode, read: ReadContext, close: () => void): Promise<HTMLElement> {
  const context = await read({ context: node.id }), { last } = context;
  const box = el('section', 'at-context'), head = el('div', 'at-context-head'), shut = el('button', 'tb', 'Close');
  box.setAttribute('aria-label', 'What the model had here');
  shut.type = 'button'; shut.onclick = close;
  // A worker's row stands for the call that started it.
  const at = node.id >= 1e9 ? node.parent : node.id;
  const where = context.before ? `before your message #${at}` : last && last.id !== at
    ? `after #${last.id}, where the round of #${at} ends` : `after #${at}`;
  head.append(el('strong', '', 'What the model had here'), el('span', 'muted', context.unknown ? '' : where), shut);
  box.append(head, ...(context.unknown ? [el('div', '', `Not known: ${context.unknown}.`), ...facts(context)]
    : [entries(context, after => read({ context: node.id, after, revision: context.revision })), ...facts(context)]));
  return box;
}
