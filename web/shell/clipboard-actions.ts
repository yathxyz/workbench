import { copyText } from '../board/connection';
import { PtyBackend } from '../cards/terminal';
import { clipboardHeld } from '../core/dom';
import { FR, live } from '../core/state';
import { toast } from '../core/toast';
import { viewFocusIntent, viewNavigation } from '../views/switch';
import { leaderTarget } from './host-keys';
import { viewCommands } from './view-commands';

interface TerminalTarget {
  kind: 'terminal';
  backend: PtyBackend;
  terminal: XtermTerminal;
  epoch: number | undefined;
  stream: number | undefined;
}
interface EditorTarget {
  kind: 'editor';
  frame: EdwinFrame;
  window: EdwinWindow;
  buffer: EdwinBuffer;
  point: number | null;
  version: number;
}
export type ClipboardTarget = TerminalTarget | EditorTarget;

// A picker holds its target, not a command closure or a token in a registry. Only its
// synchronous invocation sees this value; async operations retain their checked target.
let picked: ClipboardTarget | null | undefined;
export function withClipboardTarget<T>(target: ClipboardTarget | null, invoke: () => T): T {
  const previous = picked;
  picked = target;
  try { return invoke(); } finally { picked = previous; }
}

export function terminalClipboardTarget(entry: LiveEntry | undefined): TerminalTarget | null {
  const backend = entry?.backend, terminal = entry?.term;
  if (!(backend instanceof PtyBackend) || !terminal) return null;
  return { kind: 'terminal', backend, terminal, epoch: backend.epoch, stream: backend.resume?.stream };
}

export function editorClipboardTarget(frame: EdwinFrame | undefined | null, here?: BoardPoint): EditorTarget | null {
  if (!frame) return null;
  const Ed = FR.Ed!;
  const window = here ? Ed.withFrame(frame, () => Ed.windowAt(here.x, here.y)) ?? frame.sel : frame.sel;
  const { buffer } = window, point = here ? Ed.withFrame(frame, () => Ed.posFromPoint(here.x, here.y, window)) : null;
  return { kind: 'editor', frame, window, buffer, point, version: buffer.ver };
}

export function clipboardTargetAt(origin: Element | null): ClipboardTarget | null {
  const terminal = origin?.closest('.xterm');
  if (terminal) return terminalClipboardTarget(Object.values(live).find(entry => entry.term?.element === terminal));
  const frame = origin?.closest('.edwin-frame');
  return frame ? editorClipboardTarget(FR.Ed?.E.frames.find(f => f.root === frame)) : null;
}

function visible(element: HTMLElement | undefined): boolean {
  if (!element?.isConnected || !element.checkVisibility({ visibilityProperty: true }) || element.closest('[inert]')) return false;
  const r = element.getBoundingClientRect();
  return r.width > 0 && r.height > 0 && r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth;
}

function currentTerminal({ backend, terminal, epoch, stream }: TerminalTarget): boolean {
  return backend.L.backend === backend && backend.L.term === terminal && !backend.disposed &&
    backend.epoch === epoch && backend.resume?.stream === stream && backend.L.viewerVisible?.() !== false && visible(terminal.element);
}

function currentEditor(target: EditorTarget): boolean {
  const Ed = FR.Ed!, { frame, window, buffer } = target;
  return Ed.E.frames.includes(frame) && Ed.leaves(frame.wroot).includes(window) && window.buffer === buffer && visible(window.view);
}

function requireTarget<K extends ClipboardTarget['kind']>(kind: K): Extract<ClipboardTarget, { kind: K }> {
  if (clipboardHeld()) throw new Error('The foreground prompt owns the clipboard.');
  const target = picked === undefined ? clipboardTargetAt(leaderTarget()) : picked;
  if (target?.kind !== kind) throw new Error(kind === 'terminal' ? 'Focus a terminal first.' : 'Focus an Edwin editor first.');
  return target as Extract<ClipboardTarget, { kind: K }>;
}

