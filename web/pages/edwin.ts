import { boardBrowserKey, boardScope, clearSaveTimer, dirty, SAVE, save, saveNow, saveT, unsavedWork } from '../board/persistence';
import { statusRender } from '../board/shell-tools';
import { cam, lastLod, scheduleBufAddr, showBufAddr } from '../canvas/camera';
import { activate } from '../canvas/cards';
import { scheduleLineInk } from '../canvas/ink';
import { stashed } from '../canvas/layout';
import { addNode, type AddNodeArg, jumpNode, viewCenterWorld } from '../canvas/nodes';
import { labelUnsaved } from '../canvas/shapes';
import { ACP_COMPOSERS, ACP_DRAFTS, ACP_READERS } from '../cards/agent';
import { agentDraftsUnsaved } from '../cards/agent-drafts';
import { registerAcpToolReviewCommands } from '../cards/agent-tool-review';
import type { AcpTranscript } from '../cards/agent-transcript';
import { blockCardsChanged, type HtmlBlock, htmlBlocks } from '../cards/artifact';
import { $, el, store, svgEl, uid } from '../core/dom';
import { activeId, clean, focusedBuf, FR, live, nodeList, S, setFocusedBuffer, today, VH, VW } from '../core/state';
import { toast } from '../core/toast';
import { appPath, appWsUrl } from '../core/urls';
import { relocate } from './address';
import { keptAsideWire } from './kept-aside';
import { findPage, focusEnd, freeSpot, openPage, scheduleCrossRefresh } from './links';
import { isOrgFile, orgLinkAt } from './org-note';
import { FOCUS } from '../places/focus';
import { boardLinkNames } from '../shell/chrome';
import { keymap, leaderKeyName, leaderTarget } from '../shell/host-keys';
import { frKeymaps } from '../shell/keymap';
import { failViewCommands, runCommand, viewCommands } from '../shell/view-commands';
import { meshBack } from '../views/agents';
import { edRetry } from '../views/editor';
import { fileView, followFile } from '../views/file-links';
import type { CheckedFile } from '../views/checked-file';
import { installImageReports } from '../views/image-reports';
import { noteByAddrPath, notesLoad } from '../views/navigator';
import { viewsUnsaved } from '../views/registry';
import { openView } from '../views/switch';
import { validBrainId, validMarkdownId, validOrgId } from '../views/targets';
import { advanceViewNavigation, VIEW, viewFocusIntent, viewNavigation } from '../views/visit';

// ------------------------------------------------------------------ Edwin frames (edwind spec §9, R8.16-R8.20, R13.7; DESIGN F-A27)
// With /api/info.edit true (wb-web has an editSocket) a page card is an Edwin frame on a shared buffer, the page's file
// under notesDir (n.buf). One runtime per tab: editing hosts supply it at /edwin/, with one WebSocket to /edit for
// all replicas (sync.js). Without editing, the supplied local runtime runs only board commands and pages use roMountPage.
// Frames are lazy (R9.4, R9.5): a frame exists only while its card is within the viewport plus a viewport of margin above the
// far-zoom line (or focused), at most FR_CAP per tab (least recently drawn unfocused first); otherwise the card shows the 12-line
// snapshot from the replica text (Q8). A replica off screen for FR_CLOSE_MS is closed. Pages without buf are migrated to notes/<slug>.md through the replica (R8.17, Q3).
/* A page card's live entry: its frame field holds an Edwin frame, never an iframe. */
export type FrPageLive = Omit<LiveEntry, 'frame'> & { frame?: EdwinFrame | null; missingFile?: boolean };
// A file's path is always visited literally; fileId ties an alternate spelling to a move notification.
export type TextRef = { kind: 'file'; path: string; fileId?: string } | { kind: 'page' | 'buffer' | 'scratch'; id: string };
/* One replica edit: [position, deleted text, inserted text]. */
export type FrOp = [number, string, string];
export const FR_CAP = 24, FR_FONT = 13, FR_CLOSE_MS = 5 * 60 * 1000, FR_HOLD_MS = 10000, FR_OFF_TEXT = 'Editing is off: edwind is not running';
// The runtime manifest lists scripts in order, then Scheme sources, relative to its asset root.
interface FrManifest { api: number; files: string[]; scm: string[] }
interface FrAssets { base: string; sources: Record<string, string>; files: string[] }
const FR_API = 1;
// Agent drafts never open a replica or a file: only a local runtime buffer, killed with its overlay.
export const frPromptAvailable = (): boolean => FR.on && FR.ready && FR.online && !FR.failed;
const currentAcpBuffer = () => FR.L!.call('current-buffer') as EdwinBuffer;
const ACP_NAVIGATION = [
  ['previous-turn', 'C-c p', 'Previous turn', '↑ Turn'],
  ['next-turn', 'C-c n', 'Next turn', '↓ Turn'],
  ['previous-tool', 'C-c [', 'Previous tool', '↑ Tool'],
  ['next-tool', 'C-c ]', 'Next tool', '↓ Tool'],
  ['follow', 'C-c f', 'Follow tail', 'Follow'],
] as const;
const ACP_NAVIGATION_WITH_FOLDS = [...ACP_NAVIGATION,
  ['fold', 'C-c TAB', 'Toggle fold at point', 'Fold'],
  ['fold-all', 'C-c a', 'Toggle all folds', 'Fold all'],
] as const;
const ACP_FOLD_DEFAULTS = [
  ['z a', 'toggle-fold', 'Toggle the fold at point', 'fold', undefined, 'evil-toggle-fold'],
  ['TAB', 'cycle-fold', 'Cycle the fold at point', 'fold', undefined, 'markdown-cycle'],
  ['z c', 'close-fold', 'Close the fold at point', 'fold', true, undefined],
  ['z o', 'open-fold', 'Open the fold at point', 'fold', false, 'evil-open-fold'],
  ['z O', 'open-fold-recursively', 'Open the fold at point recursively', 'fold', false, 'evil-open-fold-rec'],
  ['z M', 'close-all-folds', 'Close all folds', 'fold-all', true, undefined],
  ['z R', 'open-all-folds', 'Open all folds', 'fold-all', false, undefined],
] as const;
export type AcpNavigationAction = (typeof ACP_NAVIGATION_WITH_FOLDS)[number][0];
// Toolbar invocation selects this reader in Edwin for the duration of the command
// without moving DOM focus out of a composer. Only navigation accepts this context.
let navigationReader: AcpTranscript | undefined;

function currentAcpReader() {
  const b = ACP_READERS.get(currentAcpBuffer()), reader = b?.transcript;
  return reader?.mounted && reader.frame.root.contains(leaderTarget()) ? b : undefined;
}

export function registerAcpEditorCommands() {
  for (const [key, send] of [['C-c C-c', true], ['C-c C-k', false]] as const) {
    const name = send ? 'wb-agent-prompt-send' : 'wb-agent-prompt-back';
    viewCommands.register(name, send ? 'Send this edited agent prompt' : 'Keep this edited agent prompt unsent', () => {
      const b = ACP_DRAFTS.get(currentAcpBuffer()), editor = b?.editor;
      if (b && editor && !b.parked && !b.disposed) setTimeout(() => { if (b.editor === editor) b.finishPrompt(send); });
    }, undefined, () => !!FR.L && ACP_DRAFTS.has(currentAcpBuffer()));
    viewCommands.bind('agent-prompt-mode', key, name);
  }
  viewCommands.register('wb-agent-transcript-edit-prompt', 'Edit an unsent prompt for this agent', () => {
    const b = currentAcpReader();
    if (b) setTimeout(() => b.editPrompt());
  }, undefined, () => !!FR.L && !!currentAcpReader());
  viewCommands.bind('agent-transcript-mode', 'C-c C-e', 'wb-agent-transcript-edit-prompt');
  viewCommands.register('wb-agent-transcript-focus-request', 'Inspect the current agent request', () => currentAcpReader()?.focusRequest(),
    undefined, () => !!FR.L && !!currentAcpReader()?.canFocusRequest);
  viewCommands.bind('agent-transcript-mode', 'C-c r', 'wb-agent-transcript-focus-request');
  for (const [action, key, label] of ACP_NAVIGATION_WITH_FOLDS) {
    const name = `wb-agent-transcript-${action}` as const;
    viewCommands.register(name, label, () => {
      const reader = navigationReader ?? currentAcpReader()?.transcript;
      if (reader?.mounted) reader.navigate(action);
    },
      undefined, () => !!FR.L && !!currentAcpReader());
    viewCommands.bind('agent-transcript-mode', key, name);
  }
  for (const [action, key, label, copy] of [
    ['copy-turn', 'C-c y', 'Copy the turn at point', (reader: AcpTranscript) => reader.copyTurn()],
    ['copy-code', 'C-c b', 'Copy the fenced code block at point', (reader: AcpTranscript) => reader.copyCode()],
  ] as const) {
    const name = `wb-agent-transcript-${action}` as const;
    viewCommands.register(name, label, () => {
      const reader = currentAcpReader()?.transcript;
      if (reader) copy(reader);
    }, undefined, () => !!FR.L && !!currentAcpReader());
    viewCommands.bind('agent-transcript-mode', key, name);
  }
  viewCommands.register('wb-agent-transcript-recall', 'Recall the journal prompt at point as an unsent draft', () => {
    const b = currentAcpReader(), blocks = b?.transcript?.promptAtPoint();
    if (b && blocks) b.recallPrompt(blocks);
  }, undefined, () => !!FR.L && !!currentAcpReader());
  viewCommands.bind('agent-transcript-mode', 'C-c R', 'wb-agent-transcript-recall');
  registerAcpToolReviewCommands(currentAcpReader);
  for (const [, suffix, label, action, desired, native] of ACP_FOLD_DEFAULTS) {
    viewCommands.register(`wb-agent-transcript-${suffix}`, label, () => currentAcpReader()?.transcript?.navigate(action, desired, native),
      undefined, () => !!FR.L && !!currentAcpReader()?.transcript?.canFold);
  }
}

export function acpReaderActions(reader: AcpTranscript): HTMLElement {
  const bar = el('div', 'ex-btns ag-reader-actions');
  bar.setAttribute('role', 'group'); bar.setAttribute('aria-label', 'Transcript navigation');
  for (const [action, , label, short] of reader.canFold ? ACP_NAVIGATION_WITH_FOLDS : ACP_NAVIGATION) {
    const b = el('button', 'tb', short);
    b.type = 'button'; b.title = label; b.setAttribute('aria-label', label);
    b.onpointerdown = e => e.preventDefault();   // navigate without blurring a draft or summoning a keyboard
    b.onclick = () => {
      if (!reader.mounted) return;
      const prior = navigationReader;
      try {
        navigationReader = reader;
        FR.Ed!.withFrame(reader.frame, () => runCommand(`wb-agent-transcript-${action}`));
      } finally { navigationReader = prior; }
    };
    bar.append(b);
  }
  return bar;
}

