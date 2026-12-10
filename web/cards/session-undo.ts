import { boardScope } from '../board/persistence';
import { AcpBackend, type AcpComposerDraft } from './agent';
import { PtyBackend } from './terminal';

export interface RemovedCardSession {
  attachment: BoardSessionAttachment | null;
  draft?: AcpComposerDraft;
}

// The attachment is saved with the restored card. Prompt drafts are not board data.
const drafts = new WeakMap<AcpNode, AcpComposerDraft>();

// Adoption can discard the node object; keep only a small, tab-local cache.
const adoptedDrafts = new Map<string, AcpComposerDraft>();
const ADOPTED_DRAFT_LIMIT = 16, ADOPTED_DRAFT_LENGTH = 256 * 1024;   // UTF-16 code units per draft

function draftKey(sid: string, a: BoardSessionAttachment): string | undefined {
  if (boardScope && Number.isSafeInteger(a.epoch) && a.epoch >= 0) return JSON.stringify([boardScope, a.host, sid, a.epoch]);
}

export function rememberAdoptedDraft(n: BoardNode, L?: LiveEntry): void {
  const b = L?.backend;
  if (n.kind !== 'acp' || !(b instanceof AcpBackend)) return;
  const a = b.removalAttachment(), key = a && draftKey(n.id, a);
  if (!key) return;
  const draft = b.composerDraft();
  if (!draft.text) return;
  adoptedDrafts.delete(key);
  if (draft.text.length > ADOPTED_DRAFT_LENGTH) return;
  if (adoptedDrafts.size === ADOPTED_DRAFT_LIMIT) adoptedDrafts.delete(adoptedDrafts.keys().next().value!);
  adoptedDrafts.set(key, draft);
}

export function takeAdoptedDraft(sid: string, a: BoardSessionAttachment): AcpComposerDraft | undefined {
  const key = draftKey(sid, a);
  if (!key) return;
  const draft = adoptedDrafts.get(key);
  adoptedDrafts.delete(key);
  return draft;
}

export function restoredAttachment(n: TermNode | AcpNode): BoardSessionAttachment | null | undefined {
  const a = n.sessionAttachment;
  if (a === undefined) return;
  return a && Number.isSafeInteger(a.epoch) && a.epoch >= 0 && typeof a.host === 'string' ? a : null;
}

export function captureCardSession(n: BoardNode, L?: LiveEntry): RemovedCardSession | undefined {
  if (n.kind !== 'term' && n.kind !== 'acp') return;
  const b = L?.backend;
  if (b instanceof AcpBackend) return { attachment: b.removalAttachment(), draft: b.composerDraft() };
  if (b instanceof PtyBackend) return { attachment: b.removalAttachment() };
  return { attachment: restoredAttachment(n) ?? null };
}

export function restoreCardSession(n: BoardNode, saved?: RemovedCardSession): void {
  if (n.kind !== 'term' && n.kind !== 'acp') return;
  n._spawn = false;
  n.sessionAttachment = saved?.attachment ?? null;
  if (n.kind === 'acp' && saved?.draft?.text) drafts.set(n, saved.draft);
}

export function takeRestoredDraft(n: AcpNode): AcpComposerDraft | undefined {
  const draft = drafts.get(n);
  drafts.delete(n);
  return draft;
}
