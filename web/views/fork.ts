import { el, randomId } from '../core/dom';
import { appPath } from '../core/urls';
import { toast } from '../shell/chrome';
import type { TreeNode } from './agent-tree-page';

// A new session from an entry of an observed one (§3.8.3): what the model had in front of it
// there, and the prompt that goes on from it.
interface Context {
  revision: string; last: TreeNode | null; total: number; nodes: TreeNode[]; next: number | null;
  tokens?: { input: number; output: number; node: number };
  attached: { total: number; items: { kind: 'instructions' | 'skill' | 'file'; path: string }[] };
  compacted?: { node: number; entries: number; trigger?: string; tokensBefore?: number; tokensAfter?: number };
  draft?: { text: string; cut: boolean; files: number };
  fork: { possible: boolean; reason?: string };
}
export type ReadContext = (query: { context: number; after?: number }) => Promise<Context>;

// What was written for each entry, and the last request sent from there: the same again goes
// under the same key, so a fork whose answer was lost is not started twice.
const drafts = new Map<string, { text: string; branch: string; sent?: string; key?: string }>();

const count = (n: number, one: string, many: string) => `${n.toLocaleString()} ${n === 1 ? one : many}`;

function facts(c: Context): HTMLElement[] {
  const out: HTMLElement[] = [], line = (text: string) => { out.push(el('div', '', text)); };
  if (c.tokens) line(`${c.tokens.input.toLocaleString()} tokens read and ${c.tokens.output.toLocaleString()} written at #${c.tokens.node}, from the records`);
  const gone = c.compacted;
  if (gone) {
    const size = gone.tokensBefore && gone.tokensAfter ? `, ${gone.tokensBefore.toLocaleString()} → ${gone.tokensAfter.toLocaleString()} tokens` : '';
    line(`${count(gone.entries, 'earlier entry was', 'earlier entries were')} compacted into a summary at #${gone.node}${size}`);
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

function entries(c: Context, read: (after: number) => Promise<Context>): HTMLElement {
  if (!c.total) return el('div', '', 'Nothing: the new session starts empty.');
  const box = el('details'), list = el('ol'), more = el('button', 'tb', 'More entries');
  const add = (page: Context) => {
    list.append(...page.nodes.map(n => { const row = el('li', '', `${n.label} ${n.summary}`); row.value = n.id; return row; }));
    more.hidden = page.next === null;
    more.onclick = async () => {
      more.disabled = true;
      try { add(await read(page.next!)); }
      catch (e) { more.textContent = (e as Error).message + ' Try again'; }
      finally { more.disabled = false; }
    };
  };
  add(c);
  box.append(el('summary', '', count(c.total, 'entry', 'entries')), list, more);
  return box;
}

/** The compose box of an entry of the record `id`; `opened` gets the new session's hub id. */
export async function forkBox(id: string, node: TreeNode, read: ReadContext, opened: (sid: string) => void, close: () => void): Promise<HTMLElement> {
  const context = await read({ context: node.id }), { draft } = context;
  const box = el('section', 'at-fork'), head = el('div', 'at-fork-head'), form = el('form');
  const cancel = el('button', 'tb', 'Cancel'), said = el('div', 'at-fork-status');
  box.setAttribute('aria-label', 'Fork from here'); said.setAttribute('role', 'status');
  cancel.type = 'button'; cancel.onclick = close;
  const where = draft ? `before your message #${node.id}` : context.last && context.last.id !== node.id
    ? `after #${context.last.id}, where the round of #${node.id} ends` : `after #${node.id}`;
  head.append(el('strong', '', 'Fork from here'), el('span', 'muted', `A new session that goes on ${where}`), cancel);
  const known = el('div', 'at-fork-context');
  known.append(el('div', 'muted', 'The model has in front of it:'), entries(context, after => read({ context: node.id, after })), ...facts(context));
  box.append(head, known);
  box.onkeydown = e => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); } };
  if (!context.fork.possible) {
    said.textContent = `Cannot be forked: ${context.fork.reason}.`;
    box.append(said);
    return box;
  }

  const slot = JSON.stringify([id, node.key]), kept = drafts.get(slot);
  const text = el('textarea'), branch = el('input'), send = el('button', 'tb', 'Start the fork');
  text.rows = 4; text.placeholder = 'The first prompt of the new session'; text.setAttribute('aria-label', text.placeholder);
  text.value = kept?.text ?? draft?.text ?? '';
  branch.placeholder = 'New Git worktree: branch (optional)'; branch.setAttribute('aria-label', branch.placeholder);
  branch.value = kept?.branch ?? ''; branch.spellcheck = false; branch.autocapitalize = 'off';
  send.type = 'submit';
  const keep = () => { drafts.set(slot, { ...drafts.get(slot), text: text.value, branch: branch.value }); };
  text.oninput = branch.oninput = keep;
  const actions = el('div', 'at-fork-actions');
  actions.append(branch, send);
  form.append(text);
  const missing = [draft?.cut && 'the end of this long message', draft?.files && count(draft.files, 'attached file or picture', 'attached files or pictures')].filter(Boolean);
  if (missing.length) form.append(el('div', 'at-fork-warning', `Not in this draft: ${missing.join(' and ')}.`));
  form.append(el('div', 'at-fork-warning', 'Files are not rewound: the new session finds them as they are now. It asks before it acts.'), actions);
  box.append(form, said);

  form.onsubmit = async e => {
    e.preventDefault();
    if (!text.value.trim() || send.disabled) return;
    const words = { text: text.value, worktree: branch.value.trim() ? { branch: branch.value.trim() } : undefined };
    const sent = JSON.stringify(words), last = drafts.get(slot);
    const key = last?.sent === sent ? last.key! : randomId();
    drafts.set(slot, { text: text.value, branch: branch.value, sent, key });
    send.disabled = true; said.textContent = 'Starting…';
    try {
      const response = await fetch(appPath(`/api/observed/${encodeURIComponent(id)}/fork`), {
        method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ node: node.key, revision: context.revision, key, ...words }),
      });
      const answer = await response.json().catch(() => null);
      if (response.ok && answer?.sid) {
        drafts.delete(slot); opened(answer.sid);
        for (const e of answer.configErrors) toast(`The fork does not use the same ${e.id}: ${e.error}`);
      } else if (answer?.error) said.textContent = `Not started: ${answer.error}.`;
      else throw new Error();
    } catch {
      said.textContent = 'No answer from Workbench: the fork may have started. The same again does not start it twice.';
    } finally { send.disabled = false; }
  };
  text.onkeydown = e => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); form.requestSubmit(); } };
  return box;
}
