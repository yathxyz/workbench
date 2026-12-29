import { $, el } from '../core/dom';
import { frBoot, FR_FONT, frRetireDraftBuffer } from '../pages/edwin';
import { nativeConfirm } from '../shell/confirm';
import { keymap } from '../shell/host-keys';
import { runCommand } from '../shell/view-commands';
import { BrainHttpError, editable, word, type BrainRecord } from './brain';
import type { ViewContext } from './registry';

type Draft = {
  base: BrainRecord; latest: BrainRecord; text: string; point: number; needsRefresh: boolean; busy: boolean;
};
/* A draft with its text: in a buffer on the screen, or put aside. */
type Holder = { draft: Draft; buffer?: EdwinBuffer; frame?: EdwinFrame };
type Edit = Holder & { life: AbortController; message: string };

const heldFrames = new WeakSet<EdwinFrame>();
const heldBuffers = new WeakSet<EdwinBuffer>();
let installed: EdwinApi | undefined;

function installHeldKeys(Ed: EdwinApi, L: EdwinLisp) {
  if (installed === Ed) return;
  // The scoped command publishes this map before init.scm. Resolve its live
  // value here so the native frame honors the user's replacements and bindings.
  const stateMaps = Ed.hooks.stateMaps;
  Ed.hooks.stateMaps = buffer => {
    const maps = stateMaps?.(buffer) ?? [], frame = Ed.E.frame;
    return frame?.focused && heldFrames.has(frame) ? [keymap('held-note'), ...maps] : maps;
  };
  const localBuffer = () => Ed.E.current !== null && heldBuffers.has(Ed.E.current);
  // Native save-buffer on an unnamed buffer normally goes to a file. Even
  // deliberate native commands (M-x, :w FILE, etc.) must not write these drafts.
  for (const name of ['save-buffer', 'write-file', 'write-region']) {
    L.call('advice-add', [L.intern(name), L.intern(':before'), () => {
      if (localBuffer() || Ed.E.frame && heldFrames.has(Ed.E.frame)) {
        L.signal('user-error', 'Use Save held note in Workbench; this draft does not visit a file.');
      }
      return false;
    }]);
  }
  for (const name of ['eval-buffer', 'eval-region', 'eval-last-sexp', 'eval-defun']) {
    L.call('advice-add', [L.intern(name), L.intern(':before'), ([target]: unknown[]) => {
      const buffer = name === 'eval-buffer' && target ? L.call('get-buffer', [target]) as EdwinBuffer | false : false;
      if (localBuffer() || buffer && heldBuffers.has(buffer)) L.signal('user-error', 'Held note bodies are plain text.');
      return false;
    }]);
  }
  installed = Ed;
}

