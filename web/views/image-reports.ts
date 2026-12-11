import { $, el } from '../core/dom';
import { FR_FONT } from '../pages/edwin';
import { leaderTarget } from '../shell/host-keys';
import { ED } from './editor';
import { commandButton } from './layout-commands';
import type { BoardView, ViewContext } from './registry';
import { VIEW, viewNavigation } from './switch';

// A closed vocabulary of producers, not a way to call a procedure named in a target.
const reports = {
  buffers: ['Buffers', '*Buffer List*', 'list-buffers'],
  messages: ['Messages', '*Messages*', 'view-messages'],
  help: ['Help', '*Help*', 'describe-browser-keys'],
  marks: ['Marks', '*Marks*', 'evil-ex-marks'],
  registers: ['Registers', '*Registers*', 'evil-ex-registers'],
} as const;
type Report = keyof typeof reports;
const reportIds = Object.keys(reports) as Report[];
const known = new Map<Report, { ref: WeakRef<EdwinBuffer>; version: number; textSource?: WeakRef<EdwinBuffer> }>();
const producers = new Map<string, { builtin: unknown; advised: unknown }>();
let pane: HTMLElement, host: HTMLElement, hint: HTMLElement, frame: EdwinFrame | undefined, request = 0;
let displayed: EdwinBuffer | undefined, presentationWindow: EdwinWindow | undefined;

// A frame left selected behind a different view (especially an agent draft) is
// not the subject of :marks. A palette in Editor can unambiguously use its frame.
function textFrame(): EdwinFrame | undefined {
  const owner = leaderTarget()?.closest('.edwin-frame');
  const f = owner ? window.Ed.E.frames.find(f => f.root === owner) : VIEW === 'editor' ? ED.frame : undefined;
  if (!f || window.Ed.E.sel !== f.sel || !f.root.checkVisibility() || f.root.closest('[hidden], [inert]')) return;
  if (f === ED.frame && VIEW === 'editor' || VIEW === 'editor-layout' && f.root.closest('.layout-text') ||
      VIEW === 'canvas' && f.root.closest('.k-buffer') || VIEW === 'image' && f === frame) return f;
}
const readonly = (b: EdwinBuffer) => (b as EdwinBuffer & { readOnly: boolean }).readOnly;
function remember(id: Report, b: EdwinBuffer, source?: EdwinBuffer) {
  known.set(id, { ref: new WeakRef(b), version: b.ver, textSource: source && new WeakRef(source) });
}
function slot(id: Report) { return window.Ed.E.buffers.find(b => b.name === reports[id][1]); }
function liveReport(id: Report) {
  const last = known.get(id);
  if (!last) return;
  const b = last.ref.deref();
  if (b && !b.shared && readonly(b) && (id === 'messages' || b.mode === 'special-mode' && b.ver === last.version) &&
      window.Ed.E.buffers.includes(b)) return b;
}

/** Called in Edwin's beforeUserInit hook: boot has made the real message log,
 * and no user binding or private draft has yet claimed one of the producers. */
export function installImageReports(Ed: EdwinApi, L: EdwinLisp) {
  const messages = slot('messages');
  if (messages && !messages.shared && readonly(messages)) remember('messages', messages);
  // Edwin's quit-window on a sole window with no previous buffer normally
  // selects some other image buffer. Here q closes the presentation instead.
  L.call('advice-add', [L.intern('quit-window'), L.intern(':around'), ([next, ...args]: unknown[]) => {
    if (frame?.focused && frame === Ed.E.frame && frame.buffer === displayed && Ed.leaves(frame.wroot).length === 1) {
      dropFrame(); hint.hidden = false; pane.focus(); return false;
    }
    return L.apply(next, args);
  }]);
  for (const id of reportIds) {
    if (id === 'messages') continue;
    const names: readonly string[] = id === 'help' ? [reports.help[2], 'describe-function', 'describe-variable', 'describe-key', 'describe-bindings', 'evil--show-help-text'] : [reports[id][2]];
    for (const name of names) {
      const builtin = L.get(name);
      if (!builtin) continue;
      // Record the actual window output of a native producer. Merely switching
      // to a same-named buffer, even a read-only special-mode one, proves nothing.
      let advised: unknown;
      L.call('advice-add', [L.intern(name), L.intern(':around'), ([next, ...args]: unknown[]) => {
        const before = slot(id), owner = id === 'marks' ? textFrame() : undefined;
        const source = owner?.buffer === Ed.E.current ? owner?.buffer : undefined;
        const eligible = L.get(name) === advised && (!before || before === liveReport(id));
        const result = L.apply(next, args);
        if (!eligible) return result;
        const record = (value: unknown, expected = before) => {
          const out = Ed.E.sel?.buffer;
          if (out && (!expected || expected === out) && out.name === reports[id][1] && !out.shared && readonly(out) && out.mode === 'special-mode') remember(id, out, source);
          return value;
        };
        // An async documentation lookup can race another creator of *Help*.
        // Observe an already authenticated identity but never reserve the name
        // or adopt a new buffer across that yield.
        if (result instanceof Promise) return before ? result.then(value => record(value, before)) : result;
        return record(result);
      }]);
      advised = L.get(name);
      if (name === reports[id][2]) producers.set(name, { builtin, advised });
    }
  }
}

