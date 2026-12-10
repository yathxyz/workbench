import { $, el, isolatedText } from '../core/dom';
import { FR } from '../core/state';
import { frCloseUnused, frUnlessDown, frVisitId } from '../pages/edwin';
import { runCommand } from '../shell/view-commands';
import { openCheckedFile } from './checked-file';
import type { ViewContext } from './registry';
import { currentVisit, VIEW } from './switch';

const ROW_LIMIT = 50, EXCERPT_LIMIT = 256;
// call{buf} starts a command thread holding exactly the requested shared buffer, or none
// if the id has gone away (threads.mts). That id, unlike buffer-file-name, is notes-relative.
// notes-file also accepts titles and aliases: never use one as a substitute for the file.
// Bound the written datum on edwind, not just the rendered rows. Keep long lines
// as previews around the actual match; a partial line is not evidence for a jump.
const indexedMentions = `(let* ((held (assoc-ref (%thread-info (current-thread)) 'held))
                                (id (and (pair? held) (null? (cdr held)) (car held)))
                                (note (and id (notes-file id))))
  (and note (equal? (assoc-ref note 'path) id)
       (let loop ((hits (unlinked-mentions id)) (n ${ROW_LIMIT}) (rows '()))
         (if (or (null? hits) (zero? n))
             (vector id (list->vector (reverse rows)) (pair? hits))
             (let* ((hit (car hits)) (line (vector-ref hit 3)) (len (string-length line))
                    (clipped (> len ${EXCERPT_LIMIT}))
                    (start (max 0 (min (- len ${EXCERPT_LIMIT}) (- (vector-ref hit 2) 64))))
                    (text (if clipped (substring line start (+ start ${EXCERPT_LIMIT})) line)))
               (loop (cdr hits) (- n 1)
                     (cons (vector (vector-ref hit 0) (vector-ref hit 1) text clipped) rows)))))))`;

// Index paths are relative to notesDir. Never reinterpret one as a home, drive, named
// buffer or absolute visit. Other spellings, including quotes and spaces, stay literal.
const notePath = (s: unknown): s is string => typeof s === 'string' && /\.(?:md|org)$/i.test(s) &&
  !/^(?:name:|~|[\\/]|[a-z]:[\\/])/i.test(s) && !s.split('/').some(part => !part || part === '.' || part === '..');

type Hit = [path: string, line: number, text: string, clipped: boolean];
const validHit = (v: unknown): v is Hit => Array.isArray(v) && v.length === 4 &&
  typeof v[0] === 'string' && Number.isSafeInteger(v[1]) && v[1] > 0 &&
  typeof v[2] === 'string' && v[2].length <= EXCERPT_LIMIT && typeof v[3] === 'boolean';

// Check the selected line on the opened replica. lineStart clamps past EOF to
// the last line; do not let an identical last line stand in for a missing one.
async function followMention(ctx: ViewContext, path: string, line: number, text: string, current: () => boolean) {
  const stale = 'The indexed mention changed. Search again.';
  const id = await frVisitId(path);
  if (!current()) return;
  if (id !== path) throw new Error(stale);
  const sync = FR.Ed!.sync, existing = sync.buffers.has(id);
  const pending = sync.open(id), borrowed = !existing && sync.buffers.get(id);
  try {
    const b = await frUnlessDown(pending);
    if (!current()) return;
    if (!b) throw new Error('edwind is not connected');
    const pos = b.rope.lineStart(line), end = pos + text.length;
    if (b.id !== path || !b.shared || sync.buffers.get(id) !== b || line > 1 && b.rope.lineStart(line - 1) === pos ||
        b.rope.slice(pos, end) !== text || end !== b.rope.length && b.rope.slice(end, end + 1) !== '\n') throw new Error(stale);
    // The receiver checks this very object and version immediately before setting point.
    await openCheckedFile(ctx, b, b.ver, pos);
  } finally { if (borrowed) frCloseUnused(borrowed); }
}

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
    const visit = currentVisit(), origin = frame!, buffer = origin.buffer, d = dialog = el('dialog', 'tk-dialog');
    d.setAttribute('aria-label', 'Indexed unlinked mentions');
    const rows = el('ol', 'tk-body'), status = el('p', '', 'Searching the notes index…');
    status.setAttribute('role', 'status');
    const close = el('button', 'tb', 'Close'); close.autofocus = true; close.onclick = () => d.close();
    const dismiss = () => d.close();
    visit.addEventListener('abort', dismiss, { once: true });
    d.addEventListener('close', () => {
      visit.removeEventListener('abort', dismiss); d.remove(); if (dialog === d) dialog = undefined;
    }, { once: true });
    d.append(el('h3', '', 'Indexed unlinked mentions'), isolatedText(id), status, rows, close);
    document.body.append(d); d.showModal();
    const stillHere = () => d.open && !visit.aborted && VIEW === 'editor' && frame === origin && frame.buffer === buffer && currentId() === id;
    try {
      const reply = await FR.Ed!.sync.call({ form: indexedMentions, buf: id, ctx: {} });
      if (!stillHere()) { d.close(); return; }
      if (reply.error) throw new Error(reply.error.report || reply.error.condition);
      // A call{form} returns a written datum. Read, never evaluate, indexed text.
      const result: unknown = FR.L!.call('read', [reply.value]);
      if (result === false) { status.textContent = 'This file is not in the notes index.'; return; }
      if (!Array.isArray(result) || result[0] !== id || !Array.isArray(result[1]) || result[1].length > ROW_LIMIT ||
          !result[1].every(validHit) || typeof result[2] !== 'boolean')
        throw new Error('The notes index did not return results for this file.');
      const hits: Hit[] = result[1];
      status.textContent = result[2] ? `Unlinked mentions: first ${hits.length} (more omitted).`
        : hits.length ? `Unlinked mentions: ${hits.length}` : 'No unlinked mentions.';
      let opening = false;
      for (const [path, line, text, clipped] of hits) {
        const li = el('li'), open = el('button', 'tb');
        open.append(isolatedText(`${path}:${line}`)); li.append(open, ' ', isolatedText(text));
        if (clipped) li.append(' (long line; preview only)');
        open.disabled = clipped || !notePath(path);
        open.onclick = async () => {
          if (opening || !stillHere()) return;
          opening = true;
          try { await followMention(ctx, path, line, text, stillHere); }
          catch (e) { if (stillHere()) status.textContent = `Notes index: ${e.message}`; }
          finally { opening = false; }
        };
        rows.append(li);
      }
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