function installAcpSearch(Ed: EdwinApi, L: EdwinLisp) {
  let active: { reader: AcpTranscript; origin: EdwinMarker } | undefined;
  const searching = new Ed.Keymap();
  Ed.defineKey(searching, 'C-s', L.intern('isearch-forward'));
  Ed.defineKey(searching, 'C-r', L.intern('isearch-backward'));
  const stateMaps = Ed.hooks.stateMaps;
  Ed.hooks.stateMaps = buffer => {
    const maps = stateMaps?.(buffer) ?? [];
    return Ed.E.isearch && active?.reader.buf === buffer ? [searching, ...maps] : maps;
  };
  L.D('%wb-transcript-search-start', '', 'Capture the focused transcript search origin.', () => {
    const reader = currentAcpReader()?.transcript;
    if (!reader || active) return false;
    active = { reader, origin: reader.buf.marker(reader.frame.point(), 'before') };
    return true;
  });
  L.D('%wb-transcript-search-finish', '', 'Release the transcript search origin.', () => {
    active?.origin.release();
    active = undefined;
    return false;
  });
  Ed.onFrameEvent(({ type, frame }) => {
    if (type !== 'blur' || !active || frame !== active.reader.frame) return;
    const { reader, origin } = active;
    // Edwin invalidates its input lease before dispatching blur, but cannot
    // restore point after that lease expires. Restore only this reader.
    if (frame.buffer === reader.buf && frame.root.isConnected && origin.buffer === reader.buf && origin.pos !== null)
      frame.setPoint(origin.pos);
  });
  // Keep the native isearch body in Edwin's cooperative Scheme thread. JS
  // around-advice would call it synchronously, outside its input lease.
  for (const [key, direction] of [['C-s', 'forward'], ['C-c s', 'backward']] as const) {
    const name = `wb-agent-transcript-search-${direction}`;
    L.evalText(`(define-command (${name})
      "Search ${direction} in the focused agent transcript."
      (when (%wb-transcript-search-start)
        (unwind-protect (isearch-${direction}) (%wb-transcript-search-finish))))
      (set-command-cooperative! '${name})
      (put '${name} 'input-at-origin #t)`);
    Ed.defineKey(keymap('agent-transcript-mode'), key, L.intern(name));
  }
}
export function installAcpEditorHooks(editing: boolean) {
  const Ed = FR.Ed!, L = FR.L!;
  installAcpSearch(Ed, L);
  for (const state of ['normal', 'motion']) {
    L.call('evil-define-key', [L.intern(state), L.intern('wb-agent-transcript-mode'), 'R', L.intern('wb-agent-transcript-recall')]);
  }
  if (Ed.setBufferFolds && Ed.getBufferFolds) {
    // Both native Evil states need the journal-aware commands, including on open items
    // that do not appear in the runtime’s disjoint list of closed ranges.
    for (const [key, suffix] of ACP_FOLD_DEFAULTS) {
      for (const state of ['normal', 'motion']) {
        L.call('evil-define-key', [L.intern(state), L.intern('wb-agent-transcript-mode'), key, L.intern(`wb-agent-transcript-${suffix}`)]);
      }
    }
  }
  for (const cmd of ['save-buffer', 'write-file']) L.call('advice-add', [L.intern(cmd), L.intern(':before'), () => {
    if (ACP_READERS.has(L.call('current-buffer') as EdwinBuffer)) throw new Error('Agent transcripts do not visit files');
    return false;
  }]);
  // Journal text supplies neither executable forms nor native link destinations.
  // Edwin loads its Markdown commands on first use, and a command can be advised only once it is there.
  const markdown = Ed.newFileBuffer(' *markdown*');
  markdown.mode = 'markdown-mode';
  Ed.turnOnVisitedMode(markdown);
  for (const cmd of ['eval-buffer', 'eval-region', 'eval-last-sexp', 'eval-print-last-sexp', 'eval-defun', 'babel-execute-src-block', 'babel-execute-buffer', 'markdown-ctrl-c-ctrl-c',
    'wiki-follow', 'markdown-follow-ref', 'second-brain-follow', ...(editing ? ['wb-org-open-at-point'] : [])]) {
    // The other commands are refused all the same; the error fails every check of the page.
    if (!L.get(cmd)) { console.error(`Edwin has no command ${cmd}, so agent transcripts do not refuse it.`); continue; }
    L.call('advice-add', [L.intern(cmd), L.intern(':before'), ([arg]: unknown[]) => {
      const target = cmd === 'eval-buffer' && arg ? L.call('get-buffer', [arg]) as EdwinBuffer | false : false;
      if (ACP_READERS.has(currentAcpBuffer()) || target && ACP_READERS.has(target)) L.signal('user-error', 'Agent transcript text is data.');
      return false;
    }]);
  }
  L.call('add-hook!', [L.intern('kill-buffer-hook'), () => {
    ACP_READERS.get(L.call('current-buffer') as EdwinBuffer)?.schedule();
    return false;
  }]);
  const post = Ed.hooks.postCommand;
  Ed.hooks.postCommand = (cmd, b, failed) => {
    post?.(cmd, b, failed);
    // An async editor command can straddle a journal paint and mistake it for its own edit.
    const reader = ACP_READERS.get(b);
    if (reader) {
      Ed.clearUndo(b);
      reader.transcript?.afterCommand(cmd, failed);
      if (reader.transcript?.frame.buffer !== b) reader.schedule();
    }
  };
}
// The device label identifies this browser profile; edwind assigns the writer on welcome.
function deviceId() { let d = store.get('wb-device'); if (!d) { d = uid('d'); store.set('wb-device', d); } return d; }
export const frSession = {
  get(k: string): string | null { try { return sessionStorage.getItem(k); } catch { return null; } },
  set(k: string, v: string): boolean { try { sessionStorage.setItem(k, v); return true; } catch { return false; } },
  del(k: string) { try { sessionStorage.removeItem(k); } catch {} },
};
let frRecoveryKey: string | null = null;
let frEpochCheckpoint: boolean | undefined;
function frLoadScript(src: string): Promise<void> {
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const script = document.createElement('script');
  script.src = src;
  script.async = false;  // classic scripts download in parallel and execute in manifest order
  script.onload = () => resolve();
  script.onerror = () => reject(new Error('could not load ' + src));
  document.head.append(script);
  return promise;
}
class FrameSocket extends WebSocket {
  readonly owner = appPath('/') === '/' ? location.origin : new URL('.', location.href).href;
  override send(data: Parameters<WebSocket['send']>[0]): void {
    // Edwin's open flag is cleared by onclose, after the native socket may have begun closing.
    // Its sync client catches send failures and replays unacknowledged edits after reconnect.
    if (this.readyState !== WebSocket.OPEN) throw new DOMException('Edwin socket is not open', 'InvalidStateError');
    super.send(data);
  }
}
async function frAssets(path: string): Promise<FrAssets> {
  const base = appPath(path);
  async function get(file: string) {
    const r = await fetch(base + file, { cache: 'no-cache' });
    if (!r.ok) throw new Error(`${base}${file}: HTTP ${r.status}`);
    return r;
  }
  const man = await (await get('manifest.json')).json() as FrManifest;
  if (man.api !== FR_API || !Array.isArray(man.files) || !Array.isArray(man.scm)) throw new Error(`${base}manifest.json: not a runtime of api ${FR_API} (api ${man.api})`);
  const sources: Record<string, string> = {};
  await Promise.all(man.scm.map(async f => { sources[f.slice(f.lastIndexOf('/') + 1)] = await (await get(f)).text(); }));
  return { base, sources, files: man.files };
}

function frRuntimeFailed(e: unknown) {
  FR.failed = e; frDownNow(); frOffRender();
  const message = FR.on ? 'Page editor runtime did not load' : 'Workbench command runtime did not load';
  console.warn(message, e); toast(`${message}: ${e instanceof Error ? e.message : e}`, 8000);
}

// The command loop is local. On an editing host bootServed also starts the replica client and later
// applies the daemon's user init to the same runtime; no part of command registration waits for /edit.
export function frBoot(): Promise<EdwinApi> {
  if (FR.booting) return FR.booting;
  FR.booting = (async () => {
    performance.mark('fr-boot-start');
    let runtime: FrAssets | undefined;
    if (FR.on) {
      try { runtime = await frAssets('/edwin/'); }
      catch (e) { frRuntimeFailed(e); }
    }
    const editing = runtime !== undefined;
    const { base, files, sources } = runtime ?? await frAssets('/vendor/edwin/');
    // Choose the image before installing any globals. A partial script load must not boot a second image.
    window.SCHEME_MODE = 'gen';
    await Promise.all(files.map(f => frLoadScript(base + f)));
    const Ed = FR.Ed = window.Ed, L = FR.L = window.L;
    // Board scratch buffers and agent drafts do not belong in the console's origin-wide recovery journal.
    window.EdHost.private = true;
    Ed.setLeaderKey(leaderKeyName());
    let commandError: unknown;
    const beforeUserInit = Ed.hooks.beforeUserInit;
    Ed.hooks.beforeUserInit = () => {
      try {
        beforeUserInit?.();
        if (editing) frLinkCommand();
        frKeymaps();
        installImageReports(Ed, L);
        installAcpEditorHooks(editing);
      } catch (e) { commandError = e; throw e; }
    };
    if (!editing) {
      const local = new Map<string, string>();
      window.EdHost.sources = sources;
      window.EdHost.storage = {
        get: key => local.get(key) ?? null,
        set: (key, value) => { local.set(key, value); return true; },
        remove: key => { local.delete(key); },
        keys: () => [...local.keys()],
      };
      L.D('%image-server?', '', 'This command runtime is not an Edwin image server.', () => false);
      Ed.boot({ served: true });
      if (commandError) throw commandError;
      return Ed;
    }
    Ed.hooks.openPage = name => frOpenPage(name);
    Ed.hooks.leaveFrame = f => frLeave(f);
    Ed.hooks.linkNames = boardLinkNames;
    Ed.onFrameEvent(frEvent);
    const applied = Ed.hooks.applied;   // sync.js's (local batches out, remote batches in): block cards follow every edit to a page's replica
    Ed.hooks.applied = (b, ops, origin) => {
      const r = applied?.(b, ops, origin);
      if (b.shared && origin === 'local') frEpochCheckpoint = undefined;
      if (origin === 'local') ACP_DRAFTS.get(b)?.schedule();
      frBufEdited(b, origin); return r;
    };
    const syncState = Ed.hooks.syncBufferState;
    Ed.hooks.syncBufferState = msg => {
      syncState?.(msg);
      if (msg.t === 'closed') frEpochCheckpoint = undefined;
      if (msg.buf && msg.t === 'ack') {
        const b = Ed.sync.buffers.get(msg.buf);
        if (b && frDraining.has(b)) frCloseUnused(b);
      }
    };
    Ed.sync.on('state', frStateChanged);
    Ed.sync.on('epoch', frEpoch);
    Ed.sync.on('display', frDisplay);
    Ed.sync.on('moved', ({ buf, to }) => {
      frMoved(buf, to, false);
      frFollowViewMove(Ed, buf, to);
    });
    keptAsideWire(Ed);
    const recoveryKey = frRecoveryKey = boardScope ? boardBrowserKey('edit-pending') : null;
    const recovery = recoveryKey && frSession.get(recoveryKey);
    let pending: unknown; if (recovery) try { pending = JSON.parse(recovery); } catch {}
    frSession.del('wb-edit-pending'); // A legacy record has no verifiable board identity.
    const booted = Ed.bootServed({ sources, transport: () => new FrameSocket(appWsUrl('/edit')), device: deviceId(), pending });
    booted.then(() => {
      if (recoveryKey && recovery) frSession.del(recoveryKey);
      frStateChanged(Ed.sync.state);
    }, e => { console.warn('edwin boot', e); });
    if (commandError) throw commandError;
    // bootServed starts sync before yielding. If it failed earlier, propagate that rejection.
    if (!Ed.sync.started) await booted;
    L.call('add-hook!', [L.intern('kill-buffer-hook'), frForgetScratch]);
    frWireWindows();
    frWireViewFrames(Ed);
    FR.ready = true; performance.mark('fr-boot-ready'); performance.measure('fr-boot', 'fr-boot-start', 'fr-boot-ready');
    frStateChanged(Ed.sync.state);
    frSchedule();
    return Ed;
  })();
  FR.booting.catch(e => { failViewCommands(e); frRuntimeFailed(e); });
  return FR.booting;
}

