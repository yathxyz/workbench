import { el, randomId } from '../core/dom';
import { appPath } from '../core/urls';
import { toast } from '../shell/chrome';
import { count, entries, facts, type ReadContext } from './agent-tree-context';
import type { TreeNode } from './agent-tree-page';

// What was written for each entry, and the key of each request sent from there: the same again
// goes under the same key, so a fork whose answer was lost is not started twice.
interface Draft { text: string; branch: string; keys: Map<string, string>; unsure?: boolean }
const drafts = new Map<string, Draft>();

/** The compose box for a new session from an entry of the record `id` (§3.8.3); `opened` gets its hub id. */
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
  if (!context.unknown) known.append(el('div', 'muted', 'The model has in front of it:'), entries(context, after => read({ context: node.id, after, revision: context.revision })), ...facts(context));
  box.append(head, known);
  // The keys of the tree do not reach a text field.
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
  const keep = (): Draft => {
    const now = { keys: new Map<string, string>(), ...drafts.get(slot), text: text.value, branch: branch.value };
    drafts.set(slot, now); return now;
  };
  text.oninput = branch.oninput = () => { keep(); };
  const actions = el('div', 'at-fork-actions');
  actions.append(branch, send);
  form.append(text);
  const missing = [draft?.cut && 'the end of this long message', draft?.files && count(draft.files, 'attached file or picture', 'attached files or pictures')].filter(Boolean);
  if (missing.length) form.append(el('div', 'at-fork-warning', `Not in this draft: ${missing.join(' and ')}.`));
  form.append(el('div', 'at-fork-warning', 'Files are not rewound: the new session finds them as they are now. It asks before it acts.'), el('div', 'at-fork-warning', `It runs in ${context.fork.cwd}, or in a new worktree if you name a branch.`), actions);
  box.append(form, said);

  form.onsubmit = async e => {
    e.preventDefault();
    if (!text.value.trim() || send.disabled) return;
    const words = { text: text.value, worktree: branch.value.trim() ? { branch: branch.value.trim() } : undefined };
    const sent = JSON.stringify(words), last = keep(), key = last.keys.get(sent) ?? randomId();
    last.keys.set(sent, key);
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
      } else if (answer?.error && ![503, 504].includes(response.status)) said.textContent = last.unsure
        ? `${answer.error}. An earlier try may have started: look in Agents.` : `Not started: ${answer.error}.`;
      else throw new Error();
    } catch {
      drafts.set(slot, { ...keep(), unsure: true });
      said.textContent = 'No answer from Workbench: the fork may have started. The same again does not start it twice.';
    } finally { send.disabled = false; }
  };
  text.onkeydown = e => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); form.requestSubmit(); } };
  return box;
}
