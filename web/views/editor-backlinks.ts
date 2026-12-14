import { $, el, isolatedText } from '../core/dom';
import { FR } from '../core/state';
import { frWatchViewFrame } from '../pages/edwin';
import { isOrgFile, orgIdAt } from '../pages/org-note';
import { keymap } from '../shell/host-keys';
import { runCommand } from '../shell/view-commands';
import { ED } from './editor';
import type { ViewContext } from './registry';
import { currentVisit, VIEW } from './switch';
import { validBrainId, validMarkdownId, validOrgId } from './targets';

// Follow only the explicitly chosen Editor frame and file. Changing the note
// at point is a lookup; changing views or opening a file is not.
const ROW_LIMIT = 50;
let stop: (() => void) | undefined;
export const hideEditorBacklinks = () => stop?.();

const noteBuffer = (b?: EdwinBuffer): b is EdwinBuffer => !!b && b.shared && typeof b.meta.file === 'string' &&
  (b.mode === 'markdown-mode' || isOrgFile(b));

export function installEditorNoteKeys(ed: EdwinApi): void {
  const orgLinks = keymap('org-links');
  ed.defineKey(orgLinks, 'C-c C-o', window.L.intern('wb-org-open-at-point'));
  const previous = ed.hooks.stateMaps;
  ed.hooks.stateMaps = buffer => {
    let maps = previous?.(buffer) ?? [];
    if (isOrgFile(buffer)) maps = [orgLinks, ...maps];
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
    if (!ed || !frame || !noteBuffer(buffer)) throw new Error('Open an Org or Markdown file in Editor to follow its Brain backlinks.');
    if (!ed.onSelectedBufferChange) throw new Error('Following Brain backlinks needs an Edwin image with buffer-change notifications.');
    const watch = new AbortController(), { signal } = watch, visit = currentVisit();
    const file = buffer.id, path = buffer.meta.file;
    const org = isOrgFile(buffer), scheme = org ? 'org-id' : 'markdown-id';
    const here = () => VIEW === 'editor' && ED.frame === frame && frame.buffer === buffer &&
      buffer.id === file && buffer.meta.file === path && noteBuffer(buffer) && isOrgFile(buffer) === org;
    const at = () => {
      if (!here()) return null;
      const point = frame.point();
      if (org) return orgIdAt(buffer, point);
      // Another frame can display the same buffer at a different point. Read
      // its Markdown metadata without moving either cursor.
      return window.Notes.idAtPoint(buffer.pt === point ? buffer : Object.create(buffer, { pt: { value: point } }));
    };
    let last: string | null | undefined, request: AbortController | undefined, timer: number;
    // Both the buttons and the reply belong to this particular read. A new
    // snapshot (even for the same heading) invalidates all older buttons.
    const update = async (refresh = false, picked?: { source: string; target: string }) => {
      if (signal.aborted) return;
      if (!here()) { hideEditorBacklinks(); return; }
      if (document.hidden) {
        request?.abort(); last = undefined; panel.replaceChildren(); return;
      }
      const id = at();
      if (!refresh && id === last) return;
      last = id; request?.abort();
      if (!id || !(org ? validOrgId(id) : validMarkdownId(id))) {
        panel.textContent = `No valid ${org ? 'Org' : 'Markdown'} identifier at point.`; return;
      }
      const life = request = new AbortController();
      const current = () => !life.signal.aborted && !document.hidden && at() === id;
      panel.textContent = 'Looking up backlinks…';
      try {
        const record = await ctx.brain.recordByIdentifier(scheme, id, life.signal);
        if (!current()) { if (!life.signal.aborted) last = undefined; return; }
        const source = record.id;
        if (picked?.source === source && record.links.some(link => !link.forward && link.id === picked.target)) {
          // Records prepares an exact, clearance-checked read of the target
          // before switching. Starting that visit also retracts our old panel.
          await ctx.open('records', { kind: 'brain', id: picked.target });
          return;
        }
        const header = el('strong', null, 'Brain backlinks: ');
        header.append(isolatedText(record.title || source));
        panel.replaceChildren(header);
        let count = 0;
        for (const link of record.links) {
          const target = link.id;
          if (link.forward || !validBrainId(target)) continue;
          if (count === ROW_LIMIT) { panel.append(el('span', null, `Showing the first ${ROW_LIMIT} incoming links.`)); break; }
          ++count;
          const row = el('button', 'tb'); row.type = 'button'; row.append(isolatedText(link.title || target));
          row.onclick = () => { if (current()) void update(true, { source, target }); };
          panel.append(row);
        }
        if (!count) panel.append(el('span', null, 'No incoming links.'));
      } catch {
        if (current()) panel.textContent = 'Brain backlinks are unavailable.';
        else if (!life.signal.aborted) last = undefined;
      }
    };
    const schedule = () => {
      if (!here()) { hideEditorBacklinks(); return; }
      clearTimeout(timer); timer = window.setTimeout(update, 160);
    };
    // Debounce point motion only. A buffer round-trip may never be painted.
    const unselect = ed.onSelectedBufferChange(frame, hideEditorBacklinks);
    frWatchViewFrame(frame, signal, schedule);
    const unwatch = ed.onFrameEvent(event => {
      if (event.frame === frame && event.type === 'edited') schedule();
    });
    const refresh = () => void update(true);
    // Brain's change feed is task-only; token visibility can change silently.
    const expiry = window.setInterval(refresh, 60_000);
    document.addEventListener('visibilitychange', refresh, { signal });
    window.addEventListener('online', refresh, { signal });
    window.addEventListener('offline', refresh, { signal });
    stop = () => {
      stop = undefined; unselect(); unwatch(); watch.abort();
      clearTimeout(timer); clearInterval(expiry); request?.abort();
      panel.hidden = true; panel.replaceChildren(); button.setAttribute('aria-expanded', 'false');
    };
    visit.addEventListener('abort', stop, { signal });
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
