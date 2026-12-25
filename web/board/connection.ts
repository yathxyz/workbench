import { boot } from './boot';
import { boardChanged, boardReplaced, changed, save, SAVE, saveNow, unsavedWork } from './persistence';
import { INFO, Rpc } from './rpc';
import { attnSeen, attnSignal, statusRender } from './shell-tools';
import { badgeOf, renderTree, updateTitle } from '../canvas/cards';
import { PLACE } from '../canvas/nodes';
import { ACP_BAD, AcpBackend, acpButton } from '../cards/agent';
import { agentDraftsUnsaved, dropDraftsOfGone, dropStoredAgentDrafts, storeAgentDrafts } from '../cards/agent-drafts';
import { ACP_FOLD_CHOICES } from '../cards/agent-items';
import { dbFlush } from '../cards/artifact';
import { PtyBackend } from '../cards/terminal';
import { labelUnsaved } from '../canvas/shapes';
import { $, clipboardHeld, el } from '../core/dom';
import { activeId, HUB_STARTED, live, nodeList, S, setHubStarted } from '../core/state';
import { appPath } from '../core/urls';
import { frWarnBeforeUnload } from '../pages/edwin';
import { keptWarnBeforeUnload } from '../pages/kept-aside';
import { toast } from '../shell/chrome';
import { runCommand, viewCommands } from '../shell/view-commands';
import { graphMesh, MESH_PANE, meshChanged, meshFlat, meshName, meshRender, OBS, obsPut, obsSess, obsWaits, sessObs } from '../views/agents';
import { renderRanger } from '../views/navigator';
import { renderOutline } from '../views/outline';
import { viewsUnsaved } from '../views/registry';
import { VIEW } from '../views/switch';