// The text has already been handed off to Workbench. Retire only the local
// presentation; a kill hook that edits it or adopts it as a file keeps it live.
export function frRetireDraftBuffer(buffer: EdwinBuffer, ver: number): void {
  const Ed = FR.Ed!, { name, mode } = buffer;
  const owns = () => !buffer.shared && !buffer.file && !buffer.brainNote &&
    buffer.name === name && buffer.mode === mode && buffer.ver === ver;
  if (Ed.retireOwnedBuffer) Ed.retireOwnedBuffer(buffer, owns);
  else if (owns() && Ed.E.buffers.includes(buffer)) FR.L!.call('kill-buffer', [buffer]);
}

// Wait for runtime boot and the first socket welcome before opening replicas.
function frWhenReady(): Promise<unknown> { if (FR.ready && FR.online) return Promise.resolve(); return new Promise(r => FR.waiters.push(r)); }
// edwind is known down: the first connection failed or it dropped, or the frame runtime did not load (frWhenReady
// then waits for good)
export const frDown = (): boolean => !!FR.failed || (FR.tried && !FR.online);
function frDownNow() { const d = [...FR.downers]; FR.downers.clear(); for (const r of d) r(); }
// P, or null as soon as edwind is known down: frWhenReady waits on.
export function frUnlessDown<T>(p: Promise<T>): Promise<T | null> {
  if (frDown()) return Promise.resolve(null);
  return new Promise((res, rej) => {
    const d = () => res(null); FR.downers.add(d);
    p.then(v => { FR.downers.delete(d); res(v); }, e => { FR.downers.delete(d); rej(e); });
  });
}
// Keep a missing-file notice even if edwind still has a replica, without discarding its edits.
function frOffSet(n: PageNode, L: FrPageLive) {
  const off = L.off; if (!off) return;
  const missing = L.missingFile || n.reopenExisting && L.buf?.meta.diskChanged === 'deleted';
  const text = missing ? `${n.buf}: file not found` : FR.failed ? 'Editing is off: the page editor runtime did not load' : FR_OFF_TEXT;
  if (off.textContent !== text) off.textContent = text;
  off.hidden = !missing && !FR.failed && (!FR.ready || FR.online);
}
function frOffRender() { for (const n of nodeList()) { const L = live[n.id]; if (L && n.kind === 'buffer') frOffSet(n, L as FrPageLive); } }
function frStateChanged(s: string) {
  FR.online = s === 'online';
  if (FR.state === 'connecting' && s !== 'connecting') FR.tried = true;   // the first connection was made, or failed
  FR.state = s;
  if (FR.online) { const w = FR.waiters.splice(0); for (const r of w) r(); edRetry(); }
  else if (FR.tried) frDownNow();
  frOffRender();
  for (const b of ACP_COMPOSERS.values()) { b.editorAvailability(); b.mountTranscript(); }
  document.body.classList.toggle('edit-off', FR.ready && !FR.online);
  statusRender();
}
const frUnsent = (): boolean => [...FR.Ed!.sync.buffers.values()].some(b => b.inflight || b.queue?.length);
function frCheckpoint(): boolean {
  if (!FR.ready) return true;
  const sync = FR.Ed!.sync, key = frRecoveryKey;
  // Without a board identity we can warn, but must not serialize a recoverable record.
  if (!key) return !frUnsent();
  const pending = sync.exportPending();
  // 0.9 exports the writer handoff together with the queues. Never split the two.
  if ((Array.isArray(pending) ? pending : pending.buffers).length) return frSession.set(key, JSON.stringify(pending));
  // If the user canceled an earlier unload and the daemon has since acknowledged its edits.
  frSession.del(key); return true;
}

// LEAVING: the program itself loads the page again.
export function frWarnBeforeUnload(leaving: boolean): boolean {
  const safe = frEpochCheckpoint ?? frCheckpoint();
  frEpochCheckpoint = undefined; // A canceled reload must check the live state next time.
  if (!safe) return true;
  // The checkpoint is this tab's own: a reload finds it, but closing the tab takes it along.
  if (!leaving && FR.ready && (!FR.online || frReloading) && frUnsent()) return true;
  for (const ref of frScratch.values()) {
    const b = ref.deref();
    if (b?.modified && !b.shared) return true;
  }
  return false;
}

// R7.19: Edwin stops consuming daemon messages after an epoch change. Checkpoint immediately;
// ordinary unload reuses it unless there was another local edit or a buffer was closed.
let frReloading = false;
function frEpoch() {
  frReloading = true;
  frEpochCheckpoint = frCheckpoint();
  const waits = viewsUnsaved() ? ' once the note or task you are writing is saved or closed'
    : agentDraftsUnsaved(true) ? ' once what you wrote to an agent is sent or removed: this browser cannot store it' : '';
  toast('The editor image changed: reloading' + waits, waits ? 8000 : undefined);
  saveNow();
  // The board is saved first, and a label, a note or a task that is open is finished: they would be lost, or the page
  // would ask. A conflict waits for the person's choice. Words for an agent come back, where the browser can store them.
  const reload = () => { if (unsavedWork() || labelUnsaved() || viewsUnsaved() || agentDraftsUnsaved(true)) { setTimeout(reload, 500); return; } frEpochCheckpoint ??= frCheckpoint(); SAVE.leaving = true; location.reload(); };
  setTimeout(reload, 600);
}
// Daemon display shows an existing buffer (often a read-only diagnostic),
// not a persistent canvas card.
function frDisplay({ buf }: { buf?: unknown }): boolean {
  if (typeof buf !== 'string') return false;
  void openView(fileView(), { kind: 'buffer', id: buf }).catch(() => {});
  return true;
}

