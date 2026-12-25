import { boardBrowserKey, boardScope } from '../board/persistence';
import { store } from '../core/dom';
import { AcpBackend } from './agent';
import { leaveDraft, takeWaitingDraft, waitingCards } from './agent-drafts';
import { type AcpComposerDraft, hasComposerDraft, joinDrafts } from './agent-prompts';
import { PtyBackend } from './terminal';

export interface RemovedCardSession {
  attachment: BoardSessionAttachment | null;
  draft?: AcpComposerDraft;
}

// Drafts of cards that are off the board, a small, tab-local cache: they are not board data. A card that is mounted
// again takes its own out, to wait for its session with those from before a reload.
const adoptedDrafts = new Map<string, AcpComposerDraft>();
const ADOPTED_DRAFT_LIMIT = 16, ADOPTED_DRAFT_LENGTH = 256 * 1024;   // UTF-16 code units per draft

// Bound the entire recoverable snapshot, not just its editable text. Stop at
// the budget without serializing an agent-supplied image/resource or a queue.
function fitsDraftCache(draft: AcpComposerDraft): boolean {
  let left = ADOPTED_DRAFT_LENGTH;
  const fits = (value: unknown, depth: number): boolean => {
    if (--left < 0 || depth > 64) return false;
    if (typeof value === 'string') return (left -= value.length) >= 0;
    if (Array.isArray(value)) return value.every(v => fits(v, depth + 1));
    if (value && typeof value === 'object') {
      for (const k in value) if (Object.hasOwn(value, k) && ((left -= k.length) < 0 || !fits((value as Record<string, unknown>)[k], depth + 1))) return false;
    }
    return true;
  };
  return fits(draft, 0);
}

function draftKey(sid: string, a: BoardSessionAttachment): string | undefined {
  if (boardScope && Number.isSafeInteger(a.epoch) && a.epoch >= 0) return boardBrowserKey('adopted-draft:') + JSON.stringify([a.host, sid, a.epoch]);
}

// What goes with a card. Before its session has answered, the words from before a reload are not in it yet, and
// they alone name that session.
function carried(sid: string, b: AcpBackend) {
  const attachment = b.removalAttachment(), waiting = takeWaitingDraft(sid, attachment), t = waiting?.target;
  return { attachment: attachment ?? (t ? { epoch: t.epoch, host: t.source } : null), draft: joinDrafts(waiting, b.composerDraft()) };
}

// STAYS: the adopted board has the card too, and it is only mounted again.
export function rememberAdoptedDraft(n: BoardNode, stays: boolean, L?: LiveEntry): void {
  const b = L?.backend;
  if (n.kind !== 'acp' || !(b instanceof AcpBackend)) return;
  const { attachment, draft } = carried(n.id, b);
  if (stays && !b.gone && draft.target) leaveDraft('card', draft.target, draft);
  else cacheCardDraft(n.id, attachment, draft);
}

function cacheCardDraft(sid: string, a: BoardSessionAttachment | null, draft: AcpComposerDraft): void {
  const key = a && draftKey(sid, a);
  if (!key || !hasComposerDraft(draft)) return;
  adoptedDrafts.delete(key);
  if (!fitsDraftCache(draft)) return;
  if (adoptedDrafts.size === ADOPTED_DRAFT_LIMIT) adoptedDrafts.delete(adoptedDrafts.keys().next().value!);
  adoptedDrafts.set(key, draft);
}

function takeAdoptedDraft(sid: string, a: BoardSessionAttachment): AcpComposerDraft | undefined {
  const key = draftKey(sid, a);
  if (!key) return;
  const draft = adoptedDrafts.get(key);
  adoptedDrafts.delete(key);
  return draft;
}
export function awaitAdoptedDraft(sid: string, a: BoardSessionAttachment): void {
  const draft = takeAdoptedDraft(sid, a);
  if (draft?.target) leaveDraft('card', draft.target, draft);
}
// A board was loaded without these cards: no composer takes their drafts, until the card comes back.
export function shelveDrafts(nodes: Board['nodes']): void {
  for (const { sid, epoch, source: host } of waitingCards()) if (nodes[sid]?.kind !== 'acp') {
    const a = { epoch, host }, draft = takeWaitingDraft(sid, a);
    if (draft) cacheCardDraft(sid, a, draft);
  }
}