export function registerClipboardActions(): void {
  const { register } = viewCommands;
  register('wb-terminal-copy', 'Terminal: copy the selection', () => {
    const target = requireTarget('terminal');
    if (!currentTerminal(target)) throw new Error('The terminal target changed.');
    const text = target.terminal.getSelection();
    if (text) copyText(text); else toast('Select some text in the terminal first.');
    target.terminal.focus();
  });
  register('wb-terminal-paste', 'Terminal: paste from the clipboard', async () => {
    const target = requireTarget('terminal'), { backend, terminal } = target, socket = backend.ws;
    const ready = () => currentTerminal(target) && backend.ws === socket && socket?.readyState === WebSocket.OPEN && backend.helloSeen && !backend.dead && !backend.respawning;
    if (!ready()) throw new Error('The terminal session is not ready to paste.');
    const navigation = viewNavigation, intent = viewFocusIntent, text = await readClipboard();
    if (!text) return;
    if (!ready() || !mayFinishPaste(navigation, intent)) throw new Error('Paste cancelled: the terminal target changed.');
    // Use xterm's native paste processing (including bracketed paste) only into
    // the still-attached session. A bare CR must never take the new-shell path.
    terminal.paste(text);
    terminal.focus();
  });
  register('wb-edwin-copy-region', 'Edwin: copy the region', () => {
    const target = requireTarget('editor'), { buffer } = target, { Ed, L } = window;
    selectEditor(target);
    const mark = buffer.mark;
    if (mark === null) throw new Error('Set the mark to select a region first.');
    // The native command takes the Scheme region positions (one-based).
    return Ed.runCallback(() => L.call('kill-ring-save', [Math.min(mark, buffer.pt) + 1, Math.max(mark, buffer.pt) + 1]));
  });
  register('wb-edwin-paste', 'Edwin: paste from the clipboard', async () => {
    const target = requireTarget('editor'), { buffer, point, frame } = target, { Ed, L } = window;
    if (!currentEditor(target) || (point !== null && target.version !== buffer.ver)) throw new Error('The Edwin target changed.');
    if (L.call('buffer-read-only?', [buffer]) === true) throw new Error('The Edwin buffer is read-only.');
    const version = buffer.ver, cursor = buffer.pt, selected = frame.sel;
    const navigation = viewNavigation, intent = viewFocusIntent, text = await readClipboard();
    if (!text) return;
    if (!currentEditor(target) || !mayFinishPaste(navigation, intent) || buffer.ver !== version || buffer.pt !== cursor || frame.sel !== selected)
      throw new Error('Paste cancelled: the Edwin target changed.');
    selectEditor(target);
    if (L.call('buffer-read-only?', [buffer]) === true) throw new Error('The Edwin buffer is read-only.');
    if (point !== null) { buffer.pt = point; buffer.markActive = false; }
    // Run in the selected window synchronously; queued editor input could land in
    // a different frame. Keep the native yank and its undo, not a raw text mutation.
    Ed.runCallback(() => {
      const previous = Ed.E.pasteText;
      Ed.E.pasteText = text;
      try { L.call('clipboard-yank'); } finally { Ed.E.pasteText = previous; }
    });
  });
}

function selectEditor(target: EditorTarget) {
  if (!currentEditor(target)) throw new Error('The Edwin target changed.');
  const Ed = FR.Ed!, { frame, window, buffer } = target;
  frame.focus();
  if (!currentEditor(target)) throw new Error('The Edwin target changed.');
  Ed.selectFrame(frame); Ed.selectWindow(window);
  if (Ed.E.current !== buffer) throw new Error('Finish the Edwin prompt first.');
}

function mayFinishPaste(navigation: number, intent: number): boolean {
  return viewNavigation === navigation && viewFocusIntent === intent && document.hasFocus() && !clipboardHeld();
}

async function readClipboard(): Promise<string> {
  try { return await navigator.clipboard.readText(); }
  catch { throw new Error('The browser did not let the page read the clipboard: paste with Ctrl-Shift-V or Ctrl-V.'); }
}
