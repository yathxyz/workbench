// Session facts from /rpc: sessions replaces, session upserts, gone deletes and leaves a tombstone (§3.5.3).
export const SESS: Record<string, SessionSummary> = {}, TOMBS = new Set<string>();
// Whether the newest list on /rpc still has a session that /rpc has told of, by its id and createdAt. One known only from its own socket is not in here.
export const RPC_LISTED = new Map<string, boolean>();
const sessWatchers = new Set<{ refresh: () => void }>();
let sessNotifyQueued = false;
export function watchSessions(refresh: () => void, life: AbortSignal): void {
  if (life.aborted) return;
  const watcher = { refresh };
  sessWatchers.add(watcher);
  life.addEventListener('abort', () => sessWatchers.delete(watcher), { once: true });
  refresh();
}
export function notifySessions() {
  if (sessNotifyQueued || !sessWatchers.size) return;
  sessNotifyQueued = true;
  // A full snapshot replaces the listing atomically for viewers, including an empty snapshot.
  queueMicrotask(() => { sessNotifyQueued = false; for (const { refresh } of sessWatchers) refresh(); });
}
// /acp and /rpc preserve publication order separately, not relative to one another.
// Compare only the same ACP incarnation. A later publication can report a recovered journal.
export function latestSummary(previous: SessionSummary | null | undefined, next: SessionSummary): SessionSummary {
  if (previous?.acp && next.acp && previous.sid === next.sid && previous.host === next.host && previous.createdAt === next.createdAt &&
      next.updatedAt <= previous.updatedAt && next.acp.headSeq <= previous.acp.headSeq &&
      (next.updatedAt < previous.updatedAt || next.acp.headSeq < previous.acp.headSeq)) return previous;
  return next;
}
// wb-web adds the title to a publication and tells a new one on /rpc alone: of the same publication, that title is the later.
export function acpSummary(previous: SessionSummary | null | undefined, next: SessionSummary): SessionSummary {
  const told = SESS[next.sid];
  if (told?.acp && next.acp && told.host === next.host && told.createdAt === next.createdAt &&
      told.updatedAt === next.updatedAt && told.acp.headSeq === next.acp.headSeq) next = { ...next, title: told.title };
  return latestSummary(previous, next);
}
