import { boardScope, viewKey } from '../board/persistence';
import { store } from '../core/dom';
import { frViewFrame } from '../pages/edwin';
import { hFetch, hostByName } from '../places/filesystem';
import { viewCommands } from '../shell/view-commands';
import { sessionClient } from './sessions';
import { brainClient } from './brain';
import type { ViewContext } from './registry';

const files: ViewContext['files'] = async (path, source) => {
  const host = source ? hostByName(source) : null;
  if (source && !host) throw new Error('Unknown file source: ' + source);
  const r = await hFetch(host, '/api/ls?path=' + encodeURIComponent(path));
  if (!r.ok) throw new Error(`Cannot list ${path}: HTTP ${r.status}`);
  return r.json();
};

export function viewContext(id: string, open: ViewContext['open']): ViewContext {
  // Resolve the key on access: views mount before /api/info selects the board.
  const key = () => `${viewKey()}:v1:${id}`;
  return { frame: frViewFrame, files, sessions: sessionClient, brain: brainClient, commands: viewCommands, open, state: {
    read() {
      if (!boardScope) return null;
      try { const v = JSON.parse(store.get(key()) || 'null'); return v && typeof v === 'object' && !Array.isArray(v) ? v : null; }
      catch { return null; }
    },
    write(value) { if (boardScope) store.set(key(), JSON.stringify(value)); },
  } };
}
