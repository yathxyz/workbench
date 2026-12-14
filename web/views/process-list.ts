import { FR } from '../core/state';
import { frCloseUnused, FR_FONT } from '../pages/edwin';
import { openEditorProcessReport } from './editor';
import type { BoardView, ViewContext } from './registry';

interface Sample { sequence: number; text: string }
export interface ProcessSource { kind: 'process-list'; sample?: Sample }
let sequence = 0, revisit: ((sample: Sample) => boolean) | undefined;

// The daemon renders its native inventory directly. In particular this is not
// list-processes: that command edits whichever buffer currently has its name.
async function sampleReport(seq: number, signal: AbortSignal): Promise<Sample> {
  const sync = FR.Ed?.sync;
  signal.throwIfAborted();
  if (!sync || !FR.on || !FR.online) throw new Error('The Edwin process report needs a connected edwind.');
  const reply = await sync.call({ cmd: 'process-report', args: [], buf: null, ctx: {} });
  signal.throwIfAborted();
  if (reply.error && reply.error.condition !== 'bad_request')
    throw new Error(reply.error.report || 'Edwin process report unavailable.');
  if (reply.error || typeof reply.value?.text !== 'string')
    throw new Error('This edwind does not provide the read-only Workbench process report.');
  return { sequence: seq, text: reply.value.text };
}

export async function processReportFrame(host: HTMLElement, ref: ProcessSource, signal: AbortSignal) {
  const initial = ref.sample ?? await sampleReport(++sequence, signal);
  signal.throwIfAborted();
  const Ed = FR.Ed! as EdwinApi & {
    Buffer: new (name: string) => EdwinBuffer & { readOnly: boolean };
    registerBuffer(b: EdwinBuffer): void;
    bufferLive(b: EdwinBuffer): boolean;
    runHookSafely(name: string, args: unknown[]): void;
  }, L = FR.L!;
  // The name is only a label. Allocate a distinct Edwin object even if the
  // browser already has a buffer under the label its naming hook suggests.
  const buffer = new Ed.Buffer(L.call('generate-new-buffer-name', ['*Process List*']));
  buffer.readOnly = true; buffer.mode = 'special-mode';
  buffer.text = initial.text; buffer.modified = false; buffer.pt = 0;
  let applied = initial.sequence, version = buffer.ver, timer = 0;
  const owns = () => Ed.bufferLive(buffer) && !buffer.shared && !buffer.file && buffer.readOnly && buffer.ver === version;
  const releaseBuffer = () => {
    if (owns() && !Ed.E.frames.some(f => Ed.leaves(f.wroot).some(w => w.buffer === buffer))) L.call('kill-buffer', [buffer]);
  };
  Ed.registerBuffer(buffer); Ed.runHookSafely('buffer-list-update-hook', []);
  let frame: EdwinFrame;
  try { signal.throwIfAborted(); frame = Ed.makeFrame(host, { buffer, kind: 'card', fontSize: FR_FONT }); }
  catch (error) { releaseBuffer(); throw error; }
  const update = (s: Sample) => {
    if (s.sequence <= applied) return;
    applied = s.sequence;
    buffer.text = s.text; buffer.modified = false; version = buffer.ver;
  };
  revisit = s => {
    if (!owns()) return false;
    update(s);
    if (frame.buffer !== buffer) Ed.withFrame(frame, () => L.call('set-window-buffer', [frame.sel, buffer]));
    frame.focus(); return true;
  };
  // Only the visible presentation samples, with at most one poll in flight.
  // An explicit refresh can overtake a poll; its newer contents must win.
  const schedule = () => {
    clearTimeout(timer);
    if (!signal.aborted && !document.hidden && owns()) timer = window.setTimeout(poll, 1000);
  };
  let reading = false;
  async function poll() {
    if (reading || signal.aborted || document.hidden || !owns()) return;
    if (Ed.leaves(frame.wroot).some(w => w.buffer === buffer)) {
      reading = true;
      const seq = ++sequence;
      try { const s = await sampleReport(seq, signal); if (!signal.aborted && owns()) update(s); }
      catch (error) { if (!signal.aborted && owns()) update({ sequence: seq, text: error.message }); }
      finally { reading = false; }
    }
    schedule();
  }
  document.addEventListener('visibilitychange', schedule, { signal });
  signal.addEventListener('abort', () => {
    clearTimeout(timer); revisit = undefined;
    const windows = Ed.leaves(frame.wroot);
    frame.destroy();
    for (const w of windows) frCloseUnused(w.buffer);
    releaseBuffer();
  }, { once: true });
  schedule();
  return { frame, buffer };
}

async function resolveProcessList(signal: AbortSignal) {
  const sample = await sampleReport(++sequence, signal);
  return () => { if (!revisit?.(sample)) return openEditorProcessReport({ kind: 'process-list', sample }); };
}

export const prepareProcessList: NonNullable<BoardView['prepare']> = (target, signal) =>
  target.kind === 'process-list' ? resolveProcessList(signal) : undefined;

export function mountProcessList(ctx: ViewContext): void {
  ctx.commands.register('wb-edwin-process-list', 'Edwin: show the read-only process list', () => ctx.open('editor', { kind: 'process-list' }));
}