// wiki-follow dispatches inline links to this primitive after lexing them.
// The Scheme command is loaded lazily; leave wiki titles, code and block
// references to Edwin rather than re-parsing the Markdown line here.
function frLinkCommand() {
  const L = FR.L!, Ed = FR.Ed!, nativeOpen = L.get('%markdown-open-link');
  const route = (target: string, buffer: EdwinBuffer, markdown: boolean) => {
    const nav = viewNavigation, origin = VIEW;
    const ref = /^(task|brain:markdown-id|brain|id):(.*)$/is.exec(target);
    if (ref) {
      const scheme = ref[1].toLowerCase(), id = ref[2];
      const kind = scheme === 'id' ? 'org-id' : scheme === 'brain:markdown-id' ? 'markdown-id' : 'brain';
      if (kind === 'org-id' && !validOrgId(id)) L.signal('user-error', 'Invalid Org identifier.');
      if (kind === 'markdown-id' && !validMarkdownId(id)) L.signal('user-error', 'Invalid Markdown identifier.');
      if (kind === 'brain' && !validBrainId(id)) L.signal('user-error',
        scheme === 'task' ? 'A task: link requires the full second-brain task ID.' : 'A brain: link requires the full second-brain record ID.');
      queueMicrotask(() => { if (nav === viewNavigation) void openView(scheme === 'task' ? 'tasks' : 'records', { kind, id }).catch(() => {}); });
      return true;
    }
    const file = frFileLink(target, buffer, markdown);
    if (!file) return false;
    queueMicrotask(() => { if (nav === viewNavigation) void followFile(file.path, file.line, origin); });
    return true;
  };
  L.D('%markdown-open-link', 'target', 'Open a Markdown link; Workbench opens record, task and file targets.', ([target]) =>
    typeof target === 'string' && Ed.E.frame && route(target.trim(), Ed.E.frame.buffer, true)
      ? false : L.apply(nativeOpen, [target]));

  L.CMD('wb-org-open-at-point', '', '', 'Follow a Workbench link in an Org text file.', () => {
    const frame = Ed.E.frame;
    const target = frame && isOrgFile(frame.buffer) && orgLinkAt(frame.buffer, frame.point())?.trim();
    if (!target || !frame) return L.signal('user-error', 'No Org link at point.');
    if (route(target, frame.buffer, false)) return false;
    if (/^https?:\/\//i.test(target)) return L.apply(nativeOpen, [target]);
    return L.signal('user-error', 'Not a Workbench record, task, file or web link.');
  });
}

function frFileLink(raw: string, from?: EdwinBuffer, markdown = false) {
  const explicit = raw.startsWith('file:');
  const [, name, search, numeric] = /^(.*?)(?:::(.*)|(?:#L|:)(\d+))?$/.exec(explicit ? raw.slice(5) : raw)!;
  if (!name || (!explicit && /^[a-z][\w+.-]*:/i.test(name))) return null;
  // A Markdown fragment other than #L<number> belongs to Edwin's heading navigation.
  if (markdown && name.includes('#')) return null;
  if (!explicit && !markdown && !/^(?:~?\/|\.\.?\/)|\.[a-z][a-z\d]{0,11}$/i.test(name)) return null;
  const line = numeric || (search && /^\d+$/.test(search) ? search : undefined);
  let path = name;
  if (path.startsWith('//')) {
    const url = URL.parse('file:' + path);
    if (!url || url.host) return FR.L!.signal('user-error', 'Only local file links can be opened');
    path = decodeURIComponent(url.pathname);
  } else if (markdown && path.includes('%')) {
    path = decodeURIComponent(path);
  }
  // Do not turn a Browser files or Device visit into a daemon path. Edwin
  // resolves these stores in the context of the source buffer.
  if (markdown && !explicit && FR.Ed!.browserFilePath(path, from) !== null) return null;
  if (!/^(\/|~\/)/.test(path)) {
    if (from?.brainNote) return FR.L!.signal('user-error', 'A second-brain note has no directory for relative file links');
    if (from?.shared && !from.id.startsWith('name:')) path = from.id.slice(0, from.id.lastIndexOf('/') + 1) + path;
  }
  // visit-id takes canonical components. Resolve dot segments without
  // converting notes-relative ids to absolute paths (edwind confines them).
  const absolute = path.startsWith('/'), segments: string[] = [];
  for (const part of path.split('/')) {
    if (!part || part === '.') continue;
    if (part !== '..') segments.push(part);
    else if (!segments.length || segments.at(-1) === '~') return FR.L!.signal('user-error', 'File link goes above its root');
    else segments.pop();
  }
  return { path: (absolute ? '/' : '') + segments.join('/'), line: line === undefined ? undefined : +line };
}

// Wiki titles can name board pages or a file in the notes index. Keep board
// page navigation and creation separate from browsing an actual file.
function frOpenPage(name: string): boolean {
  const f = FR.Ed!.E.frame, from = f && FR.byFrame.has(f) ? S.nodes[FR.byFrame.get(f)!] : null;
  const page = findPage(name);
  if (VIEW === 'editor-layout' && page) { void openView(VIEW, { kind: 'page', id: page.id }).catch(() => {}); return true; }
  if (page || nodeList().some(n => n.name.toLowerCase() === name.trim().toLowerCase())) return !!openPage(name, from);
  const origin = VIEW, nav = viewNavigation, buffer = f?.buffer;
  const stillHere = () => nav === viewNavigation && FR.Ed?.E.frame === f && f?.buffer === buffer && !!f?.root.isConnected;
  const file = frFileLink(name, f?.buffer);
  if (file) queueMicrotask(() => { if (stillHere()) void followFile(file.path, file.line, origin); });
  else void notesLoad().then(() => {
    if (!stillHere()) return;
    const note = noteByAddrPath(name.trim());
    if (note) void followFile(note.path, note.line, origin);
    else openPage(name, from);
  });
  return true;
}
// Scroll inside a window has no event of its own: the ink and anchor overlays follow the wheel (keys reach them through the point event).
function frWireWindows() {
  const Ed = FR.Ed!, prev = Ed.hooks.wireWindow;
  Ed.hooks.wireWindow = w => { if (prev) prev(w); w.view.addEventListener('wheel', () => { const f = Ed.E.frames.find(x => Ed.leaves(x.wroot).includes(w)); const id = f && FR.byFrame.get(f); if (id) requestAnimationFrame(() => frOverlays(id)); }, { passive: true }); };
}
// Frame events (Ed.onFrameEvent): the card's title line, snapshot, ink and anchor overlays, status address, LRU.
function frEvent({ type, frame, buffer }: EdwinFrameEvent) {
  if (!frame) return;
  frViewObservers.get(frame)?.notify();
  const id = FR.byFrame.get(frame); if (!id) return;
  const n = S.nodes[id] as PageNode | undefined, L = live[id]; if (!n || !L) return;
  if (type === 'focus') { setFocusedBuffer(id); FR.lastSeen.set(id, performance.now()); if (activeId !== id) activate(id); showBufAddr(n); }
  else if (type === 'edited') { FR.lastSeen.set(id, performance.now()); frSnapSoon(n); scheduleCrossRefresh(); frOverlays(id); if (buffer && buffer.shared) frForgetLocalAnchors(buffer); }
  else if (type === 'point') { FR.lastSeen.set(id, performance.now()); if (focusedBuf === id) scheduleBufAddr(n); frOverlays(id); }
  else if (type === 'status') { if (n.reopenExisting) frOffSet(n, L as FrPageLive); frOverlays(id); }
}
// An edit to replica B, from any origin: the block cards of the page it belongs to reload (F-A25). The page's cached
// snapshot (snap) is written by the tab that made the edit; an edit from another tab ('remote') reaches this tab's
// board with that tab's save, so writing it here too would only race the two saves. Disk, server and agent edits have
// no tab: every tab writes, and nothingToLose() settles the race.
function frBufEdited(b: EdwinBuffer, origin: string) {
  if (!b.shared) return;
  const nodes = nodeList();
  for (const n of nodes) if (n.kind === 'buffer' && (n.buf === b.id || live[n.id]?.buf === b)) {
    const id = n.id;
    if (origin !== 'remote') FR.snapMine.add(id);
    frSnapSoon(n); scheduleCrossRefresh();
    blockCardsChanged(n);
  }
}
// ---- the page card (mountBuffer in frames mode)
export function frMountPage(n: PageNode, L: LiveEntry) {
  L.host = el('div', 'fr-host'); L.snap = el('pre', 'fr-snap'); L.off = el('div', 'fr-off'); frOffSet(n, L as FrPageLive); L.chips = el('div', 'fr-anchors');
  L.body!.append(L.host, L.snap, L.off, L.chips);
  L.backlinks = el('div', 'backlinks'); L.body!.append(L.backlinks);
  L.inkLines = svgEl('svg', { class: 'ink-lines' }); L.body!.append(L.inkLines);
  L.frame = null; L.buf = null;
  frSnapRefresh(n);
  if (!n.buf) frAdopt(n); else frSchedule();
}
export function frUnmount(id: string) {
  const n = S.nodes[id]; if (n?.kind === 'buffer') frDetachPage(n);
}
// Board adoption keeps the card's DOM but its previous binding (including an
// open in flight) no longer belongs to it.
export function frRebindPage(n: PageNode) {
  frDetachPage(n);
  live[n.id]?.el?.classList.remove('fr-error');
  frSnapRefresh(n);
  if (n.buf) frSchedule(); else void frAdopt(n);
}
function frDetachPage(n: PageNode) {
  const id = n.id, L = live[id] as FrPageLive | undefined;
  const hold = FR.hold.get(id);
  if (hold) { FR.hold.delete(id); hold.done(false); }
  clearTimeout(FR.snapT.get(id));
  FR.snapT.delete(id); FR.snapMine.delete(id); delete FR.anchorCache[id];
  FR.lastSeen.delete(id); FR.offAt.delete(id);
  if (!L) return;
  const b = L.buf;
  L.open = null; L.buf = null;
  L.missingFile = false; frOffSet(n, L);
  frDrop(n);
  if (b) frCloseUnused(b);
}
export const frBufOf: (n: BoardNode) => EdwinBuffer | null = n => {
  const b = live[n.id]?.buf || (n.kind === 'buffer' && n.buf ? FR.Ed?.sync.buffers.get(frBufNow(n.buf)) : null);
  return b && b.shared && b.sver >= 0 ? b : null;
};
// The replica of N, opened if needed. Only an unbound page goes through migration.
export async function frWhenBuf(n: BoardNode): Promise<EdwinBuffer | null> {
  if (!FR.on || n.kind !== 'buffer') return null;
  if (!n.buf) await frAdopt(n);
  const id = n.buf; if (!id) return null;
  await frWhenReady();
  if (S.nodes[n.id] !== n || !n.buf || frBufNow(n.buf) !== frBufNow(id)) return null;
  const b = live[n.id]?.buf;
  if (b?.shared && b.sver >= 0) return b;
  return frOpen(n);
}
// open{create} of notes/<x>.md fails with no_buffer while notes/ does not exist (edwind's paths.realPath needs the parent):
// notes-append with an empty text makes the directory and the buffer, then the open proceeds.
async function frOpenCreate(id: string, owns?: () => boolean): Promise<EdwinBuffer> {
  const Ed = FR.Ed!;
  try { return await Ed.sync.open(id, { create: true }); }
  catch (e) {
    if (e?.code !== 'no_buffer' || id.startsWith('/') || id.startsWith('~') || (owns && !owns())) throw e;
    const r = await Ed.sync.call({ cmd: 'notes-append', args: [{ path: id, text: '' }], ctx: {} });
    if (owns && !owns()) throw e;
    if (r.error) throw Object.assign(new Error(r.error.report || r.error.condition), { code: r.error.condition });
    return Ed.sync.open(id, { create: true });
  }
}
function frOpen(n: PageNode): Promise<EdwinBuffer | null> {
  const L = live[n.id] as FrPageLive | undefined; if (!L || !n.buf || !FR.ready) return Promise.resolve(null);
  if (L.open) return L.open;
  const id = frBufNow(n.buf);
  const owns = () => live[n.id] === L && L.open === opening && !!n.buf && frBufNow(id) === frBufNow(n.buf);
  const loading = n.reopenExisting ? FR.Ed!.sync.open(id) : frOpenCreate(id, owns);
  const opening: Promise<EdwinBuffer | null> = loading.then(b => {
    if (!owns()) { frCloseUnused(b); return null; }
    L.open = null;
    L.buf = b; L.missingFile = false; L.el!.classList.remove('fr-error'); frOffSet(n, L);
    if (L.frame && L.frame.buffer !== b) frDrop(n);   // made on the early replica, which edwind's moved replaced with one this tab held
    frSnapRefresh(n); scheduleCrossRefresh(); frSchedule();
    return b;
  }, e => {
    if (!owns()) return null;
    L.open = null; L.buf = null;
    if (L.frame) frDrop(n);
    L.missingFile = !!n.reopenExisting && e?.code === 'no_buffer';
    frOffSet(n, L);
    if (L.missingFile) { frSnapRefresh(n); return null; }
    L.el!.classList.add('fr-error'); L.snap!.textContent = `${n.buf}: ${e?.message || e}`; console.warn('edwin open', n.buf, e);
    return null;
  });
  const early = FR.Ed!.sync.buffers.get(id); if (early) L.buf = early;   // the replica object exists before its snapshot: the frame can be made on it
  return L.open = opening;
}

type ViewMarkers = { point: EdwinMarker; start: EdwinMarker };
const frParkedViewPositions = new WeakMap<EdwinBuffer, Map<FrParkedViewPosition, ViewMarkers>>();

// The replica owns the markers; a parked tab must not keep the replica alive.
export class FrParkedViewPosition {
  private markers?: WeakRef<ViewMarkers>;
  private lastPoint: number;
  private lastStart: number;
  constructor(frame: EdwinFrame) {
    const b = frame.buffer;
    this.lastPoint = frame.point(); this.lastStart = frame.sel.start;
    const markers = { point: b.marker(this.lastPoint, 'after'), start: b.marker(this.lastStart, 'after') };
    let parked = frParkedViewPositions.get(b);
    if (!parked) frParkedViewPositions.set(b, parked = new Map());
    parked.set(this, markers);
    this.markers = new WeakRef(markers);
  }
  get pos() { this.lastPoint = this.markers?.deref()?.point.pos ?? this.lastPoint; return this.lastPoint; }
  get start() { this.lastStart = this.markers?.deref()?.start.pos ?? this.lastStart; return this.lastStart; }
  release() {
    const markers = this.markers?.deref();
    this.markers = undefined;
    if (!markers) return;
    const { point, start } = markers;
    this.lastPoint = point.pos ?? this.lastPoint;
    this.lastStart = start.pos ?? this.lastStart;
    if (point.buffer) frParkedViewPositions.get(point.buffer)?.delete(this);
    point.release(); start.release();
  }
}

// Views pin the canonical id before awaiting an open (including a late rename). Cards pin their
// live entry's buffer. Only the last release closes the subscription, after any local edits drain.
const frViewPins = new Set<{ id: string } | { buffer: EdwinBuffer }>(), frDraining = new WeakSet<EdwinBuffer>();
function frPinned(id: string, buffer?: EdwinBuffer) {
  for (const pin of frViewPins) if ('buffer' in pin ? pin.buffer === buffer : pin.id === id) return true;
  return false;
}
export function frPinBuffer(buffer: EdwinBuffer) {
  const pin = { buffer }; frViewPins.add(pin);
  return () => { frViewPins.delete(pin); frCloseUnused(buffer); };
}
export function frCloseUnused(b: EdwinBuffer) {
  if (!b.shared || FR.claimed.has(b.id) || frHeld(b.id) || frPinned(b.id, b)) return;
  for (const id in live) {
    const L = live[id];
    if (L.buf === b) return;
    // A card can be between the failed first open and its retry, without an early replica.
    if (L.open) {
      const n = S.nodes[id];
      if (n?.kind === 'buffer' && n.buf && frBufNow(n.buf) === b.id) return;
    }
  }
  const Ed = FR.Ed!;
  if (Ed.sync.buffers.get(b.id) !== b) return;
  if (Ed.E.frames.some(f => Ed.leaves(f.wroot).some(w => w.buffer === b))) return;
  if (b.inflight || b.queue?.length) { frDraining.add(b); return; }
  frDraining.delete(b);
  for (const n of nodeList()) if (n.kind === 'buffer' && n.buf === b.id && FR.snapMine.has(n.id)) frCacheSnap(n);
  const parked = frParkedViewPositions.get(b);
  if (parked) for (const pos of parked.keys()) pos.release();
  Ed.sync.close(b);
}
function frReleaseCard(id: string, L: LiveEntry) {
  const b = L.buf; if (!b) return;
  if (b.meta?.anchors) FR.anchorCache[id] = b.meta.anchors.map(a => ({ ...a }));
  L.buf = null;
  frCloseUnused(b);
}
// ---- lazy frames (R9.4, R9.5)
let frTimer = 0;
export function frSchedule() { if (!FR.on || frTimer) return; frTimer = requestAnimationFrame(() => { frTimer = 0; frUpdate(); }); }
export function frUpdate() {
  if (!FR.ready || !S) return;
  const c = cam(), z = c.z, vw = VW() / z, vh = VH() / z;
  const x0 = c.x - vw, y0 = c.y - vh, x1 = c.x + 2 * vw, y1 = c.y + 2 * vh, now = performance.now();
  const want: { n: PageNode; L: FrPageLive; focused: boolean }[] = [], held = new Set<string>();   // pages a live block card shows: their replicas stay open (F-A25)
  for (const m of nodeList()) if ((m as ArtifactNode).block && live[m.id]?.frame) held.add((m as ArtifactNode).block!.page);
  for (const n of nodeList()) {
    if (n.kind !== 'buffer') continue;
    const L = live[n.id] as FrPageLive | undefined; if (!L?.host) continue;
    if (!n.buf) continue;
    const vis = held.has(n.id) || (!stashed(n) && n.x < x1 && n.x + n.w > x0 && n.y < y1 && n.y + n.h > y0);
    const focused = FOCUS.cur === n.id || !!L.frame?.focused;
    if (focused || (vis && !lastLod)) want.push({ n, L, focused });   // frames live while the cards are not far-zoom snapshots (R2)
    else if (L.frame) frDrop(n);
    if (vis || focused) { FR.offAt.delete(n.id); if (!L.buf && !L.open && !L.missingFile && FR.online) frOpen(n); }
    else if (!FR.offAt.has(n.id)) FR.offAt.set(n.id, now);
    else if (L.buf && !L.open && now - FR.offAt.get(n.id)! > FR_CLOSE_MS) frReleaseCard(n.id, L);
  }
  if (want.length > FR_CAP) {
    want.sort((a, b) => ((b.focused as unknown as number) - (a.focused as unknown as number)) || ((FR.lastSeen.get(b.n.id) || 0) - (FR.lastSeen.get(a.n.id) || 0)));
    for (const w of want.splice(FR_CAP)) if (w.L.frame) frDrop(w.n);
  }
  for (const w of want) if (!w.L.frame && w.L.buf) frMake(w.n);
}
// Frame creation is measured (§16.5: under 16 ms median for a 2 KB page) and exposed as window.__perf.frame.
function frMake(n: PageNode): EdwinFrame | null {
  const L = live[n.id] as FrPageLive | undefined; if (!L || L.frame || !L.buf || !FR.ready || frHeld(L.buf.id)) return null;
  const t0 = performance.now(); performance.mark('fr-frame-start');
  const f = FR.Ed!.makeFrame(L.host!, { buffer: L.buf, kind: 'card', fontSize: FR_FONT });
  performance.mark('fr-frame-end'); performance.measure('fr-frame', 'fr-frame-start', 'fr-frame-end');
  FR.perf.push(performance.now() - t0); if (FR.perf.length > 500) FR.perf.shift();
  L.frame = f; FR.byFrame.set(f, n.id); L.el!.classList.add('fr-live');
  if (!FR.lastSeen.has(n.id)) FR.lastSeen.set(n.id, performance.now());
  requestAnimationFrame(() => frOverlays(n.id));
  return f;
}
function frDrop(n: PageNode) {
  const L = live[n.id] as FrPageLive | undefined; if (!L?.frame) return;
  FR.byFrame.delete(L.frame); L.frame.destroy(); L.frame = null; L.el!.classList.remove('fr-live');
  L.chips!.replaceChildren(); L.inkLines?.replaceChildren();
  frSnapRefresh(n);
}
// A frame for N now (Enter on the card, a jump): the replica and the frame are made whatever the viewport says,
// then the frame takes the keyboard; frUpdate keeps a focused frame.
export function frFocus(n: PageNode, then?: (f: EdwinFrame, b: EdwinBuffer) => void) {
  const L = live[n.id] as FrPageLive | undefined;
  if (VIEW !== 'canvas' || !L?.host) return;
  const nav = advanceViewNavigation(), intent = viewFocusIntent;
  const go = (b: EdwinBuffer) => {
    if (nav !== viewNavigation || intent !== viewFocusIntent || VIEW !== 'canvas' || live[n.id] !== L || L.buf !== b) return;
    if (L.frame && L.frame.buffer !== b) frDrop(n);
    const frame = L.frame || frMake(n);
    if (!frame) return;
    FR.lastSeen.set(n.id, performance.now()); activate(n.id); frame.focus();
    then?.(frame, b);
  };
  if (L.buf?.shared && L.buf.sver >= 0 && !FR.hold.has(n.id)) go(L.buf);
  else void frWhenWritable(n).then(b => { if (b) go(b); });
}
function frJumpFocus(n: PageNode, then?: (f: EdwinFrame, b: EdwinBuffer) => void) {
  const intent = viewFocusIntent;
  jumpNode(n, 1, () => { if (nav === viewNavigation && intent === viewFocusIntent) frFocus(n, then); });
  const nav = viewNavigation;
}
// Leader then Esc, or (leave-frame): the keyboard goes back to the board and the card stays selected (R9.6).
export function frLeave(f: EdwinFrame | null | undefined) {
  const frame = f && f.root ? f : null;
  const id = frame ? FR.byFrame.get(frame) : null;
  if (frame) frame.blur();
  if (document.activeElement && document.activeElement !== document.body) (document.activeElement as HTMLElement).blur();
  if (VIEW === 'agents' && frame?.root.matches('.ag-reader')) { meshBack(); return; }
  if (id && live[id]) activate(id);
}
// ---- snapshots (Q8: the raw first 12 lines) and the node's cached head for a replica that is not open yet (R9.6)
export function frSnapText(n: PageNode): string { const b = frBufOf(n); const t = b ? b.text : n.snap != null ? n.snap : n.text || ''; return t.split('\n').slice(0, 12).join('\n'); }
export function frSnapRefresh(n: PageNode) { const L = live[n.id]; if (!L?.snap) return; const t = frSnapText(n); if (L.snap.textContent !== t) L.snap.textContent = t; if (L.lod) $('pre', L.lod)!.textContent = t; }
function frCacheSnap(n: PageNode) {
  if (n.buf && FR.snapMine.delete(n.id)) { const t = frSnapText(n); if (n.snap !== t) { n.snap = t; dirty(); } }
}
function frSnapSoon(n: PageNode) {
  if (FR.snapT.has(n.id)) return;
  FR.snapT.set(n.id, setTimeout(() => { FR.snapT.delete(n.id); if (S.nodes[n.id] !== n) return; frCacheSnap(n); frSnapRefresh(n); }, 1500));
}
// ---- anchors (R9.12): server markers from meta.anchors; a closed replica's last known set is kept per card
export function frAnchors(n: PageNode): PageAnchor[] {
  const b = frBufOf(n); const out = b ? (b.meta.anchors as PageAnchor[]).slice() : (FR.anchorCache[n.id] || []).slice();
  for (const [aid, a] of Object.entries(FR.localAnchors)) if (a.buf === n.buf && !out.some(x => x.id === aid)) out.push({ id: aid, pos: a.mark?.pos ?? a.pos, label: a.label });
  return out;
}
function frForgetLocalAnchor(aid: string) { FR.localAnchors[aid]?.mark?.release(); delete FR.localAnchors[aid]; }
function frForgetLocalAnchors(b: EdwinBuffer) { for (const [aid, a] of Object.entries(FR.localAnchors)) if (a.buf === b.id && (b.meta.anchors as PageAnchor[]).some(x => x.id === aid)) frForgetLocalAnchor(aid); }
// A shared anchor at POS of N's page: known locally at once (ink and ref cards draw from it), confirmed by meta.
// KEPT: called once edwind has it; without it when edwind does not keep it, or goes away before it does.
export function frAnchorAdd(n: PageNode, pos: number, label: string | null, id?: string, kept?: () => void): string {
  const aid = id || uid('a');
  const a = FR.localAnchors[aid] = { buf: n.buf!, pos, label: label || undefined, mark: frBufOf(n)?.marker(pos, 'after') };
  const asked = frAnchorKeep(n, aid);
  (kept ? frUnlessDown(asked) : asked).then(ok => {
    if (kept && !ok) throw new Error('edwind is not connected');
    const now = S.nodes[n.id] as PageNode | undefined;   // another device can have given the card another file meanwhile
    if (kept && now && frBufNow(now.buf || '') !== frBufNow(a.buf)) throw new Error('the card shows another file now');
    kept?.(); frOverlays(n.id);
  })
    .catch(e => { frForgetLocalAnchor(aid); toast((kept ? 'The ink stays on the card, not on its line: ' : 'Anchor not set: ') + (e?.message || e)); });
  frOverlays(n.id);
  return aid;
}
// edwind takes an anchor's place as one in the text it has, so it is told once it has every word of this tab.
async function frAnchorKeep(n: PageNode, aid: string): Promise<boolean> {
  const a = FR.localAnchors[aid], b = await frWhenBuf(n); if (!b) return false;
  const wanted = () => FR.localAnchors[aid] === a && frBufOf(n) === b;
  while (wanted() && (b.inflight || b.queue?.length)) await new Promise(r => setTimeout(r, 200));
  if (!wanted()) return false;
  await FR.Ed!.sync.anchorAdd(a.buf, a.mark?.pos ?? a.pos, a.label ?? null, aid);
  return true;
}
// Labelled anchors as chips at the right of their line, and the ink lines, placed from the frame's line geometry.
function frOverlays(id: string) {
  const n = S.nodes[id] as PageNode | undefined, L = live[id] as FrPageLive | undefined; if (!n || !L?.chips) return;
  if (!L.frame) { L.chips.replaceChildren(); return; }
  const chips = [];
  for (const a of frAnchors(n)) {
    if (!a.label) continue;
    const top = L.frame.lineTop(a.pos); if (top == null) continue;
    const s = el('span', 'anchor-chip', '⚓' + a.label); s.style.top = top + 'px'; chips.push(s);
  }
  // The tear-out button of every html fence (F-A25), on the fence line
  const b = L.buf;
  if (b) {
    if (!L._blocks || L._blocks.ver !== b.ver) L._blocks = { ver: b.ver, blocks: htmlBlocks(b.text) };
    for (const blk of L._blocks.blocks as HtmlBlock[]) {
      const top = L.frame.lineTop(blk.head); if (top == null) continue;
      const s = el('span', 'fr-tear', '⇱ card'); s.title = 'Tear this block out onto the canvas as a live card'; s.style.top = top + 'px';
      s.addEventListener('mousedown', (e: MouseEvent) => {
        e.preventDefault(); e.stopPropagation();
        runCommand('wb-page-tear-out', JSON.stringify([n.id, blk.head]));
      });
      chips.push(s);
    }
  }
  L.chips.replaceChildren(...chips);
  scheduleLineInk(id);
  // The runtime runs its overlay pass (the resolved text of a ((reference)), markdown.js) only for the selected frame.
  // Other live frames get the same pass here, after their lines are drawn (two animation frames), unless a completion
  // popup is open: that pass also places the popup and must only run for the frame that owns it.
  const Ed = FR.Ed;
  if (Ed && Ed.hooks.renderOverlay && Ed.withFrame && Ed.E.frame !== L.frame && !Ed.E.corfu && !L.overlayQueued) {
    L.overlayQueued = true;
    requestAnimationFrame(() => requestAnimationFrame(() => {
      L.overlayQueued = false;
      if (!L.frame || Ed.E.frame === L.frame || Ed.E.corfu) return;
      try { Ed.withFrame(L.frame, () => Ed.hooks.renderOverlay!()); } catch (e) { /* the overlay is cosmetic */ }
    }));
  }
}
// ---- edits through the replica: one batch, one undo group of this frame (R13.7; the server tags the origin)
export function frEdit(b: EdwinBuffer | null, ops: FrOp[]): boolean {
  const Ed = FR.Ed!; if (!b || !b.shared || b.sver < 0) return false;
  if (frHeld(b.id)) return false;   // migrated, the board with its buf not saved yet
  ops = ops.filter(([, del, ins]) => (del && del.length) || (ins && ins.length)); if (!ops.length) return true;
  // Start and finish a distinct ordinary shared group. Supplying pendingUndo
  // would mark this as history replay instead of recording a new undo node.
  const replica = b.sync!;
  replica.g = undefined;
  try { Ed.applyOps(b, ops, 'local'); } finally { replica.g = undefined; }
  return true;
}
export const frReplaceAll = (b: EdwinBuffer, text: string): boolean => frEdit(b, [[0, b.text, text]]);
export const frAppend = (b: EdwinBuffer, text: string): boolean => { const t = b.text; return frEdit(b, [[t.length, '', (t.length && !t.endsWith('\n') ? '\n' : '') + text]]); };
// ---- migration (R8.16-R8.19, Q3): a page node without buf gets its text written to notes/<slug>.md through the replica
const frSlug: (name: string) => string = name => String(name || '').toLowerCase().trim().replace(/\s+/g, '-').replace(/[^a-z0-9._-]/g, '').replace(/^[.-]+|[.-]+$/g, '').replace(/-{2,}/g, '-') || 'page';
export function frAdopt(n: PageNode): Promise<string | null> {
  if (!FR.on || n.kind !== 'buffer' || n.buf) return Promise.resolve(n.buf || null);
  if (FR.pending.has(n.id)) return FR.pending.get(n.id) as Promise<string | null>;
  const p = (async () => {
    await frWhenReady();
    if (S.nodes[n.id] !== n || n.buf) return n.buf || null;
    const Ed = FR.Ed!, base = frSlug(n.name);
    let chosen: string | null = null, b: EdwinBuffer | null = null;
    const adopted = () => S.nodes[n.id] !== n || !!n.buf;
    for (let i = 1; i < 200 && !chosen; i++) {
      const id = `notes/${base}${i > 1 ? '-' + i : ''}.md`;
      const replica = Ed.sync.buffers.get(id);
      if (FR.claimed.has(id) || frPinned(id, replica) || replica?.inflight || replica?.queue?.length || nodeList().some(m => m.kind === 'buffer' && m.buf === id)) continue;
      FR.claimed.add(id);
      b = null;
      try {
        let text = n.text || '';
        // Fill before subscribing: another caller can see the new daemon text
        // before its journal commit has reached replicas of the empty buffer.
        // A matching receipt is not an invitation to insert the text locally.
        const r = await Ed.sync.call({ cmd: 'notes-fill', args: [{ path: id, text }], ctx: {} });
        if (adopted()) return n.buf || null;
        if (r.error) throw new Error(`${id} could not be filled: ${r.error.report}`);
        if (r.value?.path !== id || !r.value.same) continue;   // renamed or occupied: try the next suffix
        b = await Ed.sync.open(id, { create: !text });
        if (adopted()) return n.buf || null;
        if (b.id !== id || b.text !== text) continue;
        // The node keeps its text until the file has it on disk (even if empty: a new buffer has no file yet).
        // Re-save a modified replica from a failed first save, or text the node took during this migration.
        let saved = !!text && !b.modified, failed: unknown[] = [];
        const added = new Set((b.meta.anchors as PageAnchor[]).map(a => a.id));
        for (let round = 0; ; round++) {
          const before = b.text;
          while (!saved || (n.text || '') !== text) {
            text = n.text || '';
            if (b.text !== text) frReplaceAll(b, text);
            const r = await Ed.sync.save(b);
            if (adopted()) return n.buf || null;
            if (r.error) throw new Error(`${id} could not be saved: ${r.error.report}`);
            saved = true;
          }
          if (round && b.text !== before) {   // anchors placed on the old whole text must be placed again
            const ids = (n.anchors || []).map(a => a.id).filter(aid => added.has(aid));
            const rm = await Promise.allSettled(ids.map(aid => Ed.sync.anchorRemove(id, aid)));
            if (adopted()) return n.buf || null;
            rm.forEach((r, i) => { if (r.status === 'fulfilled') added.delete(ids[i]); });
            failed = rm.flatMap(r => (r.status === 'rejected' ? [r.reason] : []));
            if (failed.length) break;
            if ((n.text || '') !== text) continue;
          }
          // Reuse anchor ids for labels, ink and references. A later try adds only what's still missing.
          const todo = (n.anchors || []).filter(a => !added.has(a.id));
          const res = await Promise.allSettled(todo.map(a => Ed.sync.anchorAdd(id, relocate(text, a), a.label || null, a.id)));
          if (adopted()) return n.buf || null;
          res.forEach((r, i) => { if (r.status === 'fulfilled') added.add(todo[i].id); });
          failed = res.flatMap(r => (r.status === 'rejected' ? [r.reason] : []));
          if (failed.length || (n.text || '') === text) break;
        }
        if (failed.length) throw new Error(`${id}: ${failed.length} anchor(s) could not be placed: ${(failed[0] as Error)?.message || failed[0]}`);
        chosen = id;
      } finally {
        FR.claimed.delete(id);
        if (!chosen && b && b.id !== n.buf) frCloseUnused(b);
      }
    }
    if (!chosen || S.nodes[n.id] !== n) return null;
    const L = live[n.id]; if (L) L.buf = b;
    const text = b!.text;
    for (const a of n.anchors || []) FR.localAnchors[a.id] = { buf: chosen, pos: relocate(text, a), label: a.label || undefined };   // until the buffer's meta lists them
    const from = frInline(n);
    n.buf = chosen; n.snap = text.split('\n').slice(0, 12).join('\n'); delete n.text; delete n.anchors;
    console.log(`edwin: migrated page ${n.name} -> ${chosen}`);
    frHold(n, chosen, from); clearTimeout(saveT); clearSaveTimer(); save(); frSnapRefresh(n); scheduleCrossRefresh(); frSchedule();
    return chosen;
  })();
  FR.pending.set(n.id, p);
  p.catch(e => { console.warn('edwin migrate', n.name, e); toast(`Page ${n.name} could not be moved to edwind: ${e?.message || e}`, 6000); }).finally(() => FR.pending.delete(n.id));
  return p;
}
// A migrated page is held until the board PUT that carries its buf gets its 204: no frame, no edit through the replica.
// Until then the file keeps exactly the node's text, so a migration whose board save never lands (the tab closed or
// crashed, the PUT failing or paused, a 412 left on the conflict bar) is linked again by the next load (R8.18) instead
// of an edited file being taken for another text and the page moved to <slug>-2.md.
function frHeld(id: string) { for (const h of FR.hold.values()) if (frBufNow(h.buf) === id) return true; return false; }
// What a page without a file has on the board: its text and anchors.
export const frInline = (n: PageNode): string => JSON.stringify([n.text || '', n.anchors || []]);
function frHold(n: PageNode, buf: string, from: string) { let done!: (v?: unknown) => void; const p = new Promise(r => { done = r; }); FR.hold.set(n.id, { buf, from, p, done }); }
export function frRelease(json: string) {
  const nodes: Record<string, { buf?: string } | undefined> = JSON.parse(json).nodes || {};
  for (const [id, h] of FR.hold) {
    const buf = frBufNow(h.buf);
    if (nodes[id]?.buf !== buf && S.nodes[id]) continue;
    FR.hold.delete(id); h.done(true);
    const replica = FR.Ed?.sync.buffers.get(buf); if (replica) frCloseUnused(replica);
  }
  edRetry();
  frSchedule();
}
// The replica of N for an edit: a held page waits for its board save, FR_HOLD_MS at most.
export async function frWhenWritable(n: PageNode): Promise<EdwinBuffer | null> {
  if (S.nodes[n.id] !== n) return null;
  // frWhenBuf waits for a reconnect: once edwind is known down (connected or failed once, not online now), an open
  // replica takes the edit (it syncs on reconnect) and anything else is refused at once
  if (frDown()) {
    const o = frBufOf(n); if (o && !FR.hold.has(n.id)) return o;
    toast(`${n.name}: edwind is not connected`); return null;
  }
  const b = await frUnlessDown(frWhenBuf(n)), h = FR.hold.get(n.id);
  if (S.nodes[n.id] !== n || (b && frBufOf(n) !== b)) return null;
  if (!b && frDown()) { toast(`${n.name}: edwind is not connected`); return null; }
  if (!b || !h) return b;
  const timeout = Promise.withResolvers<boolean>();
  const timer = setTimeout(() => timeout.resolve(false), FR_HOLD_MS);
  const saved = await Promise.race([h.p, timeout.promise]); clearTimeout(timer);
  if (S.nodes[n.id] !== n || frBufOf(n) !== b) return null;
  if (saved) return b;
  toast(`${n.name} can be edited once the board is saved`);
  return null;
}
// ---- the journal page through edwind (notes-journal makes journal/YYYY-MM-DD.md with its template)
export async function frOpenToday() {
  const day = today(), n = findPage(day); if (n) return jumpNode(n, 1, () => focusEnd(n));
  if (!(await frUnlessDown(frWhenReady().then(() => true)))) return toast(`edwind is not connected: today's page (journal/${day}.md) is made once it is back`);
  const r = await FR.Ed!.sync.call({ cmd: 'notes-journal', args: [{ day }], ctx: {} });
  const id = (r.value && r.value.path) || `journal/${day}.md`;
  if (r.error) console.warn('edwin journal', r.error);
  const again = findPage(day); if (again) return jumpNode(again, 1, () => focusEnd(again));
  const base = S.nodes[activeId!], c = viewCenterWorld();
  const pos = base ? freeSpot(base.x + base.w + 60, base.y + 30, 420, 300) : freeSpot(c.x - 210, c.y - 150, 420, 300);
  frNameInUse(id);
  const p = addNode({ kind: 'buffer', name: day, ...pos, w: 420, h: 300, buf: id }) as PageNode;
  toast(`Created page ${day}`);
  jumpNode(p, 1, () => focusEnd(p));
}
// Resolve aliases without taking an editable page or creating a file.
const frReadOnlyReason = (reason: unknown) => reason === 'Binary file (read-only)' ? 'not UTF-8 text (binary file)' : `edwin has it read-only (${reason})`;
function frCheckFile(id: string, b: EdwinBuffer, allowReadOnly = false) {
  if (!b.shared || b.id !== id || FR.Ed!.sync.buffers.get(id) !== b || typeof b.meta.file !== 'string')
    throw new Error('The selected file changed identity. Open it again.');
  if (b.meta.readOnly && !allowReadOnly) throw new Error(frReadOnlyReason(b.meta.readOnly));
  const format = b.meta.fileFormat;
  if (format?.encoding !== 'utf-8' || format.binary) throw new Error('not UTF-8 text');
}
// Only wait for the first connection attempt (3 s at most).
export async function frVisitId(file: string, allowReadOnly = false): Promise<string> {
  if (FR.on && !FR.tried && !FR.failed) await Promise.race([frWhenReady(), new Promise(r => setTimeout(r, 3000))]);
  const r = FR.online ? await FR.Ed!.sync.call({ cmd: 'visit-id', args: [file], ctx: {} }) : null;
  const id = r && !r.error && r.value && (allowReadOnly || !r.value.readOnly) ? r.value.buf : null;
  if (!id) {
    const error = r?.error;
    const why = !r ? 'edwind is not running' : error
      ? error.condition === 'no_buffer' ? 'file not found' : /: (EACCES|EPERM)$/.test(error.report) ? 'file is not readable' : error.report || error.message || 'edwind refused it'
      : r.value?.readOnly ? frReadOnlyReason(r.value.readOnly) : 'edwind refused it';
    throw new Error(why);
  }
  return id;
}
export async function frFileOpen(file: string, props: { x?: number; y?: number; w?: number; h?: number }, line = 0, refuse = (message: string) => toast(message, 6000)): Promise<PageNode | null> {
  const nav = viewNavigation, intent = viewFocusIntent;
  let pin: { id: string } | undefined;
  try {
    const visited = await frVisitId(file), sync = FR.Ed!.sync;
    let b = sync.buffers.get(visited);
    if (!b || b.sver < 0) {
      if (!FR.online) throw new Error('edwind is not running');
      pin = { id: visited }; frViewPins.add(pin);
      b = await frUnlessDown(sync.open(visited)) ?? undefined;
      if (!b) throw new Error('edwind is not running');
    }
    frCheckFile(pin?.id ?? visited, b);
    const id = b.id;
    frNameInUse(id);
    const n = nodeList().find(m => m.kind === 'buffer' && m.buf && frBufNow(m.buf) === id) as PageNode | undefined || addNode({ kind: 'buffer', name: clean(id.replace(/^.*\//, '').replace(/\.(md|org)$/, '')), w: 420, h: 300, ...props, buf: id } as AddNodeArg) as PageNode;
    if (live[n.id]?.buf !== b) void frOpen(n); // hand the admitted replica to the card before releasing the visit
    const at = line > 0 ? (f: EdwinFrame, b: EdwinBuffer) => f.setPoint(b.rope.lineStart(line)) : undefined;
    if (nav === viewNavigation && intent === viewFocusIntent) frJumpFocus(n, at);
    return n;
  } catch (e) { refuse(`${file} does not open as a page: ${e.message}.`); return null; }
  finally {
    if (pin) {
      frViewPins.delete(pin);
      const b = FR.Ed!.sync.buffers.get(pin.id); if (b) frCloseUnused(b);
    }
  }
}
type MoveListener = (map: (id: string) => string) => void;
const frMoveListeners = new Set<MoveListener>();
export function frWatchMoves(signal: AbortSignal, listener: MoveListener) {
  frMoveListeners.add(listener);
  signal.addEventListener('abort', () => frMoveListeners.delete(listener), { once: true });
}

const frNamesHad = new Map<string, Set<string>>();   // per card: the names its file had while this tab followed it
// ---- renames through edwind (rename-file, spec R6.1): moved{buf, to} on /edit, or POST /api/mv's answer {from, to, dir}.
// Pages naming the old id, or an id under an old directory, take the new one and the board is saved with it; the
// replicas follow on their own (sync.js). The records stay for noSnap(), so a tab whose only change is following a move
// takes another tab's board that already follows it instead of raising the conflict bar.
export function frMoved(from: unknown, to: unknown, dir: boolean) {
  if (typeof from !== 'string' || typeof to !== 'string' || from === to) return;
  if (dir) for (const [id, m] of FR.moved) if (m.reused && id.startsWith(from + '/')) FR.moved.delete(id);
  FR.moved.delete(to); FR.moved.set(from, { to, dir });
  frNameInUse(to, dir);
  const map: (id: string) => string = id => (id === from ? to : dir && typeof id === 'string' && id.startsWith(from + '/') ? to + id.slice(from.length) : id);
  let changed = false;
  for (const n of nodeList()) if (n.kind === 'buffer' && n.buf && map(n.buf) !== n.buf) {
    const had = frNamesHad.get(n.id); if (had) had.add(n.buf); else frNamesHad.set(n.id, new Set([n.buf]));
    n.buf = map(n.buf); changed = true;
  }
  for (const a of Object.values(FR.localAnchors)) a.buf = map(a.buf);
  for (const pin of frViewPins) if ('id' in pin) pin.id = map(pin.id);
  for (const listener of frMoveListeners) listener(map);
  if (changed) dirty();
}
// ID as it is now, after the renames this tab heard of. A name another file has taken since stays that file's; PAST
// follows the renamed file through it.
export function frBufNow(id: string, past = false): string {
  if (typeof id !== 'string' || !FR.moved.size) return id;
  const seen = new Set([id]);
  for (;;) {
    let from = id, m = FR.moved.get(id);
    while (!m) {   // the nearest directory that has a record
      const cut = from.lastIndexOf('/'); if (cut < 1) return id;
      from = from.slice(0, cut); const d = FR.moved.get(from); if (d?.dir) m = d;
    }
    const next = m.to + id.slice(from.length);
    if (m.reused && !past || seen.has(next)) return id;
    seen.add(next); id = next;
  }
}
// ID names a file there is now, whatever was renamed away from that name before.
function frNameInUse(id: string, dir = false) { const to = frBufNow(id); if (to !== id) FR.moved.set(id, { to, dir, reused: true }); }
// B is another tab's board, saved by one that may have heard of fewer renames (only of the pages it had open). A card
// this tab has too keeps its file here when B has an earlier name of it. Any other name is the file the card has now, and
// edwind says so when it was renamed after all. Returns the names the cards had.
export function frFollowMoves(b: Board): Map<string, string> {
  const was = new Map<string, string>();
  for (const [id, n] of Object.entries(b.nodes || {})) {
    if (n.kind !== 'buffer' || !n.buf) continue;
    const own = S.nodes[id], buf = own?.kind === 'buffer' ? own.buf : undefined;
    if (n.buf === buf) continue;
    const now = frBufNow(n.buf, true), earlier = frNamesHad.get(id)?.has(n.buf) || now !== n.buf && !!buf && now === frBufNow(buf, true);
    if (buf && earlier) { was.set(id, n.buf); n.buf = buf; } else frNameInUse(n.buf);
  }
  return was;
}
// A scratch id is a tab-local draft, never a lookup by Edwin display name (which could refer
// to a held page or an agent prompt). It does not open a file or a shared buffer on edwind.
const frScratch = new Map<string, WeakRef<EdwinBuffer>>();
const frScratchIds = new WeakMap<EdwinBuffer, string>();
const frOwnedScratch = new WeakSet<EdwinBuffer>();

// Only known text owners may enter cross-buffer completion. In particular a
// renamed prompt, held-note editor or image report is not a user scratch.
export function frFinderBuffer(b: EdwinBuffer): boolean {
  if (b.name.startsWith(' ')) return false;
  if (b.shared) return b.sver >= 0 && !b.id.startsWith('name:') && typeof b.meta?.file === 'string' &&
    FR.Ed?.sync.buffers.get(b.id) === b && !FR.claimed.has(b.id) && !frHeld(b.id);
  // A native visiting buffer may belong to Browser files, a device or SSH.
  // A matching key in this tab's Edwin Store does not grant access to it.
  return !b.file && frOwnedScratch.has(b) && !b.brainNote && !ACP_DRAFTS.has(b) && !ACP_READERS.has(b);
}

function frForgetScratch() {
  const b = FR.L!.call('current-buffer') as EdwinBuffer, id = frScratchIds.get(b);
  if (id !== undefined) {
    if (frScratch.get(id)?.deref() === b) frScratch.delete(id);
    frScratchIds.delete(b);
  }
  return false;
}

export function frViewTextRef(b: EdwinBuffer, opened?: { target: TextRef; id: string }): TextRef {
  if (b.shared) {
    const { id } = b;
    if (opened?.target.kind === 'page' && id === frBufNow(opened.id)) return opened.target;
    if (opened?.target.kind === 'file' && id === opened.id) {
      const { target } = opened;
      if (target.path === id && target.fileId === undefined) return target;
      if (target.path !== id && target.path === b.meta.file) return target.fileId === id ? target : { ...target, fileId: id };
    }
    // Edwin's canonical file ids are paths too (notes-relative, home-relative or absolute).
    // Persist a visit, not a loaded buffer id that a fresh daemon may not yet list.
    return id.startsWith('name:') ? { kind: 'buffer', id } : { kind: 'file', path: id };
  }
  let id = frScratchIds.get(b);
  if (id === undefined) {
    id = b.name;
    for (let i = 2; frScratch.get(id)?.deref(); i++) id = `${b.name}<${i}>`;
    frScratch.set(id, new WeakRef(b)); frScratchIds.set(b, id);
  }
  return { kind: 'scratch', id };
}

interface ViewFrameObserver {
  buffer: EdwinBuffer;
  id: string;
  pos: number;
  start: number;
  notify(): void;
}
const frViewObservers = new WeakMap<EdwinFrame, ViewFrameObserver>();
const frViewStarts = new WeakMap<EdwinWindow, { frame: EdwinFrame; buffer: EdwinBuffer; ver: number; pos: number; start: number }>();

function frWireViewFrames(Ed: EdwinApi) {
  const overlay = Ed.hooks.renderOverlay;
  Ed.hooks.renderOverlay = f => {
    overlay?.(f);
    // The pinned runtime redraws after a wheel scroll or a scroll-only command
    // without otherwise emitting a frame event.
    if (f) frViewObservers.get(f)?.notify();
  };
  const keepStart = Ed.hooks.keepWindowStart;
  Ed.hooks.keepWindowStart = (w, selected) => {
    const a = frViewStarts.get(w);
    if (a) {
      if (a.frame.sel === w && !(selected && a.frame.recenter) && a.buffer === w.buffer &&
          a.ver === w.buffer.ver && a.pos === a.frame.point() && a.start === w.start) return true;
      frViewStarts.delete(w);
    }
    return keepStart?.(w, selected) ?? false;
  };
}

export function frRestoreViewStart(frame: EdwinFrame, start: number) {
  const Ed = FR.Ed!, w = frame.sel, b = w.buffer;
  w.start = Ed.vLineStart(b, Ed.vLineNo(b, Math.min(start, b.rope.length)));
  frViewStarts.set(w, { frame, buffer: b, ver: b.ver, pos: frame.point(), start: w.start });
  Ed.scheduleRender();
}

export function frWatchViewFrame(frame: EdwinFrame, life: AbortSignal, changed?: () => void) {
  const Ed = FR.Ed!;
  const displayed = new Set<EdwinBuffer>();
  const collectDisplayed = () => {
    for (const { buffer } of Ed.leaves(frame.wroot)) if (buffer.shared) displayed.add(buffer);
  };
  collectDisplayed();
  let queued = false;
  const observer: ViewFrameObserver = {
    buffer: frame.buffer, id: frame.buffer.id, pos: frame.point(), start: frame.sel.start,
    notify() {
      if (life.aborted) return;
      // Remember buffers in all inner windows, even when the selection is unchanged.
      collectDisplayed();
      if (queued) return;
      queued = true;
      queueMicrotask(() => {
        queued = false;
        if (life.aborted) return;
        const windows = Ed.leaves(frame.wroot);
        for (const w of windows) displayed.delete(w.buffer);
        for (const b of displayed) frCloseUnused(b);
        displayed.clear();
        for (const { buffer } of windows) if (buffer.shared) displayed.add(buffer);
        const { buffer } = frame, pos = frame.point(), start = frame.sel.start;
        if (observer.buffer === buffer && observer.id === buffer.id && observer.pos === pos && observer.start === start) return;
        observer.buffer = buffer; observer.id = buffer.id; observer.pos = pos; observer.start = start;
        changed?.();
      });
    },
  };
  frViewObservers.set(frame, observer);
  life.addEventListener('abort', () => {
    frViewObservers.delete(frame);
    // The frame release checked its remaining windows; a vacancy may still be queued.
    for (const b of displayed) frCloseUnused(b);
  }, { once: true });
}

function frFollowViewMove(Ed: EdwinApi, from: string, to: string) {
  const replica = Ed.sync.buffers.get(to);
  for (const f of Ed.E.frames) {
    const prev = frViewObservers.get(f);
    if (!prev || prev.id !== from) continue;
    // A rename can merge two opens of the same file. Edwin discards the old
    // replica in that case; restore this presentation on the surviving one.
    if (replica && !prev.buffer.shared && f.buffer !== replica) {
      const current = Ed.E.current;
      f.showBuffer(replica);
      if (Ed.E.frame !== f) Ed.E.current = current;
      f.setPoint(prev.pos); frRestoreViewStart(f, prev.start);
    }
    prev.notify();
  }
}

function frDropViewFrame(Ed: EdwinApi, frame?: EdwinFrame) {
  if (!frame) return;
  const windows = Ed.leaves(frame.wroot);
  frame.destroy();
  for (const { buffer } of windows) frCloseUnused(buffer);
}
// A view frame is a presentation, not a canvas card. File visits never create a file.
// Shared buffer ids refer to existing replicas or canonical server buffer ids.
interface ViewFrame { frame: EdwinFrame; buffer: EdwinBuffer }
interface ViewFrameOptions { checked?: CheckedFile; guard?: (id?: string) => void; allowReadOnly?: boolean }
export async function frViewFrame(at: HTMLElement, ref: TextRef, life: AbortSignal, options?: ViewFrameOptions): Promise<ViewFrame> {
  life.throwIfAborted();
  const cancelled = Promise.withResolvers<never>(), cancel = () => cancelled.reject(life.reason);
  life.addEventListener('abort', cancel, { once: true });
  try { return await Promise.race([frOpenViewFrame(at, ref, life, options), cancelled.promise]); }
  finally { life.removeEventListener('abort', cancel); }
}
async function frOpenViewFrame(at: HTMLElement, ref: TextRef, life: AbortSignal, options?: ViewFrameOptions): Promise<ViewFrame> {
  const guard = options?.guard;
  guard?.();
  if (!FR.on) throw new Error('Page editing needs edwind');
  if (ref.kind === 'scratch') {
    const Ed = FR.ready ? FR.Ed! : await frBoot();
    life.throwIfAborted();
    if (!FR.ready) throw new Error('The page editor runtime did not load');
    const L = FR.L!;
    let b = frScratch.get(ref.id)?.deref();
    if (!b || !Ed.E.buffers.includes(b)) {
      b = L.call('get-buffer-create', [L.call('generate-new-buffer-name', [`*scratch ${ref.id}*`])]) as EdwinBuffer;
      frScratch.set(ref.id, new WeakRef(b)); frScratchIds.set(b, ref.id);
      frOwnedScratch.add(b);
    }
    const buf = b;
    let frame: EdwinFrame | undefined;
    const release = () => {
      frDropViewFrame(Ed, frame);
      if (frOwnedScratch.has(buf) && !buf.modified && !buf.rope.length && Ed.E.buffers.includes(buf) && !Ed.E.frames.some(f => Ed.leaves(f.wroot).some(w => w.buffer === buf))) {
        L.call('kill-buffer', [buf]);
      }
    };
    try { frame = Ed.makeFrame(at, { buffer: buf, kind: 'card', fontSize: 14 }); }
    catch (e) { release(); throw e; }
    if (life.aborted) { release(); throw life.reason; }
    life.addEventListener('abort', release, { once: true });
    return { frame, buffer: buf };
  }
  const n = ref.kind === 'page' ? S.nodes[ref.id] : null;
  if (ref.kind === 'page' && n?.kind !== 'buffer') throw new Error(`Unknown page: ${ref.id}`);
  const page = n?.kind === 'buffer' ? n : null;
  let id: string;
  if (options?.checked) {
    options.checked.check();
    id = options.checked.buffer.id;
  } else if (page) {
    if (!page.buf && !frDown()) await frUnlessDown(frAdopt(page));
    if (!page.buf) throw new Error(frDown() ? 'edwind is not connected' : 'This page could not be moved to edwind');
    id = frBufNow(page.buf);
  } else if (ref.kind === 'file') id = await frVisitId(ref.path, options?.allowReadOnly);
  else id = frBufNow(ref.id);
  life.throwIfAborted();
  guard?.(id);
  if (!FR.ready && !frDown()) await frUnlessDown(frWhenReady());
  life.throwIfAborted();
  const Ed = FR.Ed; if (!Ed || !FR.ready) throw new Error(FR.failed ? 'The page editor runtime did not load' : 'edwind is not connected');
  const pin = { id }; frViewPins.add(pin);
  let frame: EdwinFrame | undefined, b: EdwinBuffer | null = null;
  const release = () => {
    frViewPins.delete(pin);
    frDropViewFrame(Ed, frame); frame = undefined;
    const replica = b ?? Ed.sync.buffers.get(pin.id); if (replica) frCloseUnused(replica);
  };
  life.addEventListener('abort', release, { once: true });
  try {
    if (options?.checked) { options.checked.check(); b = options.checked.buffer; }
    else if (page) {
      b = await frWhenWritable(page);
      if (!b) throw new Error(frDown() ? 'edwind is not connected' : FR.hold.has(page.id) ? 'This page takes no edit until the board is saved' : 'Could not open this page in Edwin');
      if (S.nodes[page.id] !== page || !page.buf || frBufNow(page.buf) !== frBufNow(id)) throw new Error(`Page binding changed: ${page.id}`);
    } else {
      const cached = Ed.sync.buffers.get(pin.id);
      if (cached?.shared && cached.sver >= 0) b = cached;
      else {
        if (!FR.online && (frDown() || !await frUnlessDown(frWhenReady().then(() => true)))) throw new Error('edwind is not connected');
        life.throwIfAborted();
        if (ref.kind === 'buffer' && !cached) {
          // Don't open an arbitrary spelling: Edwin answers an alias with the real buffer id.
          const r = await Ed.sync.call({ cmd: 'buffer-list', args: [], ctx: {} });
          if (r.error) throw new Error(r.error.report || r.error.condition);
          if (!r.value.some((entry: { id: string }) => entry.id === pin.id)) throw new Error(`Unknown buffer: ${pin.id}`);
          life.throwIfAborted();
        }
        guard?.(pin.id);
        b = await frUnlessDown(Ed.sync.open(pin.id));
        if (!b) throw new Error('edwind is not connected');
      }
    }
    life.throwIfAborted();
    guard?.(b.id);
    if (!b.shared || frHeld(b.id) || FR.claimed.has(b.id)) throw new Error('This page takes no edit until the board is saved');
    if (ref.kind === 'file') frCheckFile(pin.id, b, options?.allowReadOnly);
    frame = Ed.makeFrame(at, { buffer: b, kind: 'card', fontSize: 14 });
    life.throwIfAborted();
    return { frame, buffer: b };
  } catch (e) {
    life.removeEventListener('abort', release); release(); throw e;
  }
}
