import { SESS, watchSessions } from '../board/connection';
import { INFO } from '../board/rpc';
import { mountTerm } from '../canvas/cards';
import { AcpBackend, mountAcp } from '../cards/agent';
import { type AcpComposerDraft, hasComposerDraft, promptEntry, type PromptEntry } from '../cards/agent-prompts';
import { PtyBackend } from '../cards/terminal';
import { el, randomId } from '../core/dom';

export const OBS: Record<string, ObservedSession> = Object.create(null);
export type SessionRef = { sid: string; epoch: number; source: string };
export type SessionViewer = { node: TermNode | AcpNode; live: LiveEntry; detach(): void; reveal(): void };

// Detached drafts belong to this page and their bound incarnation, even
// while a session snapshot temporarily omits it.
const drafts = new Map<string, AcpComposerDraft>();
const panelDrafts = new Map<string, AcpComposerDraft>();

// Old incarnations may still be inspected after the same ID is reused. Only
// the exact match gets an editable composer; older snapshots are preview-only.
function takeViewerDraft(store: Map<string, AcpComposerDraft>, key: string, ref: SessionRef): AcpComposerDraft | undefined {
  const saved = store.get(key);
  store.delete(key);
  let retired: PromptEntry[] | undefined;
  for (const [k, draft] of store) {
    const target = draft.target;
    if (target?.sid !== ref.sid || target.source !== ref.source || target.epoch === ref.epoch) continue;
    retired ??= [];
    if (draft.text || draft.source) retired.push(promptEntry({ text: draft.text, source: draft.source }, target,
      draft.submissionId ? 'uncertain' : 'draft', draft.submissionId));
    if (draft.outbox) for (const entry of draft.outbox) retired.push(entry);
    store.delete(k);
  }
  return retired?.length ? { ...(saved ?? { text: '' }), outbox: [...(saved?.outbox ?? []), ...retired] } : saved;
}

// Mount the control, not a canvas card. Only the explicit observed-terminal
// action owns a helper process; a hub session is always borrowed.
function mountViewer(at: HTMLElement, node: TermNode | AcpNode, ref?: SessionRef, visible?: () => boolean): SessionViewer {
  const host = el('div', 'mesh-live k-' + node.kind), hdr = el('div', 'hdr'), body = el('div', 'body');
  hdr.append(el('i', 'dot'), el('span', 'badge')); host.append(hdr, body); at.append(host);
  const live: LiveEntry = { el: host, hdr, body, viewerVisible: visible };
  const key = ref && node.kind === 'acp' ? JSON.stringify([ref.source, ref.sid, ref.epoch]) : '';
  const store = visible ? panelDrafts : drafts;
  if (node.kind === 'acp') {
    mountAcp(node, live, ref, ref && takeViewerDraft(store, key, ref));
  } else mountTerm(node, live, ref?.epoch);
  const reveal = () => {
    if (visible?.() === false) return;
    if (live.backend instanceof AcpBackend) live.backend.reveal();
    else live.fitNow?.();
  };
  const focusLife = visible && node.kind === 'acp' ? new AbortController() : undefined;
  if (focusLife) {
    addEventListener('focus', reveal, { signal: focusLife.signal });
    document.addEventListener('visibilitychange', reveal, { signal: focusLife.signal });
  }
  return { node, live, reveal() {
    if (live.backend instanceof AcpBackend) live.backend.pausePromptQueue();
    reveal();
  }, detach() {
    focusLife?.abort();
    if (key && live.backend instanceof AcpBackend) {
      const draft = live.backend.composerDraft();
      if (hasComposerDraft(draft)) store.set(key, draft);
    }
    if (node.kind === 'term' && node._attach && live.backend instanceof PtyBackend) live.backend.closeObservedHelper();
    else live.backend?.dispose?.();
    live.ro?.disconnect(); clearTimeout(live.fitT); host.remove();
    // xterm queues its initial viewport sync even when disposed immediately.
    if (live.term) setTimeout(() => live.term!.dispose(), 0);
  } };
}

export function openObservedTerminal(at: HTMLElement, row: MeshRow): SessionViewer {
  return mountViewer(at, { id: 'attach_' + row.id + '_' + randomId(), name: row.title,
    x: 0, y: 0, w: 560, h: 520, kind: 'term', backend: 'pty', env: {}, _spawn: true, _attach: row.id });
}

function resolve(sid: string, epoch?: number, source?: string): SessionSummary {
  const s = Object.hasOwn(SESS, sid) && SESS[sid];
  if (!s || (source !== undefined && s.host !== source)) throw new Error('No hub session ' + sid + (source ? ' on ' + source : ''));
  if (epoch !== undefined && s.createdAt !== epoch) throw new Error('Session ' + sid + ' was replaced.');
  return s;
}
// The serving hub relays its remote ACP sessions too. A PTY control connects
// only to the serving host; an observed report alone is never a route.
function canAttach(s: SessionSummary): boolean { return s.kind === 'acp' || s.host === INFO?.host; }
const listings = { get hub(): Readonly<Record<string, SessionSummary>> { return SESS; }, get observed(): Readonly<Record<string, ObservedSession>> { return OBS; } };

export const sessionClient = {
  list: () => listings,
  canAttach,
  resolve,
  watch: watchSessions,
  attach(at: HTMLElement, ref: SessionRef, name?: string, visible?: () => boolean): SessionViewer {
    const s = resolve(ref.sid, ref.epoch, ref.source);
    if (!canAttach(s)) throw new Error('No session viewer on ' + s.host);
    const base = { id: s.sid, name: name ?? s.acp?.title ?? s.sid, x: 0, y: 0, w: 560, h: 520 };
    return mountViewer(at, s.kind === 'acp' ? { ...base, kind: 'acp', agent: s.acp?.agent || '', cwd: s.cwd || '' }
      : { ...base, kind: 'term', backend: 'pty', env: {} }, ref, visible);
  },
};