export interface DetachedPty {
  readonly url: string;
  readonly sid: string;
  readonly epoch: number;
}

// Recovery survives reload on this device, not in the board record. Never store host credentials.
const detachedLimit = 32, routeLimit = 2048;
const detachedKey = () => boardBrowserKey('detached-pty');
function validDetachedPty(value: unknown): value is DetachedPty {
  if (!value || typeof value !== 'object') return false;
  const { url, sid, epoch } = value as Partial<DetachedPty>;
  if (typeof sid !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(sid) ||
      sid === 'dock' || sid.startsWith('ed-') || sid.startsWith('attach_') ||
      typeof epoch !== 'number' || !Number.isSafeInteger(epoch) || epoch < 0 ||
      typeof url !== 'string' || url.length > routeLimit) return false;
  const u = URL.parse(url);
  return !!u && (u.protocol === 'https:' || u.protocol === 'http:') &&
    !u.username && !u.password && !u.search && !u.hash && u.href.replace(/\/$/, '') === url;
}

export function detachedPtys(): DetachedPty[] {
  const entries: DetachedPty[] = [];
  const raw = boardScope && store.get(detachedKey());
  if (!raw || raw.length > detachedLimit * (routeLimit + 128)) return entries;
  try {
    const saved: unknown = JSON.parse(raw);
    if (Array.isArray(saved)) for (let i = 0; i < Math.min(detachedLimit, saved.length); i++) {
      const e: unknown = saved[i];
      if (validDetachedPty(e)) entries.push({ url: e.url, sid: e.sid, epoch: e.epoch });
    }
  } catch {}
  return entries;
}

export function rememberDetachedPty(b?: CardBackend): void {
  const entry = b instanceof PtyBackend ? b.detachedRoute : undefined;
  if (!boardScope || !validDetachedPty(entry)) return;
  const entries = detachedPtys();
  const i = entries.findIndex(e => e.url === entry.url && e.sid === entry.sid);
  if (i !== -1) entries.splice(i, 1);
  entries.unshift(entry);
  if (entries.length > detachedLimit) entries.pop();
  store.set(detachedKey(), JSON.stringify(entries));
}

export function forgetDetachedPty(url: string, sid: string, epoch: number): void {
  if (!boardScope) return;
  const entries = detachedPtys();
  const i = entries.findIndex(e => e.url === url && e.sid === sid && e.epoch === epoch);
  if (i !== -1) { entries.splice(i, 1); store.set(detachedKey(), JSON.stringify(entries)); }
}

export function restoredAttachment(n: TermNode | AcpNode): BoardSessionAttachment | null | undefined {
  const a = n.sessionAttachment;
  if (a === undefined) return;
  return a && Number.isSafeInteger(a.epoch) && a.epoch >= 0 && typeof a.host === 'string' ? a : null;
}

export function captureCardSession(n: BoardNode, L?: LiveEntry): RemovedCardSession | undefined {
  if (n.kind !== 'term' && n.kind !== 'acp') return;
  const b = L?.backend;
  if (b instanceof AcpBackend) {
    const saved = carried(n.id, b);
    cacheCardDraft(n.id, saved.attachment, saved.draft);
    return saved;
  }
  if (b instanceof PtyBackend) {
    rememberDetachedPty(b);
    return { attachment: b.removalAttachment() };
  }
  return { attachment: restoredAttachment(n) ?? null };
}

export function restoreCardSession(n: BoardNode, saved?: RemovedCardSession): void {
  if (n.kind !== 'term' && n.kind !== 'acp') return;
  n._spawn = false;
  n.sessionAttachment = saved?.attachment ?? null;
  const draft = saved?.draft;
  if (!saved?.attachment || !draft?.target) return;
  takeAdoptedDraft(n.id, saved.attachment);   // the same draft, unless it was too large for the cache
  leaveDraft('card', draft.target, draft);
}
