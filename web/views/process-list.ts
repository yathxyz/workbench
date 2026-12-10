import { FR } from '../core/state';
import { openEditorTarget } from './editor';
import type { BoardView, ViewContext } from './registry';

// edwind's process module owns this read-only replica and keeps it current. A
// hub session list is not the same report. Never interpret a row as a control.
const id = 'name:*Process List*';

async function resolveProcessList(signal: AbortSignal) {
  const sync = FR.Ed?.sync;
  if (!sync || !FR.on || !FR.online) throw new Error('The Edwin process report needs a connected edwind.');
  const call = async (cmd: 'buffer-list' | 'list-processes') => {
    signal.throwIfAborted();
    const reply = await sync.call({ cmd, args: [], ctx: {} });
    signal.throwIfAborted();
    if (reply.error) throw new Error(reply.error.report || 'Edwin process report unavailable');
    return reply.value;
  };
  const existing = (await call('buffer-list')).find((b: { id: string }) => b.id === id);
  if (existing && (existing.file !== null || existing.readOnly !== 'server special buffer' || existing.mode !== 'special-mode'))
    throw new Error('Another Edwin buffer occupies the process report name.');
  // Scheme server commands return printed values. Accept only the fixed id
  // from the report producer, never an address chosen by its output.
  if (await call('list-processes') !== JSON.stringify(id)) throw new Error('edwind did not return its process report.');
  return () => openEditorTarget({ kind: 'buffer', id });
}

export const prepareProcessList: NonNullable<BoardView['prepare']> = (target, signal) =>
  target.kind === 'process-list' ? resolveProcessList(signal) : undefined;

export function mountProcessList(ctx: ViewContext): void {
  ctx.commands.register('wb-edwin-process-list', 'Edwin: show the read-only process list', () => ctx.open('editor', { kind: 'process-list' }));
}
