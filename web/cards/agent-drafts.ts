import { RPC_LISTED, SESS, TOMBS } from '../board/session-facts';
import { boardBrowserKey, boardScope } from '../board/persistence';
import { frSession } from '../pages/edwin';
import { ACP_COMPOSERS } from './agent';
import { type AcpComposerDraft, hasComposerDraft, joinDrafts, type PromptTarget } from './agent-prompts';

// ---- what was written to an agent and not sent (F-A68)
// A session can have a composer in each of these places, with words of its own.
export type ComposerPlace = 'card' | 'agents' | 'panel';
interface Held { place: ComposerPlace; target?: PromptTarget; draft: AcpComposerDraft }
// What no composer on the page holds now: it was left with a session viewer, or is from before a reload of the tab.
const away = new Map<string, Held>();
const keyOf = (place: ComposerPlace, t: PromptTarget) => JSON.stringify([place, t.source, t.sid, t.epoch]);
const storageKey = () => boardBrowserKey('agent-drafts');

export function leaveDraft(place: ComposerPlace, target: PromptTarget, draft: AcpComposerDraft): void {
  if (!hasComposerDraft(draft)) return;
  const key = keyOf(place, target);
  away.set(key, { place, target, draft: joinDrafts(away.get(key)?.draft, draft) });
}
export function takeDraft(place: ComposerPlace, target: PromptTarget): AcpComposerDraft | undefined {
  const key = keyOf(place, target), held = away.get(key);
  away.delete(key);
  return held?.draft;
}

// A session that was forgotten or replaced takes no words any more, and its composer shows none.
const over = ({ sid, epoch, source }: PromptTarget) => TOMBS.has(sid + ' ' + epoch) || RPC_LISTED.get(sid + ' ' + epoch) === false || !!SESS[sid] && (SESS[sid].createdAt !== epoch || SESS[sid].host !== source);
export const waitingCards = (): PromptTarget[] => [...away.values()].filter(h => h.place === 'card').map(h => h.target!);
// What waits for the session of card SID to answer, of the one it is attached to where it is: the card is taken off the board before that.
export function takeWaitingDraft(sid: string, a: BoardSessionAttachment | null): AcpComposerDraft | undefined {
  let draft: AcpComposerDraft | undefined;
  for (const t of waitingCards()) if (t.sid === sid && (!a || t.epoch === a.epoch && t.source === a.host)) {
    const taken = takeDraft('card', t);
    if (!over(t)) draft = taken;
  }
  return draft;
}
// The hub is up and has listed its sessions: words for one that is not among them have nowhere to go.
export function dropDraftsOfGone(): void {
  for (const [key, { target }] of away) if (!SESS[target!.sid] || over(target!)) away.delete(key);
}
function held(): Held[] {
  const all = [...away.values()].filter(h => !over(h.target!));
  for (const b of ACP_COMPOSERS.values()) {
    const draft = b.composerDraft();
    if (!b.gone && hasComposerDraft(draft) && !(draft.target && over(draft.target))) all.push({ place: b.place, target: draft.target, draft });
  }
  return all;
}
const write = (all: Held[]): boolean => !!boardScope && all.every(h => h.target) && frSession.set(storageKey(), JSON.stringify(all));

// Whether leaving the page now loses some of it. A reload brings it back; closing the tab does not, and the page cannot
// tell the two apart, except for the reload that the program does itself: LEAVING.
export function agentDraftsUnsaved(leaving: boolean): boolean {
  const all = held();
  if (!all.length || !leaving) return !!all.length;
  const kept = write(all);
  frSession.del(storageKey());   // only tried: the page is still here
  return !kept;
}
// The tab's storage holds it from the moment the page goes until the next page of this board has it.
export function storeAgentDrafts(): void {
  const all = held().filter(h => h.target);
  if (all.length) write(all);
}
export function dropStoredAgentDrafts(): void { if (boardScope) frSession.del(storageKey()); }
export function loadAgentDrafts(): void {
  const stored = boardScope && frSession.get(storageKey());
  if (!stored) return;
  frSession.del(storageKey());
  try { for (const h of JSON.parse(stored) as Held[]) leaveDraft(h.place, h.target!, h.draft); } catch (e) { console.warn('agent-drafts', e); }
}