function reportBuffer(id: Report) {
  if ($('dialog:modal, .overlay:not([hidden])')) throw new Error('Close the foreground prompt before opening a report.');
  const Ed = window.Ed, { L } = window, [title, name, cmd] = reports[id];
  const existing = liveReport(id);
  // Neither presentation needs a producer. The user can rename the original
  // log or last help topic, and an unrelated buffer may now have its old name.
  if (existing && (id === 'messages' || id === 'help')) return existing;
  if (id === 'messages') throw new Error('The original Edwin message log is no longer open.');
  const source = textFrame()?.buffer;
  if (id === 'marks' && (!source || source === existing)) {
    const last = known.get(id)?.textSource?.deref();
    if (VIEW === 'image' && existing && last && Ed.E.buffers.includes(last)) return existing;
    throw new Error('Run wb-image-marks from a visible Edwin text frame.');
  }
  if (id === 'registers' && !source && VIEW !== 'image') throw new Error('Open Edwin reports or a visible Edwin text frame to inspect registers.');
  // A refresh may write into our presentation, but never into any other
  // Edwin window (including a user-created split within the presentation).
  const own = existing === displayed && frame?.sel === presentationWindow ? presentationWindow : undefined;
  if (existing && Ed.E.frames.some(f => Ed.leaves(f.wroot).some(w => w !== own && w.buffer === existing))) {
    if (id === 'marks' && known.get(id)?.textSource?.deref() !== source) throw new Error('Another frame is showing marks for a different buffer.');
    return existing;
  }
  // Only a native producer needs its conventional output name to be safe.
  const before = slot(id);
  if (before && before !== existing) throw new Error(`${name} is not the recognized Edwin report.`);
  const messages = liveReport('messages');
  if (!messages) throw new Error('The original Edwin message log is no longer open.');
  const proc = producers.get(cmd);
  if (!proc || L.get(cmd) !== proc.advised) throw new Error(`The built-in ${title} producer is not available in this Edwin image.`);
  // These four pinned native producers are synchronous; they select or split a
  // window. Give them a disposable window tree, with the intended current
  // buffer, rather than disturbing the source frame, point or minibuffer.
  const original = Ed.E.current, selected = Ed.E.frame, subject = source ?? messages, point = subject.pt;
  const temp = Ed.makeFrame(el('div'), { buffer: subject, kind: 'card', fontSize: FR_FONT });
  try {
    Ed.selectFrame(temp);
    return Ed.withFrame(temp, () => {
      Ed.E.current = temp.buffer;
      L.apply(proc.builtin, []);
      const b = temp.buffer;
      if (b.name !== name || (before && before !== b) || b.shared || !readonly(b) || b.mode !== 'special-mode') throw new Error(`Edwin did not produce ${title}.`);
      remember(id, b, source); return b;
    });
  } finally {
    if (selected) Ed.selectFrame(selected);
    temp.destroy(); subject.pt = Math.min(point, subject.rope.length); Ed.E.current = original;
  }
}

function dropFrame() { frame?.destroy(); frame = undefined; presentationWindow = undefined; displayed = undefined; host.replaceChildren(); }

/** Host-only handoff. No caller-supplied name, serialized buffer id or scheme
 * object reference can resolve a local buffer through wb-open-view. */
export async function presentImageBuffer(ctx: ViewContext, buffer: EdwinBuffer, pos?: number, check?: () => void) {
  const { Ed } = window;
  const live = () => !buffer.shared && Ed.E.buffers.includes(buffer);
  if (!live()) throw new Error('This local Edwin buffer is no longer open.');
  const n = ++request, opened = ctx.open('image'), nav = viewNavigation, origin = document.activeElement;
  await opened;
  if (n !== request || ctx.signal.aborted || VIEW !== 'image' || nav !== viewNavigation) return;
  if (!live()) throw new Error('This local Edwin buffer was closed when its source view left.');
  check?.();
  const focus = document.activeElement === origin;
  if (frame?.buffer !== buffer) {
    dropFrame(); frame = Ed.makeFrame(host, { buffer, kind: 'card', fontSize: FR_FONT });
    presentationWindow = frame.sel;
  }
  displayed = buffer;
  hint.hidden = true;
  if (pos !== undefined) frame.setPoint(pos);
  if (focus && (document.activeElement === origin || document.activeElement === document.body)) frame.focus();
  return true;
}

export const imageView: BoardView = {
  id: 'image', title: 'Edwin reports', targets: [],
  mount(root, ctx) {
    pane = root; const controls = el('div', 'layout-tools');
    controls.setAttribute('role', 'group'); controls.setAttribute('aria-label', 'Edwin reports');
    for (const id of reportIds) {
      const name = `wb-image-${id}` as const, label = reports[id][0];
      ctx.commands.register(name, `Edwin reports: ${label}`, () => presentImageBuffer(ctx, reportBuffer(id)));
      controls.append(commandButton(label, name));
    }
    hint = el('p', 'muted', 'Choose a report from this tab’s Edwin image. For marks on a text buffer, run wb-image-marks in its frame.');
    host = el('div', 'image-reports-frame'); root.append(controls, hint, host);
  },
  show() { pane.hidden = false; },
  hide() { ++request; dropFrame(); hint.hidden = false; pane.hidden = true; },
  dispose() { this.hide(); pane.replaceChildren(); },
};