export function createHeldNoteEditor(host: HTMLElement, ctx: ViewContext, onSaved: (note: BrainRecord) => void, onDrafts: () => void) {
  const root = el('section', 'held-note-editor');
  root.setAttribute('aria-label', 'Held note editor');
  const workspace = el('div', 'held-note-frame'), frameHost = el('div');
  const fallback = el('pre');
  fallback.dir = 'auto';
  workspace.append(frameHost, fallback);
  const actions = el('div', 'held-note-actions');
  const saveButton = el('button', 'mini', 'Save held note'), discard = el('button', 'mini', 'Discard draft');
  saveButton.title = 'Save held note (C-x C-s in Edwin)';
  const status = el('p', 'held-note-status');
  status.setAttribute('role', 'status');
  actions.append(saveButton, discard);
  const conflict = el('section', 'held-note-conflict');
  conflict.setAttribute('aria-label', 'Held note conflict');
  const serverBody = el('pre'), conflictActions = el('div', 'held-note-actions');
  serverBody.dir = 'auto';
  const useServer = el('button', 'mini', 'Use server body'), keepDraft = el('button', 'mini', 'Keep draft on latest revision');
  conflictActions.append(useServer, keepDraft);
  conflict.append(el('h3', null, 'Server body'), el('p', null, 'Compare with your draft in Edwin above. Keeping your draft does not save it.'), serverBody, conflictActions);
  for (const button of [saveButton, discard, useServer, keepDraft]) button.type = 'button';
  root.append(workspace, actions, status, conflict);
  host.append(root);
  root.hidden = true;

  // Only unsaved drafts, and those whose save is under way, are parked. Native buffers/frames belong to one visible selection,
  // and do not remain in Edwin's window or buffer list after we leave it.
  const parked = new Map<string, Draft>();
  let active: Edit | undefined;
  const text = ({ draft, buffer }: Holder) => buffer?.text ?? draft.text;
  const changed = (edit: Holder) => text(edit) !== word(edit.draft.base.body.text);
  // While a save is under way, a newer revision may be that save.
  const conflicted = ({ draft }: Holder) => !draft.busy && draft.latest.base > draft.base.base;
  const canSave = () => {
    const edit = active;
    return !!edit?.frame && edit.frame.buffer === edit.buffer && !edit.draft.busy && !edit.draft.needsRefresh &&
      (!edit.frame.focused || window.Ed.E.frame === edit.frame && window.Ed.E.current === edit.buffer) &&
      !conflicted(edit) && changed(edit);
  };
  const canDiscard = () => !!active?.frame && !active.draft.busy && !conflicted(active) && changed(active);
  const canResolve = () => !!active && conflicted(active);

  function render(edit: Edit) {
    const dirty = changed(edit), clash = conflicted(edit);
    saveButton.disabled = !canSave();
    discard.hidden = clash;
    discard.disabled = !canDiscard();
    useServer.disabled = keepDraft.disabled = !canResolve();
    conflict.hidden = !clash;
    const theirs = clash ? word(edit.draft.latest.body.text) : '';
    if (serverBody.textContent !== theirs) serverBody.textContent = theirs;
    fallback.hidden = !!edit.frame;
    if (!edit.frame) fallback.textContent = edit.draft.text;
    const message = edit.draft.busy ? 'Saving held note…' : clash ? 'Revision conflict. Your draft was kept.'
      : edit.message || (edit.draft.needsRefresh ? 'second-brain did not confirm the latest revision. Refresh this note before saving.'
        : dirty ? 'Unsaved draft' : '');
    if (status.textContent !== message) status.textContent = message;
    onDrafts();
  }

  function replaceBody(edit: Holder, body: string) {
    const buffer = edit.buffer;
    if (buffer && buffer.text !== body) {
      buffer.text = body;
      window.Ed.clearUndo(buffer);
      const { frame } = edit;
      if (frame?.buffer === buffer) frame.setPoint(frame.point());
    }
    if (buffer) buffer.modified = false;
    edit.draft.text = body;
  }

  function observe(edit: Holder, note: BrainRecord) {
    const draft = edit.draft;
    if (note.base < draft.latest.base) return;
    draft.latest = note;
    if (note.base <= draft.base.base) return;
    draft.needsRefresh = false;
    if (draft.busy || changed(edit) && text(edit) !== word(note.body.text)) return;
    draft.base = note;
    replaceBody(edit, word(note.body.text));
  }

  function resolve(action: 'discard' | 'use-server' | 'keep') {
    const edit = active, applicable = action === 'discard' ? canDiscard : canResolve;
    if (!edit || !applicable()) return;
    const { latest } = edit.draft, version = edit.buffer?.ver;
    if (action === 'keep') {
      edit.draft.base = latest;
      edit.message = '';
      render(edit);
      return;
    }
    nativeConfirm({
      title: 'Discard held note draft?',
      message: action === 'use-server' ? 'Replace the draft with the latest server body.' : 'Restore the last saved held note body.',
      confirm: 'Discard draft',
    }, () => {
      if (active !== edit || edit.draft.latest.base !== latest.base || edit.buffer?.ver !== version || !applicable()) return;
      edit.draft.base = latest;
      replaceBody(edit, word(latest.body.text));
      edit.message = '';
      render(edit);
    });
  }

  async function save(): Promise<void> {
    const edit = active;
    if (!edit || !canSave()) return;
    const { draft } = edit, { id, base } = draft.base, body = text(edit);
    draft.busy = true;
    edit.message = '';
    render(edit);
    // By the time the answer comes, the draft may be put aside, or shown again in another frame.
    const shown = () => (active?.draft === draft ? active : undefined), holder = (): Holder => shown() ?? { draft };
    let saved: BrainRecord | undefined, message = '';
    try {
      const { change } = await ctx.brain.save({ ref: id, base, set: { text: body } });
      const mine = { ...draft.base, base: change, body: { ...draft.base.body, text: body } };
      saved = await ctx.brain.show(id).catch(() => mine);
      // Somebody may have saved after this: what is typed here goes on top of the own text only.
      draft.base = saved.base === change ? saved : mine;
      if (saved.base >= draft.latest.base) draft.latest = saved;
      // Typing after Save preserves the later draft, even when the submitted revision succeeds.
      if (text(holder()) === body) replaceBody(holder(), body);
      message = changed(holder()) ? '' : 'Held note saved.';
    } catch (error) {
      if (!(error instanceof BrainHttpError) || error.status !== 409) {
        message = `Held note could not be saved${error instanceof BrainHttpError && error.status < 500 ? ': ' + error.message : ''}. Your draft was kept.`;
      } else {
        draft.needsRefresh = draft.latest.base <= base;
        try {
          const note = await ctx.brain.show(id);
          if (editable(note)) observe(holder(), note);
        } catch { /* Without a confirmed current revision, no rebase or retry. */ }
      }
    }
    draft.busy = false;
    observe(holder(), draft.latest);
    const now = shown();
    if (!now) { if (parked.get(id) === draft && !changed({ draft })) { parked.delete(id); onDrafts(); } return; }
    now.message = message;
    render(now);
    if (saved && saved.base === draft.latest.base) onSaved(saved);
  }

  function releaseFrame(edit: Edit) {
    const { frame, buffer } = edit, version = buffer?.ver;
    if (frame) {
      frame.blur();
      heldFrames.delete(frame);
      frame.destroy();
    }
    edit.life.abort();
    if (buffer) frRetireDraftBuffer(buffer, version!);
    edit.frame = edit.buffer = undefined;
  }

  function hide() {
    const edit = active;
    if (!edit) return;
    active = undefined;
    const { draft, frame, buffer } = edit;
    if (changed(edit) || draft.busy) {
      draft.text = text(edit);
      if (frame && frame.buffer === buffer) draft.point = frame.point();
      parked.set(draft.base.id, draft);
    }
    releaseFrame(edit);
    root.hidden = true;
    fallback.textContent = serverBody.textContent = status.textContent = '';
  }

  async function mount(edit: Edit) {
    try {
      const Ed = await frBoot();
      if (active !== edit) return;
      const L = window.L;
      installHeldKeys(Ed, L);
      const buffer = edit.buffer = L.call('get-buffer-create', [L.call('generate-new-buffer-name', [` *held note ${edit.draft.base.id}*`])]) as EdwinBuffer;
      buffer.mode = 'fundamental-mode';
      buffer.text = edit.draft.text;
      buffer.modified = changed(edit);
      buffer.pt = Math.min(edit.draft.point, buffer.rope.length);
      heldBuffers.add(buffer);
      const frame = edit.frame = Ed.makeFrame(frameHost, { buffer, kind: 'card', fontSize: FR_FONT });
      const input = $('.ed-input', frameHost)!;
      input.setAttribute('aria-label', 'Held note body');
      heldFrames.add(frame);
      // Edwin's command loop is shared. Cancel a pending save prefix on blur,
      // before a different frame can receive the second key as a native save.
      input.addEventListener('blur', () => {
        if (Ed.E.frame === frame && Ed.E.pendingKeys === 'C-x') Ed.feedKey('C-g');
      }, { signal: edit.life.signal });
      const unsubscribe = Ed.onFrameEvent(event => {
        if (active === edit && event.frame === frame && event.type === 'edited' && event.buffer === buffer) {
          edit.message = '';
          render(edit);
        }
      });
      edit.life.signal.addEventListener('abort', unsubscribe, { once: true });
      edit.message = '';
    } catch {
      if (active !== edit) return;
      edit.draft.text = text(edit);
      edit.frame ??= window.Ed?.E.frames.find(frame => frame.root === frameHost);
      releaseFrame(edit);
      edit.message = 'The Edwin editor is unavailable.';
    }
    render(edit);
  }

  function show(note: BrainRecord) {
    if (active?.draft.base.id === note.id) {
      observe(active, note);
      render(active);
      return;
    }
    hide();
    const draft = parked.get(note.id) ?? { base: note, latest: note, text: word(note.body.text), point: 0, needsRefresh: false, busy: false };
    parked.delete(note.id);
    const edit = active = { draft, life: new AbortController(), message: 'Loading Edwin…' };
    observe(edit, note);
    root.hidden = false;
    render(edit);
    void mount(edit);
  }

  function reset() { hide(); parked.clear(); }
  ctx.commands.bind('held-note', 'C-x C-s', 'wb-records-save');
  ctx.commands.register('wb-records-discard-draft', 'Records: discard the held note draft', () => resolve('discard'), undefined, canDiscard, 'records');
  ctx.commands.register('wb-records-use-server-body', 'Records: discard the draft and use the latest server body', () => resolve('use-server'), undefined, canResolve, 'records');
  ctx.commands.register('wb-records-keep-draft', 'Records: keep the draft on the latest revision without saving', () => resolve('keep'), undefined, canResolve, 'records');
  saveButton.onclick = () => runCommand('wb-records-save');
  discard.onclick = () => runCommand('wb-records-discard-draft');
  useServer.onclick = () => runCommand('wb-records-use-server-body');
  keepDraft.onclick = () => runCommand('wb-records-keep-draft');
  ctx.onDispose(reset);
  /* The latest known revision of each note that has a draft here. */
  const drafts = () => [...parked.values(), ...(active && (active.draft.busy || changed(active)) ? [active.draft] : [])].map(draft => draft.latest);
  return { show, hide, reset, canSave, save, drafts };
}
