import { SESS, TOMBS } from '../board/connection';
import { INFO } from '../board/rpc';
import { el, visibleControls } from '../core/dom';
import { FR } from '../core/state';
import { frViewFrame, frWatchMoves } from '../pages/edwin';
import { toast } from '../shell/chrome';
import { nativeConfirm } from '../shell/confirm';
import { keyEvent } from '../shell/host-keys';
import { viewCommands } from '../shell/view-commands';
import { viewNavigation } from '../views/switch';
import type { AcpBackend, AcpToolItem, AcpTranscript } from './agent';

const STALE = 'The agent session or review target changed. Request the review again.';
const MAX_TARGET = 8192;
const modalOpen = () => !!document.querySelector('dialog:modal');
let reviewSerial = 0;
// Quotes and escaped whitespace make a literal path distinguishable from a line
// suffix, a display escape, or another spelling that looks the same in HTML.
const quoted = (s: string) => '"' + visibleControls(s).replace(/["\u2028\u2029\p{Default_Ignorable_Code_Point}]| {2,}/gu,
  c => c === '"' ? '\\"' : c.startsWith(' ') ? '\\u0020'.repeat(c.length) : '\\u{' + c.codePointAt(0)!.toString(16).toUpperCase() + '}') + '"';

function capture(backend: AcpBackend, reader: AcpTranscript, tool?: Readonly<AcpToolItem>) {
  const { epoch, n: { id: sid }, processVersion, items, ws, sum } = backend;
  // The actual source comes from the socket hello (or the epoch-checked adopted
  // attachment), not the board card's name, parent, cwd, or a mesh observation.
  const attachment = backend.removalAttachment(), nav = viewNavigation, serial = reviewSerial;
  if (epoch === null || !attachment?.host || attachment.epoch !== epoch || !sum) return;
  const { host } = attachment, { cwd, alive } = sum;
  const same = (s?: SessionSummary | null) => s?.sid === sid && s.kind === 'acp' &&
    s.host === host && s.createdAt === epoch && s.cwd === cwd && s.alive === alive;
  const current = () => serial === reviewSerial && nav === viewNavigation && reader.mounted &&
    !backend.gone && !backend.missing && !backend.restarting &&
    backend.helloSeen && backend.replayed && backend.ws === ws && backend.items === items &&
    backend.epoch === epoch && backend.processVersion === processVersion && !TOMBS.has(`${sid} ${epoch}`) &&
    (!tool || tool.epoch === epoch && tool.process === processVersion && backend.byTool.get(tool.id) === tool) &&
    same(backend.sum) && same(SESS[sid]);
  if (!current()) return;
  return { cwd, host, label: `Session ${quoted(sid)} · host ${quoted(host)} · epoch ${epoch}`,
    live: () => alive && current() && backend.endEpoch() === epoch };
}

type Location = { path: string; line?: number; column?: number };
const positive = (v: JsonValue | undefined) => typeof v === 'number' && v > 0 && Number.isSafeInteger(v) ? v : undefined;
function* locations(value: JsonValue | undefined): Generator<Location> {
  if (!Array.isArray(value)) return;
  for (const raw of value) {
    const location = raw as JsonObject | null;
    if (typeof location?.path === 'string' && location.path) {
      yield { path: location.path, line: positive(location.line), column: positive(location.column) };
    }
  }
}
function pathLabel(path: string, line?: number, column?: number) {
  return quoted(path) + (line === undefined ? '' : ` · line ${line}`) + (column === undefined ? '' : ` · column ${column}`);
}
function absolutePath(raw: string, cwd: string | null): string | undefined {
  // The serving hub runs on POSIX. Anchor relative paths to its session cwd,
  // never notesDir, and pass an absolute literal to visit-id. No URI decoding,
  // tilde expansion, drive/UNC paths, or colon line suffixes.
  if (raw.length > MAX_TARGET || !raw.isWellFormed() || raw.includes('\0') || /^(?:\/\/|\\\\|[a-z]:[\\/]|[a-z][\w+.-]*:\/\/)/i.test(raw) || /(?:^|\/)\.{1,2}$|\/$/.test(raw)) return;
  if (!raw.startsWith('/') && (!cwd?.startsWith('/') || cwd.startsWith('//'))) return;
  const path = raw.startsWith('/') ? raw : `${cwd}/${raw}`, parts: string[] = [];
  for (const part of path.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') return; // the preceding component may be a symlink on the serving host
    parts.push(part);
  }
  return parts.length ? '/' + parts.join('/') : undefined;
}

function dialogFor(title: string, wide = false) {
  const dialog = el('dialog', 'tk-dialog ag-tool-review'), buttons = el('div', 'ex-btns');
  dialog.setAttribute('aria-label', title);
  if (wide) dialog.style.width = 'min(64rem, calc(100vw - 32px))';
  const dismiss = () => { dialog.close(); dialog.remove(); };
  const button = (label: string, action: () => void) => {
    const b = el('button', 'tb', label);
    b.type = 'button';
    b.onclick = e => { if (e.isTrusted && dialog.matches(':modal')) action(); };
    return b;
  };
  const close = button('Close', dismiss); close.autofocus = true; buttons.append(close);
  dialog.oncancel = e => { e.preventDefault(); dismiss(); };
  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  dialog.addEventListener('keydown', e => {
    if (e.repeat && (e.key === 'Enter' || e.key === ' ')) e.preventDefault();
  });
  const show = (...body: HTMLElement[]) => {
    dialog.append(el('h3', '', title), ...body, buttons); document.body.append(dialog); dialog.showModal();
  };
  return { dialog, button, buttons, dismiss, show };
}
function choose<T>(title: string, session: string, choices: readonly T[], label: (choice: T, i: number) => string, selected: (choice: T, i: number) => void) {
  if (modalOpen()) return;
  if (choices.length === 1) return selected(choices[0], 0);
  const picker = dialogFor(title), rows = el('div', 'tk-body');
  choices.forEach((value, i) => {
    const row = el('p');
    const b = picker.button(label(value, i), () => { picker.dismiss(); selected(value, i); });
    b.style.cssText = 'height:auto;min-height:28px;max-width:100%;text-align:left;white-space:normal;overflow-wrap:anywhere';
    row.append(b);
    rows.append(row);
  });
  picker.show(el('p', '', session), rows);
}

async function openFile(path: string, line: number | undefined, column: number | undefined, current: () => boolean) {
  const life = new AbortController(), { signal } = life, host = el('div', 'ag-reader');
  host.style.height = 'min(60vh, 37rem)';
  let confirmed: string | undefined, moved = false, dismiss: (() => void) | undefined;
  frWatchMoves(signal, map => {
    if (confirmed === undefined || map(confirmed) === confirmed) return;
    moved = true; // even a second rename back does not restore this approval
    if (dismiss) { dismiss(); toast(STALE); }
  });
  const guard = (id?: string) => {
    if (!current() || moved || id !== undefined && confirmed !== undefined && id !== confirmed) throw new Error(STALE);
    if (!FR.online) throw new Error('edwind is not connected');
    // A notes-relative name:… id is a named buffer, not a literal file id.
    if (id?.startsWith('name:')) throw new Error('edwind could not identify this file unambiguously');
    confirmed ??= id;
  };
  try {
    // Do the existing *non-creating* file visit and replica open offscreen. The
    // same guard runs between those await points; nothing stale acquires focus.
    const { frame, buffer } = await frViewFrame(host, { kind: 'file', path }, signal, { guard, allowReadOnly: true });
    guard(buffer.id);
    if (modalOpen()) { life.abort(); return; }
    let point = buffer.rope.lineStart(line ?? 1);
    if (column !== undefined) {
      const Ed = FR.Ed as EdwinApi & { posAtColumn(text: EdwinBuffer['rope'], start: number, column: number): number };
      point = Ed.posAtColumn(buffer.rope, point, column - 1);
    }
    const file = dialogFor('Tool file', true);
    dismiss = file.dismiss;
    file.dialog.addEventListener('close', () => life.abort(), { once: true });
    file.show(el('p', '', pathLabel(path, line, column)), host);
    frame.setPoint(point); frame.focus();
  } catch (e) {
    life.abort(); toast(current() ? e instanceof Error ? e.message : String(e) : STALE);
  }
}
function reviewFile(backend: AcpBackend, reader: AcpTranscript, tool: Readonly<AcpToolItem>) {
  const session = capture(backend, reader, tool);
  if (!session?.live()) return toast(STALE);
  if (session.host !== INFO?.host) return toast(`Tool files are on ${quoted(session.host)}, not this Workbench host.`);
  const listed = tool.locations, unique = new Map<string, Location & { absolute: string }>();
  for (const location of locations(listed)) {
    const absolute = absolutePath(location.path, session.cwd);
    if (!absolute) continue;
    const key = JSON.stringify([absolute, location.line, location.column]);
    if (!unique.has(key)) unique.set(key, { ...location, absolute });
  }
  if (!unique.size) return toast('There is no usable structured file location for this tool.');
  const context = `${session.label} · tool ${quoted(tool.id)} · journal #${tool.seq}`;
  const label = ({ path, absolute, line, column }: Location & { absolute: string }) =>
    pathLabel(absolute, line, column) + (path === absolute ? '' : ` · supplied as ${quoted(path)}`);
  const current = () => session.live() && session.host === INFO?.host && tool.locations === listed;
  choose('Choose a tool file', context, [...unique.values()], label, target => {
    if (!current()) return toast(STALE);
    nativeConfirm({ title: 'Open this tool file?', message: `${context} · file ${label(target)}`, confirm: 'Open file' },
      () => { if (current()) void openFile(target.absolute, target.line, target.column, current); else toast(STALE); });
  });
}

function reviewDiff(backend: AcpBackend, reader: AcpTranscript, tool: Readonly<AcpToolItem>) {
  const session = capture(backend, reader, tool), versions = tool.diffs;
  if (!session?.live()) return toast(STALE);
  if (!versions?.length) return toast('There is no supplied diff for this tool.');
  const context = `${session.label} · tool ${quoted(tool.id)}`;
  const label = ({ diff, seq }: NonNullable<AcpToolItem['diffs']>[number], i: number) => `Version ${i + 1} · journal #${seq} · ${quoted(diff.path as string)}`;
  const review = () => {
    if (!session.live()) return toast(STALE);
    choose('Choose a tool diff version', context, versions, label, (version, i) => {
      const current = () => session.live() && tool.diffs?.includes(version);
      if (!current()) return toast(STALE);
      const name = label(version, i), message = `${context} · ${name}`;
      nativeConfirm({ title: 'Review this tool diff?', message, confirm: 'Show diff' }, () => {
        if (!current()) return toast(STALE);
        const diff = dialogFor('Tool diff (read-only)', true), body = el('div', 'tk-body');
        const location = Array.from(locations(version.locations), l => pathLabel(l.path, l.line, l.column));
        if (location.length) body.append(el('p', '', 'Locations: ' + location.join(' · ')));
        const { oldText, newText } = version.diff;
        body.append(el('h4', '', 'Old text'), el('pre', 'ro-text', typeof oldText === 'string' ? oldText : '(no old text)'),
          el('h4', '', 'New text'), el('pre', 'ro-text', typeof newText === 'string' ? newText : '(no new text)'));
        if (versions.length > 1) diff.buttons.append(diff.button('Choose another version', () => { diff.dismiss(); review(); }));
        diff.show(el('p', '', message), body);
      });
    });
  };
  review();
}

function plainUrlAtPoint(reader: AcpTranscript) {
  const target = reader.journalTokenAtPoint(MAX_TARGET);
  if (!target) return;
  const { token, current } = target;
  if (!/^https?:\/\/[^/]/i.test(token) || /[<>"\\\u0000-\u0020\u007f-\u009f]/.test(token)) return;
  const url = URL.parse(token);
  if (!url || url.username || url.password) return;
  return { url, current };
}
function reviewLink(backend: AcpBackend, reader: AcpTranscript) {
  const target = plainUrlAtPoint(reader);
  if (!target) return toast('Place point on a plain HTTP or HTTPS URL in a transcript message.');
  const session = capture(backend, reader);
  if (!session?.live()) return toast(STALE);
  if (target.url.origin === location.origin) return toast('A transcript link cannot open a route on this Workbench.');
  const { url, current } = target;
  nativeConfirm({ title: 'Open this transcript link?', message: `${session.label} · destination ${quoted(url.href)}`, confirm: 'Open link' }, () => {
    if (!session.live() || !current()) return toast(STALE);
    window.open(url.href, '_blank', 'noopener,noreferrer');
  });
}

export function registerAcpToolReviewCommands(currentReader: () => AcpBackend | undefined) {
  for (const [command, key, description] of [
    ['wb-agent-transcript-review-location', 'C-c l', 'Review the tool file or plain HTTP(S) link at point'],
    ['wb-agent-transcript-review-diff', 'C-c d', 'Review the supplied versions of the tool diff at point'],
  ] as const) {
    viewCommands.register(command, description, () => {
      if (keyEvent()?.repeat || modalOpen()) return;
      const backend = currentReader(), reader = backend?.transcript;
      if (!backend || !reader) return;
      reviewSerial++;
      const tool = reader.toolAtPoint();
      if (command === 'wb-agent-transcript-review-diff') {
        if (tool) reviewDiff(backend, reader, tool); else toast('Place point on a tool to review its diff.');
      } else if (tool) reviewFile(backend, reader, tool);
      else reviewLink(backend, reader);
    }, undefined, () => !!FR.L && !!currentReader()?.transcript);
    viewCommands.bind('agent-transcript-mode', key, command);
  }
}
