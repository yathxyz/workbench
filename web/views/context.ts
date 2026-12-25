import { boardScope, viewKey } from '../board/persistence';
import { store } from '../core/dom';
import { frViewFrame } from '../pages/edwin';
import { fsHost, hFetch } from '../places/filesystem';
import { registerViewDestination, scopedViewCommands } from '../shell/view-commands';
import { sessionClient } from './sessions';
import { brainClient } from './brain';
import { addView, viewById, type BoardView, type ViewContext } from './registry';

const files: ViewContext['files'] = async (path, source) => {
  const host = source === undefined ? null : fsHost(source);
  if (source !== undefined && !host) throw new Error('Unknown file source: ' + source);
  const r = await hFetch(host, '/api/ls?path=' + encodeURIComponent(path));
  if (!r.ok) throw new Error(`Cannot list ${path}: HTTP ${r.status}`);
  return r.json();
};

// Bound both sides of device-local persistence in UTF-16 code units.
const MAX_VIEW_STATE_LENGTH = 2 * 1024 * 1024;

function viewContext(id: string, open: ViewContext['open'], signal: AbortSignal): ViewContext {
  // Resolve the key on access: views mount before /api/info selects the board.
  const key = () => `${viewKey()}:v1:${id}`;
  const onDispose: ViewContext['onDispose'] = dispose => signal.addEventListener('abort', dispose, { once: true });
  return { signal, onDispose, frame: frViewFrame, files, sessions: sessionClient, brain: brainClient, commands: scopedViewCommands(onDispose), open, state: {
    read() {
      if (!boardScope) return null;
      const raw = store.get(key());
      if (!raw || raw.length > MAX_VIEW_STATE_LENGTH) return null;
      try { const v = JSON.parse(raw); return v && typeof v === 'object' && !Array.isArray(v) ? v : null; }
      catch { return null; }
    },
    write(value) {
      if (!boardScope) return;
      const raw = JSON.stringify(value);
      // Keep the last snapshot rather than storing one read() will reject.
      if (raw.length <= MAX_VIEW_STATE_LENGTH) store.set(key(), raw);
    },
  } };
}

export function mountView(view: BoardView, element: HTMLElement, open: ViewContext['open'], shortcut: string): void {
  if (viewById(view.id)) throw new Error('Duplicate view: ' + view.id);
  element.tabIndex = -1;
  const life = new AbortController();
  const context = viewContext(view.id, open, life.signal);
  try {
    view.mount(element, context);
    context.onDispose(registerViewDestination(view, open, shortcut));
  } catch (error) {
    life.abort();
    throw error;
  }
  addView(view, element, life);
}
