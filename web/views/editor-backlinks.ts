import { $, el, isolatedText } from '../core/dom';
import { FR } from '../core/state';
import { frWatchViewFrame } from '../pages/edwin';
import { keymap } from '../shell/host-keys';
import { runCommand } from '../shell/view-commands';
import { ED } from './editor';
import type { ViewContext } from './registry';
import { VIEW } from './switch';
import { validBrainId, validOrgId } from './targets';

// Follow only the explicitly chosen Editor frame and file. Changing the note
// at point is a lookup; changing views or opening a file is not.
let stop: (() => void) | undefined;
export const hideEditorBacklinks = () => stop?.();

const noteBuffer = (b?: EdwinBuffer) => b?.shared && typeof b.meta.file === 'string' &&
  (b.mode === 'org-mode' || b.mode === 'markdown-mode');

export function installEditorNoteKeys(ed: EdwinApi): void {
  const previous = ed.hooks.stateMaps;
  ed.hooks.stateMaps = buffer => {
    const maps = previous?.(buffer) ?? [];
    return VIEW === 'editor' && ED.frame && ed.E.frame === ED.frame && ED.frame.buffer === buffer && noteBuffer(buffer)
      ? [keymap('editor-notes'), ...maps] : maps;
  };
}

export function mountEditorBacklinks(ctx: ViewContext): void {
  const button = $('#ed-brain-backlinks')!, panel = $('#ed-brain-links')!;
  const command = 'wb-editor-brain-backlinks';
  const toggle = () => {
    if (stop) { stop(); return; }
    const ed = FR.Ed, frame = ED.frame, buffer = frame?.buffer;
    if (!ed || !frame || !noteBuffer(buffer) || !window.Org?.idAtPoint) throw new Error('Open an Org or Markdown file in Editor to follow its Brain backlinks.');
    const at = () => VIEW === 'editor' && ED.frame === frame && frame.buffer === buffer ?
      ed.withFrame(frame, () => window.Org.idAtPoint!(frame.buffer)) : null;
    let last: string | null | undefined, request: AbortController | undefined, timer: number;
    const update = async () => {
      if (frame !== ED.frame || frame.buffer !== buffer) { hideEditorBacklinks(); return; }
      const id = at();
      if (id === last) return;
      last = id; request?.abort();
      if (!validOrgId(id)) { panel.textContent = 'No valid Org identifier at point.'; return; }
      const life = request = new AbortController();
      const current = () => !life.signal.aborted && at() === id;
      panel.textContent = 'Looking up backlinks…';
      try {
        const record = await ctx.brain.recordByOrgId(id, life.signal);
        if (!current()) { if (!life.signal.aborted) last = undefined; return; }
        const header = el('strong', null, 'Brain backlinks: ');
        header.append(isolatedText(record.title || record.id));
        panel.replaceChildren(header);
        for (const link of record.links) {
          if (link.forward || !validBrainId(link.id)) continue;
          const row = el('button', 'tb'); row.type = 'button'; row.append(isolatedText(link.title || link.id));
          row.onclick = () => { if (current()) void ctx.open('records', { kind: 'brain', id: link.id }).catch(() => {}); };
          panel.append(row);
        }
        if (!header.nextElementSibling) panel.append(el('span', null, 'No incoming links.'));
      } catch (e) {
        if (current()) panel.textContent = `Brain backlinks: ${e instanceof Error ? e.message : e}`;
        else if (!life.signal.aborted) last = undefined;
      }
    };
    const watch = new AbortController();
    const schedule = () => { clearTimeout(timer); timer = window.setTimeout(update, 160); };
    // Edwin's setPoint schedules redisplay but need not emit a command event.
    frWatchViewFrame(frame, watch.signal, schedule);
    const unwatch = ed.onFrameEvent(event => {
      if (event.frame === frame && event.type === 'edited') schedule();
    });
    stop = () => {
      stop = undefined; watch.abort(); unwatch(); clearTimeout(timer); request?.abort();
      panel.hidden = true; panel.replaceChildren(); button.setAttribute('aria-expanded', 'false');
    };
    panel.hidden = false; button.setAttribute('aria-expanded', 'true');
    return update();
  };
  ctx.commands.register(command, 'Editor: follow Brain backlinks at point', toggle, undefined, () => !!stop || noteBuffer(ED.frame?.buffer), 'editor');
  ctx.commands.bind('editor-notes', 'C-c w b', command);
  ctx.commands.bind('editor', 'C-c n l', command);
  button.dataset.command = command;
  button.addEventListener('click', () => runCommand(command), { signal: ctx.signal });
  ctx.onDispose(hideEditorBacklinks);
}
