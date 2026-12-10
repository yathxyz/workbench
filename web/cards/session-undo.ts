import { AcpBackend, type AcpComposerDraft } from './agent';
import { PtyBackend } from './terminal';

export interface RemovedCardSession {
  attachment: BoardSessionAttachment | null;
  draft?: AcpComposerDraft;
}

// The attachment is saved with the restored card. Prompt drafts are not board data.
const drafts = new WeakMap<AcpNode, AcpComposerDraft>();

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
