import { $, el, isolatedText } from '../core/dom';
import { FR } from '../core/state';
import { runCommand } from '../shell/view-commands';
import type { ViewContext } from './registry';
import { VIEW, viewNavigation } from './switch';

// call{buf} starts a command thread holding exactly the requested shared buffer, or none
// if the id has gone away (threads.mts). That id, unlike buffer-file-name, is notes-relative.
// notes-file also accepts titles and aliases: never use one as a substitute for the file.
const indexedMentions = `(let* ((held (assoc-ref (%thread-info (current-thread)) 'held))
                                (id (and (pair? held) (null? (cdr held)) (car held)))
                                (note (and id (notes-file id))))
                           (and note (equal? (assoc-ref note 'path) id)
                                (vector id (list->vector (unlinked-mentions id)))))`;

// Index paths are relative to notesDir. Never reinterpret one as a home, drive, named
// buffer or absolute visit. Other spellings, including quotes and spaces, stay literal.
const notePath = (s: unknown): s is string => typeof s === 'string' && /\.(?:md|org)$/i.test(s) &&
  !/^(?:name:|~|[\\/]|[a-z]:[\\/])/i.test(s) && !s.split('/').some(part => !part || part === '.' || part === '..');

type Hit = [path: string, line: number, column: number, text: string];
const validHit = (v: unknown): v is Hit => Array.isArray(v) && v.length === 4 &&
  typeof v[0] === 'string' && Number.isSafeInteger(v[1]) && v[1] > 0 && Number.isSafeInteger(v[2]) && v[2] >= 0 && typeof v[3] === 'string';

export type BindEditorNotes = (frame: EdwinFrame, signal: AbortSignal) => void;
export function mountEditorNotes(ctx: ViewContext): BindEditorNotes {
  const command = 'wb-editor-unlinked-mentions', button = el('button', 'tb', 'Indexed mentions');
  button.dataset.command = command; button.hidden = true;
  $('#v-editor .ed-head')!.append(button);
  button.onclick = () => runCommand(command);
  let frame: EdwinFrame | undefined, dialog: HTMLDialogElement | undefined;
  const currentId = () => frame?.buffer.shared && notePath(frame.buffer.id) ? frame.buffer.id : undefined;
  ctx.onDispose(() => { dialog?.close(); button.remove(); });

  ctx.commands.register(command, 'Editor: Find indexed unlinked mentions of the current file', async () => {
    const id = currentId();
    if (!id) throw new Error('Open a Markdown or Org file in the notes directory.');
    if (dialog?.open) return;
    const nav = viewNavigation, origin = frame!, buffer = origin.buffer, d = dialog = el('dialog', 'tk-dialog');
    d.setAttribute('aria-label', 'Indexed unlinked mentions');
    const rows = el('ol', 'tk-body'), status = el('p', '', 'Searching the notes index…');
    status.setAttribute('role', 'status');
    const close = el('button', 'tb', 'Close'); close.autofocus = true; close.onclick = () => d.close();
    d.addEventListener('close', () => { d.remove(); if (dialog === d) dialog = undefined; }, { once: true });
    d.append(el('h3', '', 'Indexed unlinked mentions'), isolatedText(id), status, rows, close);
    document.body.append(d); d.showModal();
    const stillHere = () => d.open && nav === viewNavigation && VIEW === 'editor' && frame === origin && frame.buffer === buffer && currentId() === id;
    try {
      const reply = await FR.Ed!.sync.call({ form: indexedMentions, buf: id, ctx: {} });
      if (!stillHere()) { d.close(); return; }
      if (reply.error) throw new Error(reply.error.report || reply.error.condition);
      // A call{form} returns a written datum. Read, never evaluate, indexed text.
      const result: unknown = FR.L!.call('read', [reply.value]);
      if (result === false) { status.textContent = 'This file is not in the notes index.'; return; }
      if (!Array.isArray(result) || result[0] !== id || !Array.isArray(result[1]) || !result[1].every(validHit))
        throw new Error('The notes index did not return results for this file.');
      const hits: Hit[] = result[1];
      status.textContent = hits.length ? `Unlinked mentions: ${hits.length}` : 'No unlinked mentions.';
      let count = 0;
      const more = el('button', 'tb', 'Show more mentions');
      function append() {
        const end = Math.min(count + 50, hits.length);
        for (; count < end; count++) {
          const [path, line, , text] = hits[count], li = el('li'), open = el('button', 'tb');
          open.append(isolatedText(`${path}:${line}`)); li.append(open, ' ', isolatedText(text)); rows.append(li);
          open.disabled = !notePath(path);
          open.onclick = () => { const valid = stillHere(); d.close(); if (valid) void ctx.open('editor', { kind: 'file', path, line }).catch(() => {}); };
        }
        more.hidden = count >= hits.length;
      }
      more.onclick = append; rows.after(more); append();
    } catch (e) { if (stillHere()) status.textContent = `Notes index: ${e.message}`; else d.close(); }
  }, undefined, currentId, 'editor');
  ctx.commands.bind('editor', 'C-c C-u', command);
  ctx.commands.bind('editor', 'C-c C-j', 'wb-open-today');
  ctx.commands.bind('editor-notes', 'C-c w u', command);
  ctx.commands.bind('editor-notes', 'C-c w j', 'wb-open-today');

  // Track the selected Edwin window, including switches within the same Editor frame.
  return (selected: EdwinFrame, signal: AbortSignal) => {
    frame = selected;
    let last = selected.buffer, lastId = last.id; button.hidden = !currentId();
    const unsubscribe = FR.Ed!.onFrameEvent(event => {
      if (event.frame !== selected || (selected.buffer === last && lastId === last.id)) return;
      last = selected.buffer; lastId = last.id;
      button.hidden = !currentId(); dialog?.close();
    });
    signal.addEventListener('abort', () => { unsubscribe(); dialog?.close(); frame = undefined; button.hidden = true; }, { once: true });
  };
}