// ------------------------------------------------------------------ connection state, alert bar, sessions (30 §0)
export const backoff: (n: number) => number = n => { const d = Math.min(30000, 500 * 2 ** Math.min(n, 6)); return d / 2 + Math.random() * d / 2; };   // equal jitter
export const NET: NetState = { state: 'up', hub: null, tries: 0, probing: null, since: 0, timer: null };
export const WAKE = new Set<Wakeable>();   // parked until the network or the hub is back: PTY backends and the RPC socket, each with .wake()
// A top-level visit to a protected read lets the proxy choose how to sign in.
const INFO_PATH = appPath('/api/info');
const signIn = () => window.open(INFO_PATH, '_blank', 'noopener');
export const hhmm: (t: number) => string = t => new Date(t).toTimeString().slice(0, 5);
export function netKick(): Promise<void> | undefined { if (!INFO) return; return NET.probing || (NET.probing = netProbe().finally(() => { NET.probing = null; })); }
async function netProbe(): Promise<void> {
  let r: Response;
  try { r = await fetch(INFO_PATH, { redirect: 'manual', cache: 'no-store' }); } catch { return netSet(navigator.onLine === false ? 'offline' : 'down'); }
  if (r.type === 'opaqueredirect' || r.status === 401) return netSet('signed_out');
  if (r.status === 403) return netSet('forbidden');
  let info: DaemonInfo | null = null; if (r.ok) try { info = await r.json(); } catch {}
  if (!info) return netSet('down');
  const attachChanged = INFO?.attach !== info.attach || INFO?.host !== info.host;
  Object.assign(INFO!, info); hubSeen(info.hub); acpButton(); netSet('up');
  if (attachChanged) meshRender();
}
export function netSet(s: NetState['state']): void {
  const was = NET.state; NET.state = s; clearTimeout(NET.timer);
  if (s !== was) NET.since = Date.now();
  if (s === 'up') {
    if (was !== 'up') {
      NET.tries = 0; barClear('auth'); barClear('forbidden'); wakeAll();
      if (SAVE.paused === 'auth') { SAVE.paused = null; save(); dbFlush(); }
    }
  } else if (s === 'down' || s === 'offline') NET.timer = setTimeout(netKick, backoff(NET.tries++));
  else if (s === 'signed_out') {
    if (!SAVE.paused) SAVE.paused = 'auth';
    authBar();
    NET.timer = setTimeout(netKick, 5000);
  } else if (s === 'forbidden') { bar('forbidden', 'This account has no access to Workbench (403).', [['Retry', () => runCommand('wb-retry-connection')]]); NET.timer = setTimeout(netKick, 30000); }
  netChip();
}
export function authBar() {
  const since = changed() ? 'changes since ' + hhmm(NET.since) + ' are not saved yet' : 'nothing is lost yet';
  bar('auth', 'Signed out: ' + since + '.', [['Sign in', INFO_PATH], ['Reload (unsaved changes are lost)', () => { SAVE.leaving = true; location.reload(); }]]);
}
function wakeAll() { for (const w of [...WAKE]) w.wake(); }
// One persistent strip; only the highest-priority key shows. A string action starting with / is a link.
export const BARS: Record<string, BoardBar> = {}, BAR_ORDER = ['auth', 'forbidden', 'conflict', 'save', 'kept', 'hub', 'version'];
export function bar(key: string, text: string, actions: BoardBar['actions'] = []): void { BARS[key] = { text, actions }; barRender(); }
export function barClear(key: string): void { if (BARS[key]) { delete BARS[key]; barRender(); } }
function barRender() {
  const b = $('#bar')!, k = BAR_ORDER.find(x => BARS[x]);
  b.hidden = !k; if (!k) return;
  b.dataset.key = k; b.classList.toggle('bad', k !== 'save' && k !== 'version');
  $('.msg', b)!.textContent = BARS[k].text;
  $('.acts', b)!.replaceChildren(...BARS[k].actions.map(([label, act]) => {
    if (typeof act === 'string') { const a = el('a', '', label); a.href = act; a.target = '_blank'; a.rel = 'noopener'; return a; }
    const btn = el('button', '', label); btn.onclick = act; return btn;
  }));
}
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
function notifySessions() {
  if (sessNotifyQueued || !sessWatchers.size) return;
  sessNotifyQueued = true;
  // A full snapshot replaces the listing atomically for viewers, including an empty snapshot.
  queueMicrotask(() => { sessNotifyQueued = false; for (const { refresh } of sessWatchers) refresh(); });
}
function sessChanged(sid: string): void { if (S?.nodes[sid]) { updateTitle(S.nodes[sid]); live[sid]?.backend?.refresh?.(); } if (MESH_PANE.node?.id === sid) live.$agents?.backend?.refresh?.(); clearTimeout((sessChanged as SessTimerFn).t); (sessChanged as SessTimerFn).t = setTimeout(sessShown, 250); }
// The Folders tree, the outline and the navigator show each agent card's state (30 §1.6): redraw them only when one
// changed, since a running card's info arrives every 500 ms and a redraw replaces the rows under the pointer.
type SessTimerFn = typeof sessChanged & { t?: number };
type SessShownFn = typeof sessShown & { last?: string };
export function sessShown(): void {
  statusRender(); meshRender(); graphMesh();
  const shown = S ? nodeList().filter(n => n.kind === 'acp').map(n => n.id + ' ' + badgeOf(n) + ' ' + SESS[n.id]?.state + ' ' + (SESS[n.id] && sessObs(SESS[n.id])?.state)).join('\n')
    + '\n' + meshFlat().filter(obsWaits).map(r => r.id + ' ' + r.sess?.sid + ' ' + r.state + ' ' + r.title).join('\n') : '';   // the Attention list names these too (F-A47)
  if (shown === (sessShown as SessShownFn).last) return;
  (sessShown as SessShownFn).last = shown; renderTree();
  if (VIEW === 'outline') renderOutline(); else if (VIEW === 'ranger') renderRanger();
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
export function sessPut(x: SessionSummary | undefined, previous = x && SESS[x.sid]): void {
  if (!x?.sid || TOMBS.has(x.sid + ' ' + x.createdAt)) return;
  // It was forgotten while /rpc was away, and its own socket still had this on the way.
  if (RPC_LISTED.get(x.sid + ' ' + x.createdAt) === false) return;
  // A session made again under its id, or one the hub could not read at its start, has a later createdAt: this summary is of the one before.
  // Where the earlier one is right again, because its journal could be read after all, the list in `sessions` says so and is taken as it is.
  if (x.createdAt < SESS[x.sid]?.createdAt) return sessChanged(x.sid);
  x = latestSummary(previous, x);
  const choices = ACP_FOLD_CHOICES.get(x.sid);
  if (choices && (choices.epoch !== x.createdAt || choices.host !== x.host)) ACP_FOLD_CHOICES.delete(x.sid);
  SESS[x.sid] = x; sessChanged(x.sid); attnSignal(x.sid, previous?.state, x.state);
  notifySessions();
  // Without a card that signal has no name: the harness's own record of the session has one (F-A47).
  const o = x.kind === 'acp' && ACP_BAD.has(x.state) && !S?.nodes[x.sid] ? Object.values(OBS).find(o => obsSess(o) === x) : undefined;
  if (o) attnSignal(o.id, previous?.state, x.state, meshName(o));
}
type RpcEventHandlers = { [K in HubMsg['t']]?: (m: Extract<HubMsg, { t: K }>) => void };
export const RPC_EVENTS: RpcEventHandlers = {
  hub: m => hubStatus(m),
  sessions: m => {
    const was: Record<string, SessionSummary> = {}; for (const k in SESS) { was[k] = SESS[k]; delete SESS[k]; }
    for (const k of RPC_LISTED.keys()) RPC_LISTED.set(k, false);
    for (const x of m.sessions || []) RPC_LISTED.set(x.sid + ' ' + x.createdAt, true);
    (m.sessions || []).forEach(x => sessPut(x, was[x.sid]));
    dropDraftsOfGone();
    for (const sid of ACP_FOLD_CHOICES.keys()) if (!SESS[sid]) {
      ACP_FOLD_CHOICES.delete(sid);
      const b = live.$agents?.backend;
      if (b instanceof AcpBackend && b.n.id === sid) b.transcript?.forgetChoices();
    }
    statusRender(); meshChanged(); // a reconnect can replace the last surviving session with an empty list
    notifySessions();
  },
  session: m => { RPC_LISTED.set(m.session.sid + ' ' + m.session.createdAt, true); sessPut(m.session); },
  gone: m => {
    TOMBS.add(m.sid + ' ' + m.epoch);
    if (ACP_FOLD_CHOICES.get(m.sid)?.epoch === m.epoch) ACP_FOLD_CHOICES.delete(m.sid);
    if (SESS[m.sid]?.createdAt === m.epoch) { delete SESS[m.sid]; notifySessions(); }
    live[m.sid]?.backend?.goneElsewhere?.(m.epoch); if (MESH_PANE.node?.id === m.sid) live.$agents?.backend?.goneElsewhere?.(m.epoch); sessChanged(m.sid);
    const attach = live.$agentsAttach?.backend;
    if (attach instanceof PtyBackend && attach.n.id === m.sid) attach.goneElsewhere(m.epoch);
  },
  board: m => boardChanged(m.etag),
  observed: m => { const was: Record<string, SessionState> = {}; for (const k in OBS) { was[k] = OBS[k].state; delete OBS[k]; } (m.sessions || []).forEach(o => obsPut(o, was[o.id])); meshChanged(); },
  observed_put: m => obsPut(m.session),
  observed_gone: m => { delete OBS[m.oid]; meshChanged(); },
};
// F-A67: this program's build, filled in by nix/web.nix, against the one the server serves now. The page never reloads by itself.
const BUILD = '@WB_WEB_BUILD@';
let putOff = '';   // the build whose notice was put off in this tab
function versionSeen(build: string): void {
  if (build === BUILD || build === putOff) return barClear('version');
  bar('version', 'Workbench has a new version. This page still runs the one before it.',
    [['Reload', () => location.reload()], ['Later', () => { putOff = build; barClear('version'); }]]);
}
// Hub status (30 §3.3).
function hubStatus(m: Extract<HubMsg, { t: 'hub' }>): void {
  const was = NET.hub?.status; NET.hub = m;
  if (m.webBuild) versionSeen(m.webBuild);
  if (m.status === 'down') bar('hub', 'The Workbench hub is down: shells and agents are unavailable.');
  else if (m.status === 'incompatible') bar('hub', 'The hub is older than this web version. Restart workbench-hub (this ends all shells and agents).');
  else if (m.status === 'up' && (was === 'down' || was === 'incompatible')) { barClear('hub'); for (const w of [...WAKE]) if (w.waitHub) w.wake(); netKick(); }
  netChip();
}
function hubSeen(hub: DaemonInfo['hub']): void {
  if (!hub?.startedAt) return;   // a probe while the hub is down must not forget the start time its return is compared with
  if (HUB_STARTED && hub.startedAt !== HUB_STARTED) toast('The Workbench hub restarted at ' + hhmm(hub.startedAt) + ': shells and agents ended. Enter restarts a shell; ↻ revives an agent.', 12000, S && nodeList().some(n => n.kind === 'acp') ? ['Revive all agents', () => runCommand('wb-revive-all-agents')] : undefined);   // F-A14
  setHubStarted(hub.startedAt);
}
function netChip(): void {
  const c = $('#st-net'); if (!c) return;
  const s = NET.state, h = NET.hub?.status;
  const [text, cls, title]: [string, string, string] | [null, undefined?, undefined?] =
    s === 'down' || s === 'offline' ? ['reconnecting…', 'warn', (s === 'offline' ? 'Offline' : 'Server unreachable') + ' since ' + hhmm(NET.since)] :
    s === 'signed_out' ? ['signed out', 'bad', 'Click to sign in (opens a new tab)'] :
    s === 'forbidden' ? ['no access', 'bad', 'This account has no access to Workbench (403)'] :
    h === 'down' ? ['hub down', 'bad', 'The Workbench hub is down'] :
    h === 'incompatible' ? ['hub needs restart', 'bad', 'The hub is older than this web version'] :
    NET.hub?.stale ? ['⟳', 'dim', 'hub update pending; restart workbench-hub when convenient (ends all sessions)'] : [null];
  c.hidden = !text; if (!text) return;
  c.textContent = text; c.className = 'stc ' + cls; c.title = title;
  c.onclick = s === 'signed_out' ? signIn : null;
}
// Boot fetches (30 §2.2): a manual redirect is how an expired sign-in shows up.
export const BOARD_SCOPE_HEADER = 'X-Workbench-Board-Scope';
export interface BootFetched<T> { body: T; etag: string | null; scope: string | null }
export async function bootFetch<T = unknown>(path: string): Promise<BootFetched<T>> {   // throws {kind, status?}
  let r: Response; try { r = await fetch(appPath(path), { redirect: 'manual', cache: 'no-store' }); } catch { throw { kind: 'net' }; }
  if (r.type === 'opaqueredirect' || r.status === 401) throw { kind: 'signed_out' };
  if (r.status === 403) throw { kind: 'forbidden' };
  if (!r.ok) throw { kind: 'http', status: r.status };
  if (!/^application\/json\b/i.test(r.headers.get('content-type') || '')) throw { kind: 'not_json' };
  try { return { body: await r.json(), etag: r.headers.get('ETag'), scope: r.headers.get(BOARD_SCOPE_HEADER) }; } catch { throw { kind: 'not_json' }; }
}
export let bootTries = 0, bootTimer: number | null = null;
export function resetBootTries(): void { bootTries = 0; }
export function bootScreen(e: BootError): void {
  const m = $('#boot-msg')!, retry = () => { clearInterval(bootTimer); m.hidden = true; boot(); };
  const auto = e.kind === 'net' || (e.kind === 'http' && e.status! >= 500);
  const [title, text, acts]: [string, string, [string, () => void][]] =
    e.kind === 'signed_out' ? ['Signed out', 'Sign in, then retry to open the board.', [['Sign in', signIn], ['Retry', retry]]] :
    e.kind === 'forbidden' ? ['No access', 'This account has no access to Workbench (403).', [['Retry', retry]]] :
    e.kind === 'not_json' ? ['Not a board', 'The server answered with something that is not a board. Nothing was changed.', [['Retry', retry]]] :
    e.kind === 'format' ? ['Unknown board', `Board format not recognised (v=${e.v}); nothing was changed.`, [['Retry', retry]]] :
    auto ? ['Workbench server unreachable', '', [['Retry now', retry]]] :
    ['Error ' + e.status, 'The server refused to load the board.', [['Retry', retry]]];
  m.dataset.kind = e.kind; $('h2', m)!.textContent = title; $('p', m)!.textContent = text;
  $('.acts', m)!.replaceChildren(...acts.map(([label, fn]) => { const b = el('button', '', label); b.onclick = fn; return b; }));
  m.hidden = false; clearInterval(bootTimer);
  if (auto) {
    let left = Math.ceil(backoff(bootTries++) / 1000);
    const tick = () => { if (left <= 0) return retry(); $('p', m)!.textContent = `Retrying in ${left--} s.`; };
    tick(); bootTimer = setInterval(tick, 1000);
  }
}
export function copyText(text: string): void {
  if (clipboardHeld()) return;
  const ok = () => toast('Copied: ' + text);
  try { navigator.clipboard.writeText(text).then(ok, () => toast(text, 6000)); } catch { toast(text, 6000); }
}
let askCb: ((v: string) => void) | null = null, askCancel: (() => void) | undefined, askOwner: HTMLElement | null = null;
export interface AskChoices {
  read: () => string[];
  watch: (refresh: () => void, life: AbortSignal) => void;
}
let askChoices: { read: AskChoices['read']; life: AbortController } | undefined;
function finishAsk(): void {
  const box = $('#ask')!, restore = box.contains(document.activeElement);
  box.hidden = true; askCb = null; askCancel = undefined;
  if (askChoices) {
    askChoices.life.abort();
    askChoices = undefined;
    $('#ask-in')!.removeAttribute('list');
    $('#ask-options')!.replaceChildren();
  }
  const owner = askOwner; askOwner = null;
  if (restore && owner?.isConnected && !owner.closest('[hidden], [inert]')) owner.focus({ preventScroll: true });
  if (box.contains(document.activeElement)) (document.activeElement as HTMLElement).blur();
}
export function cancelAsk(): void {
  if (!askCb) return;
  const cancel = askCancel; finishAsk(); cancel?.();
}
export function ask(label: string, value: string | null | undefined, cb: (v: string) => void, options?: { raw?: boolean; cancel?: () => void; choices?: AskChoices }): void {
  cancelAsk();
  askOwner = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  $('#ask-label')!.textContent = label; const i = $<HTMLInputElement>('#ask-in')!; i.value = value || '';
  askCancel = options?.cancel;
  if (options?.choices) {
    const { read, watch } = options.choices, life = new AbortController(), list = $('#ask-options')!;
    askChoices = { read, life };
    watch(() => list.replaceChildren(...read().map(id => new Option(id, id))), life.signal);
    i.setAttribute('list', 'ask-options');
  }
  askCb = input => { const v = options?.raw ? input : input.trim(); if (v || options?.cancel) cb(v); };
  $('#ask')!.hidden = false; i.focus(); i.select();
}

export function registerConnection(): void {
  viewCommands.register('wb-retry-connection', 'Retry the Workbench connection.', async () => { await netKick(); }, undefined, () => NET.state !== 'up');
  addEventListener('online', () => { wakeAll(); netKick(); });
  addEventListener('focus', () => { Rpc.active(); if (NET.state !== 'up') netKick(); const L = live[activeId!]; if (L?.term) L.backend?.resize?.(L.term.cols, L.term.rows); L?.backend?.maybeSeen?.(); });
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') { attnSeen(); Rpc.active(); wakeAll(); if (NET.state !== 'up') netKick(); live[activeId!]?.backend?.maybeSeen?.(); } else { Rpc.look(true); saveNow(); } });
  addEventListener('beforeunload', e => {
    const leaving = SAVE.leaving; SAVE.leaving = false;   // a page that stays asks again next time
    if (!leaving) saveNow();
    // One line for each part of the page that can lose something.
    const lost = frWarnBeforeUnload(leaving)
      || keptWarnBeforeUnload()
      || labelUnsaved()
      || viewsUnsaved()
      || agentDraftsUnsaved(leaving && !boardReplaced())
      || (!leaving && unsavedWork());
    if (lost) { e.preventDefault(); e.returnValue = ''; }
  });
  addEventListener('pagehide', storeAgentDrafts);
  addEventListener('pageshow', e => { if (e.persisted) dropStoredAgentDrafts(); });   // the browser kept this page whole
  $('#ask-form')!.addEventListener('submit', e => {
    e.preventDefault();
    const input = $<HTMLInputElement>('#ask-in')!, cb = askCb;
    let value = input.value;
    const choices = askChoices?.read();
    if (choices && !choices.includes(value)) {
      let match: string | undefined;
      for (const id of choices) if (id.startsWith(value)) {
        if (match !== undefined) { match = undefined; break; }
        match = id;
      }
      if (match === undefined) {
        input.setCustomValidity('Choose a listed value or enter a unique prefix.');
        input.reportValidity(); input.setCustomValidity('');
        return;
      }
      value = match;
    }
    finishAsk(); cb?.(value); PLACE.at = null;
  });
}
