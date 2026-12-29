import { INFO } from '../board/rpc';
import { $, el } from '../core/dom';
import { toast } from '../core/toast';
import { runCommand } from '../shell/view-commands';
import { ago } from './agent-tree-rows';
import { brainClient, titleOf, type Mark, type Row } from './brain';
import { closeNote } from './finished';
import { closeMade } from './made';
import { madeSince, since } from './made-state';
import type { ViewContext } from './registry';

// What changed in second-brain since the owner last said that they had seen all of it (F-A70).
const PART = 200;
/* What the detail pane shows. It stays as it was opened, so "Mark all as seen" covers nothing that came later;
   without a mark it was not read to its end, and nothing can be marked. */
let shown: { rows: Row[]; mark: Mark | null; words: string } | null = null;
let asked = 0, sending = false, paint = () => {};
export const unseenOpen = () => !!shown;
export function closeUnseen(): void { shown = null; }

const plural = (n: number) => n === 1 ? '1 change' : n + ' changes';
/* The last changed first. Closing records are the finished agents above, which are read one by one. */
async function part(mark: Mark, skip = 0): Promise<{ all: Row[]; rows: Row[]; more: boolean }> {
  const all = await brainClient.find({ tag: '-closing-record', gone: 1, fields: 'resolved', limit: PART, skip });
  // An answer moves up with what it answers, however old it is; only one that stands where its own change put it ends the list.
  const old = all.some(r => r.change === r.base && !since(r, mark.until, { ...mark, by: [] }));
  return { all, rows: all.filter(r => since(r, mark.until, mark) && r.id !== mark.id), more: all.length === PART && !old };
}

export async function unseenLoad(): Promise<void> {
  if (!INFO?.brain) return;
  const turn = ++asked, mark = await brainClient.mark().catch(() => null), box = $('#mesh-unseen')!;
  if (!mark?.id) { if (turn === asked && mark) box.hidden = true; return; }
  let found = await part(mark).catch(() => null);
  for (let skip = PART; found?.more && !found.rows.length; skip += PART) found = await part(mark, skip).catch(() => null);
  if (turn !== asked || !found) return;
  box.hidden = !found.rows.length;
  $('span', box)!.textContent = (found.more ? found.rows.length + '+ changes' : plural(found.rows.length)) + ' in second-brain not seen yet';
}

async function open(): Promise<void> {
  const mine: NonNullable<typeof shown> = { rows: [], mark: null, words: 'Reading…' };
  void unseenLoad(); // The count beside it is as new as this list.
  closeNote(); closeMade(); shown = mine; $('#v-agents')!.classList.add('detail-open'); paint();
  try {
    const mark = await brainClient.mark(), rows = new Map<string, Row>(), read = new Set<string>();
    // Each part begins with the last of the one before, or one that moved down: else some moved up past it, unread.
    for (let skip = 0; ; skip += PART - 1) {
      const found = await part(mark, skip);
      if (skip && !read.has(found.all[0]?.id ?? '')) throw new Error('second-brain changed meanwhile. Open it again.');
      for (const r of found.all) read.add(r.id);
      for (const r of found.rows) rows.set(r.id, r);
      mine.rows = [...rows.values()];
      if (!found.more) break;
    }
    mine.mark = mark; mine.words = plural(rows.size) + ' not seen yet';
  } catch (e) { mine.words = 'This list is not complete: ' + (e as Error).message; }
  if (shown !== mine) return;
  paint(); $('#mesh-detail [data-command="wb-second-brain-seen"]')?.focus();
}

export function unseenShown(box: HTMLElement): void {
  const { rows, mark, words } = shown!, now = words + sending;
  if ($('.unseen', box)?.dataset.drawn === now) return;
  const back = el('button', 'tb mesh-back', '← Sessions'), head = el('div', 'mesh-head'), list = el('div', 'unseen');
  back.dataset.command = 'wb-agents-back'; back.onclick = () => runCommand('wb-agents-back');
  head.append(el('h3', '', 'Changes in second-brain'), el('div', 'mesh-meta', words));
  list.dataset.drawn = now;
  if (mark && rows.length) {
    const b = el('button', 'tb', 'Mark all as seen');
    b.type = 'button'; b.disabled = sending; b.dataset.command = 'wb-second-brain-seen'; b.title = 'You have seen these changes. Finished agents and open questions stay.';
    b.onclick = () => runCommand('wb-second-brain-seen');
    list.append(b, el('p', 'muted', 'Old conversations and the diary are not listed here.'));
  }
  const lines = el('div'); lines.setAttribute('role', 'list');
  for (const r of rows) {
    const line = el('div', 'made'), title = el('button', 'made-title', titleOf(r)), what = r.gone ? 'taken away' : r.body.resolved ? 'done' : madeSince(r, mark?.until) ? 'new' : 'changed';
    line.setAttribute('role', 'listitem'); title.type = 'button'; title.dir = 'auto'; title.dataset.command = 'wb-second-brain-open'; title.dataset.commandArg = r.id;
    title.onclick = () => runCommand('wb-second-brain-open', r.id);
    line.append(title, el('div', 'made-meta', [what, ...r.tags, r.changed_by, r.changed_at && ago(Date.parse(r.changed_at))].filter(Boolean).join(' · ')));
    lines.append(line);
  }
  list.append(lines); box.replaceChildren(back, head, list);
}

export function mountUnseen(ctx: ViewContext, render: () => void, after: () => void): void {
  paint = render;
  const show = el('button', 'tb', 'Show');
  show.type = 'button'; show.dataset.command = 'wb-second-brain-unseen'; show.setAttribute('aria-label', 'Show the changes in second-brain that you have not seen');
  show.onclick = () => runCommand('wb-second-brain-unseen');
  $('#mesh-unseen')!.append(el('span'), show);
  ctx.commands.register('wb-second-brain-unseen', 'Agents: Show the changes in second-brain that you have not seen', open, undefined, () => INFO?.brain, 'agents');
  ctx.commands.register('wb-second-brain-open', 'Agents: Open the record of a change in second-brain', (id?: string) => { if (id) return ctx.open('records', { kind: 'brain', id }); }, { optional: 'string' }, () => shown?.rows.length, 'agents');
  ctx.commands.register('wb-second-brain-seen', 'Agents: You have seen all the changes in second-brain that are shown', async () => {
    const mine = shown;
    if (!mine?.mark?.id || !mine.rows.length || sending) return;
    const { id, base } = mine.mark, until = mine.rows.map(r => r.changed_at!).reduce((a, b) => Date.parse(a) < Date.parse(b) ? b : a);
    sending = true; paint();
    try {
      await brainClient.seen(id, base!, { until });
      if (shown === mine) runCommand('wb-agents-back');
    } catch (e) { toast((e as Error).message, 12000); }
    sending = false; paint(); after();
  }, undefined, () => shown?.mark && shown.rows.length, 'agents');
}
