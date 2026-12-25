import { SESS } from './session-facts';
import { INFO } from './rpc';
import { AGENT_TOOLS, findNode, n0, pulse, str } from './tools';
import { termLines } from '../canvas/camera';
import { addNode, confirmSessionKill, jumpNode, viewCenterWorld } from '../canvas/nodes';
import { tagFilter, tagsOf } from '../canvas/tags';
import { ACP_BAD, adoptOrphan, agentLabel } from '../cards/agent';
import { detachedPtys, type DetachedPty } from '../cards/session-undo';
import { $, el, uid } from '../core/dom';
import { activeId, childrenOf, live, nodeList, pathOf, S, today } from '../core/state';
import { toast } from '../core/toast';
import { freeSpot } from '../pages/links';
import { allHosts, fsHostId, hFetch, hostByName, hostByUrl, HOSTCONN, processHost } from '../places/filesystem';
import { FOCUS, focusOpen } from '../places/focus';
import { ovlOff } from '../places/ring';
import { ask } from '../shell/ask';
import { MODE } from '../shell/chrome';
import { cmd } from '../shell/palette';
import { runCommand, viewCommands } from '../shell/view-commands';
import { atWork, meshBad, meshDoing, meshFlat, meshName, meshOpen, meshWants, OBS, obsWaits, sessObs } from '../views/agents';
import { addrOf, backlinksOfTitle, FS_PREFIX, journalOpen, journalStep, linkEntity, linksLoad, linkTargets, notesLoad } from '../views/navigator';
import { RV, rvQueue } from '../views/review';
import { setView } from '../views/switch';

// ---- shells by address: the shell_* tools and commands act on a board shell (a path) or the active one.
/* The shell a shell_* tool acts on: its card, its host and its address. */
interface ShellTarget { n: TermNode; h: Host | null; addr: string }
export function shellRef(p: string | undefined): ShellTarget {
  const n = p ? findNode(p) : activeId && S.nodes[activeId];
  if (!n || n.kind !== 'term') throw new Error('no shell at ' + (p || '(active)'));
  const h = processHost(n);
  if (h?.url === null) throw new Error('Unknown host @' + h.name);
  return { n, h, addr: addrOf(n) };
}
export async function shellLogs(r: ShellTarget, lines: number): Promise<string> {
  if (r.n.backend === 'pty') { try { const j = await (await hFetch(r.h, '/api/pty/' + r.n.id + '/capture?lines=' + lines)).json(); if (j.text != null) return j.text; } catch {} }
  const L = live[r.n.id]; return L?.term ? termLines(L, lines).join('\n') : '(not a running shell)';
}
/* What /api/status answers: a host's health. */
interface HostStatusReply {
  host: string; load?: number[]; mem?: { available: number; total: number }; disk?: { free: number; total: number }; uptime?: number | null;
  sessions?: { alive?: number };
  units: { error?: string; active: number; total: number; failed: number; failedNames?: string[] };
}

function availableOrphan(s: SessionSummary | undefined): s is SessionSummary {
  // Dock, viewer attachments and edwind's own PTYs must never become cards.
  return !!s?.alive && !S.nodes[s.sid] && s.sid !== 'dock' && !s.sid.startsWith('ed-') && !(s.kind === 'pty' && s.sid.startsWith('attach_'));
}
const routedOrphanPrefix = 'orphan:routed:';
const routedOrphanKey = (e: DetachedPty) => routedOrphanPrefix + JSON.stringify([e.url, e.sid, e.epoch]);
const routedSidOccupied = (sid: string) => !!S.nodes[sid] || !!S.manual?.frames[sid] || !!live[sid];
function adoptRoutedOrphan(e: DetachedPty): void {
  if (routedSidOccupied(e.sid)) return toast('A card already uses that session id.');
  const host = hostByUrl(e.url, true);
  if (!host.url) return toast('This shell’s route is no longer configured on the board.');
  const c = viewCenterWorld(), w = 560, h = 320;
  const n = addNode({ id: e.sid, kind: 'term', backend: 'pty', name: 'shell @' + host.name, env: {},
    ...freeSpot(c.x - w / 2, c.y - h / 2, w, h), w, h, in: null, hostUrl: host.url,
    sessionAttachment: { host: '', hostUrl: e.url, epoch: e.epoch }, adopted: true, _spawn: false });
  jumpNode(n);
}
// the status line: counts that are each a click to the matching place; the Attention query lists the same items
export function attnItems(): RgEntry[] {
  const items: RgEntry[] = [];
  for (const h of allHosts()) if (HOSTCONN[h.url]?.down) items.push({ key: FS_PREFIX + '@' + fsHostId(h) + ':~', name: '@' + h.name + ' unreachable', kind: 'iattn', attn: 'bad', dir: false, meta: 'host down', go: () => runCommand('wb-host-reconnect', h.url) });
  for (const n of nodeList()) if (n.kind === 'term' && live[n.id]?.backend?.dead && live[n.id].backend!.exitReason !== 'hub_restart') items.push({ key: n.id, name: n.name + ' ended', kind: 'iattn', attn: 'bad', n, dir: false, meta: 'shell exited' });
  for (const n of nodeList()) if (n.kind === 'term' && live[n.id]?.backend?.parked) items.push({ key: n.id, name: n.name + ' parked', kind: 'iattn', attn: 'bad', n, dir: false, meta: 'host unreachable' });
  for (const n of nodeList()) {   // agent cards, from the session feed (§3.4.6)
    const s = n.kind === 'acp' && SESS[n.id], a = (s as SessionSummary | undefined)?.acp, it = { key: n.id, kind: 'iattn', n, dir: false };
    if (!s) continue;
    if (s.state === 'waiting_permission') items.push({ ...it, name: n.name + ' needs permission', attn: 'bad', meta: a?.pending?.find(p => p.kind === 'permission')?.title || '' });
    else if (s.state === 'waiting_input') items.push({ ...it, name: n.name + ' asks a question', attn: 'bad', meta: a?.pending?.[0]?.title || '' });
    else if (s.state === 'error') items.push({ ...it, name: n.name + ' failed', attn: 'bad', meta: s.fault?.message || a?.last?.error?.message || a?.last?.outcome || '' });
    // The hub calls a session finished when its turn is over; the server's look at its harness and host knows of work it left running.
    else if (s.state === 'done' && !atWork(sessObs(s)?.status)) items.push({ ...it, name: n.name + ' finished', attn: '', meta: agentLabel(n.agent) });
  }
  const det = agentsDetached().length; if (det) items.push({ key: 'attn:detached', name: det + ' agent' + (det === 1 ? '' : 's') + ' detached', kind: 'iattn', attn: '', dir: false, meta: 'Enter: revive all', go: () => runCommand('wb-revive-all-agents') });   // F-A14
  if (S) for (const s of Object.values(SESS)) if (availableOrphan(s))
    items.push({ key: 'orphan:' + s.sid, name: (s.kind === 'acp' ? agentLabel(s.acp?.agent) : s.pty?.fg?.comm || 'shell') + ' running without a card', kind: 'iattn', attn: 'bad', dir: false, meta: s.cwd || '', go: () => runCommand('wb-adopt-orphan', 'orphan:' + s.sid) });
  for (const e of detachedPtys()) if (!routedSidOccupied(e.sid)) {
    const key = routedOrphanKey(e);
    items.push({ key, name: `Detached routed shell ${e.sid}`, kind: 'iattn', attn: 'bad', dir: false, meta: e.url, go: () => runCommand('wb-adopt-orphan', key) });
  }
  for (const r of meshFlat().filter(obsWaits))   // F-A47: a session some harness reports; an agent card that waits is listed above. In a card, the card is the place
    items.push({ key: 'obs:' + r.id, name: meshName(r) + ' ' + meshWants(r.state), kind: 'iattn', attn: 'bad', dir: false, meta: '@' + r.host + ' · ' + meshDoing(r), ...(r.card ? { n: r.card } : { go: () => meshOpen(r.id) }) });
  const due = RV.loaded ? rvQueue().dueNow.length : 0; if (due) items.push({ key: 'attn:review', name: due + ' card' + (due === 1 ? '' : 's') + ' due', kind: 'iattn', attn: '', dir: false, meta: 'review', go: () => runCommand('wb-view-review') });
  return items;
}
export function attnList(): RgEntry[] { return attnItems(); }
// F-A14: agent cards whose session ended but can be revived (after a hub restart), and ↻ on every one of them.
export function agentsDetached(): BoardNode[] { return S ? nodeList().filter(n => { const s = n.kind === 'acp' && SESS[n.id]; return !!s && !s.alive && !!s.acp?.revivable; }) : []; }
export function reviveAll(): void {
  const ns = agentsDetached(); if (!ns.length) return toast('No detached agent to revive.');
  let k = 0; for (const n of ns) { const b = live[n.id]?.backend; if (b?.revive) { b.revive(); k++; } }
  toast(`Reviving ${k} agent${k === 1 ? '' : 's'}` + (k < ns.length ? ` (${ns.length - k} not open in this tab)` : '') + '.');
}
// F-A12: the out-of-page signal. An agent card whose session turns bad while this page is hidden counts in the title
// ("(N) "), in the app badge where there is one, and in a notification tagged with its sid, whose click focuses this
// page (or opens one) at the card full screen. Seen again when the page is visible. Desktop only for v1.
export const ATTN_SIG = { unseen: new Set<string>(), finished: 0, base: document.title };
export function attnSignal(sid: string, was: SessionState | undefined, now: SessionState, name = S?.nodes[sid]?.kind === 'acp' ? S.nodes[sid].name : ''): void {
  if (!name || was === undefined || ACP_BAD.has(was) || !ACP_BAD.has(now) || !document.hidden || MODE.v === 'phone' || ATTN_SIG.unseen.has(sid)) return;   // once per card until the page is seen
  ATTN_SIG.unseen.add(sid); attnTitle();
  try { (navigator as Navigator & { setAppBadge?: (n: number) => Promise<void> }).setAppBadge?.(ATTN_SIG.unseen.size)?.catch(() => {}); } catch {}
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted' || !navigator.serviceWorker) return;
  navigator.serviceWorker.ready.then(r => r.showNotification(`${name} ${meshWants(now)}`, { tag: sid, body: 'Workbench · ' + (INFO?.host || location.host), data: { sid } })).catch(() => {});
}
export function attnTitle(): void { const k = ATTN_SIG.unseen.size + ATTN_SIG.finished; document.title = (k ? `(${k}) ` : '') + ATTN_SIG.base; }
export function attnSeen(): void {
  if (!ATTN_SIG.unseen.size) return;
  ATTN_SIG.unseen.clear(); attnTitle();
  try { (navigator as Navigator & { clearAppBadge?: () => Promise<void> }).clearAppBadge?.()?.catch(() => {}); } catch {}
}
// A notification's click (sw.ts posts {t:'focus', sid}, or opens /?focus=SID): the card full screen.
export function attnFocus(sid: string | null): void { attnSeen(); const n = sid && S?.nodes[sid]; if (n) focusOpen(n); else if (sid && OBS[sid]) meshOpen(sid); }
export function attnCount(): number { try { return attnItems().length; } catch { return 0; } }
// Cards that need a look; one kept in the hidden scratch overlay waits there until the overlay is shown.
const attnCards = () => attnItems().filter(it => it.attn === 'bad' && it.n && S.nodes[it.n.id] && it.n.kind !== 'frame' && !ovlOff(S.nodes[it.n.id]));
export function attnBad(): Set<string> { try { return new Set(attnCards().map(it => it.n!.id)); } catch { return new Set(); } }
// F-A15 (leader !): the next card that needs a look, after the active one, in Attention's order. Non-card items stay in the
// Attention list: stepping must not open or adopt anything.
export function attnNext(only?: (n: BoardNode) => boolean) {
  const items = attnCards().filter(it => !only || only(S.nodes[it.n!.id]));
  if (!items.length) return toast(attnCount() ? 'No card needs a look; the Attention list (palette: Attention) has the rest.' : 'Nothing needs a look.');
  const i = items.findIndex(it => it.n!.id === (FOCUS.cur || activeId)), it = items[(i + 1) % items.length], n = S.nodes[it.n!.id];
  if (MODE.v === 'phone') focusOpen(n);   // F-A13
  else jumpNode(n);
  toast(`${it.name} (${items.indexOf(it) + 1} of ${items.length})`);
}
export function statusCounts(): StatusCounts {
  const hosts = allHosts(), down = hosts.filter(h => HOSTCONN[h.url]?.down).length;
  const acps = nodeList().filter(n => n.kind === 'acp'), st = (n: BoardNode) => SESS[n.id]?.state;
  const agents = nodeList().filter(n => n.kind === 'term' && n.backend === 'pty' && tagsOf(n).includes('agent') && !live[n.id]?.backend?.dead).length + acps.filter(n => st(n) && st(n) !== 'exited' && st(n) !== 'detached').length;
  const waiting = acps.filter(n => ACP_BAD.has(st(n))).length;
  const due = RV.loaded ? rvQueue().dueNow.length : null;
  const mesh = INFO?.mesh ? meshFlat().filter(r => r.live) : [];
  return { hosts: hosts.length, down, agents, waiting, mesh: mesh.length, meshWaiting: mesh.filter(meshBad).length, due };
}
export function statusRender(): void {
  const box = $('#st-host'); if (!box) return;
  const c = statusCounts(); box.replaceChildren();
  const add = (text: string, title: string, cls: string, fn: (e: MouseEvent) => void) => { const b = el('button', 'stc' + (cls ? ' ' + cls : ''), text); b.title = title; b.onclick = fn; box.append(b); };
  if (c.hosts) add((c.hosts - c.down) + '/' + c.hosts + ' hosts', 'Hosts from hosts.json: reachable / all. Click: the navigator root lists them.', c.down ? 'bad' : '', () => runCommand('wb-show-hosts'));
  add('✦ ' + c.agents + (c.waiting ? ' · ' + c.waiting + ' waiting' : ''), c.agents + ' agent card(s) and shell(s) running an agent' + (c.waiting ? ', ' + c.waiting + ' waiting for you. Click: the next waiting card (F-A15).' : '. Click: filter the canvas by #agent.'), c.waiting ? 'bad' : '', () => {
    runCommand(c.waiting ? 'wb-next-waiting-agent' : 'wb-show-agent-cards');
  });
  if (INFO?.mesh) add('mesh ' + c.mesh + (c.meshWaiting ? ' · ' + c.meshWaiting + ' waiting' : ''), c.mesh + ' agent session(s) on the hosts of the mesh' + (c.meshWaiting ? ', ' + c.meshWaiting + ' waiting for you' : '') + '. Click: the Agents view (F-A48).', c.meshWaiting ? 'bad' : '', () => runCommand('wb-show-mesh-attention'));
  if (c.due != null) add('▦ ' + c.due, c.due + ' flashcard(s) due. Click: review.', c.due ? 'warn' : '', () => runCommand('wb-view-review'));
  const a = attnCount(), cards = attnBad().size;   // F-A15: with cards that need a look the chip steps through them; else it opens the list
  add('! ' + a, a ? a + ' item(s) need a look. Click: ' + (cards ? 'the next card that needs a look (Shift-click: the Attention list).' : 'the Attention list (addresses).') : 'Nothing needs a look.', a ? 'bad' : '', e => {
    runCommand(cards && !e.shiftKey ? 'wb-attn-next' : 'wb-show-attention');
  });
}
function statusTick(): void { if (S) statusRender(); }

export function registerShellTools(): void {
  AGENT_TOOLS.push(
    { name: 'shell_send', description: 'Type text into a shell and (by default) press Enter. path: a board path, or empty for the active shell.', inputSchema: { type: 'object', properties: { path: { type: 'string' }, text: { type: 'string' }, enter: { type: 'boolean' } }, required: ['text'] },
      run: async ({ path, text, enter = true }: { path?: string; text: string; enter?: boolean }) => { const r = shellRef(path); const L = live[r.n.id]; if (!L?.backend) throw new Error(r.addr + ' is not running'); L.backend.input(str(text).replace(/\n/g, '\r') + (enter ? '\r' : '')); pulse(r.n.id); return 'sent to ' + r.addr; } },
    { name: 'shell_interrupt', description: 'Send Ctrl-C to a shell (board path, or the active shell).', inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
      run: async ({ path }: { path?: string } = {}) => { const r = shellRef(path); const L = live[r.n.id]; if (!L?.backend) throw new Error(r.addr + ' is not running'); L.backend.input('\x03'); return 'interrupted ' + r.addr; } },
    { name: 'shell_logs', description: 'The last lines of a shell: the server\'s scrollback for a PTY, else the terminal buffer. path: board path, or empty for the active shell.', inputSchema: { type: 'object', properties: { path: { type: 'string' }, lines: { type: 'number' } } },
      run: async ({ path, lines = 200 }: { path?: string; lines?: number } = {}) => shellLogs(shellRef(path), Math.max(1, Math.min(+lines || 200, 5000))) },
    { name: 'shell_kill', description: 'Ask the user to confirm ending a shell. The card stays. path: board path, or the active shell.', inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
      run: async ({ path }: { path?: string } = {}) => {
        const r = shellRef(path), L = live[r.n.id];
        if (L?.backend?.endEpoch?.() === undefined) throw new Error(r.addr + ' is not running');
        if (!confirmSessionKill(r.n, L)) throw new Error('Could not open confirmation for ' + r.addr);
        return 'requested confirmation to end ' + r.addr;
      } }
  );
  cmd('wb-shell-interrupt', 'Shell: interrupt the active shell', () => { try { const r = shellRef(''); live[r.n.id]?.backend?.input('\x03'); } catch (e) { toast(e.message); } }, () => n0()?.kind === 'term');
  cmd('wb-shell-scrollback', 'Shell: scrollback of the active shell as a reference card', async () => { const n = n0(); if (!n || n.kind !== 'term') return toast('Pick a shell first.'); let target: ShellTarget; try { target = shellRef(''); } catch (e) { return toast(e.message); } const text = await shellLogs(target, 200); const k = childrenOf(n.id, 'ref').length; const r: RefNode = { id: uid('n'), kind: 'ref', in: n.in, name: n.name + '-log' + (k + 1), text, src: { node: n.id, line: 0, lines: text.split('\n').length }, srcLabel: pathOf(n.id) + ' › scrollback', x: n.x + n.w + 70, y: n.y + k * 50, w: 420, h: 360 }; S.edges.push({ id: uid('e'), from: n.id, to: r.id, type: 'ref' }); addNode(r); }, () => n0()?.kind === 'term');
  navigator.serviceWorker?.addEventListener('message', e => { if (e.data?.t === 'focus') attnFocus(String(e.data.sid)); });
  $('#request-notifications')!.onclick = async event => {
    if (!event.isTrusted) return;
    if (MODE.v === 'phone' || typeof Notification === 'undefined') return toast('Desktop notifications are unavailable here.');
    try { toast('Notifications: ' + await Notification.requestPermission()); }
    catch (e) { toast(e instanceof Error ? e.message : String(e)); }
  };
  cmd('wb-revive-all-agents', 'Agents: revive all detached agents', reviveAll, () => agentsDetached().length > 0);
  setInterval(statusTick, 20000);
  setTimeout(statusTick, 1500);
  cmd('wb-show-hosts', 'Navigator: list the hosts', () => setView('ranger', { kind: 'address', addr: 'board:/' }));
  cmd('wb-next-waiting-agent', 'Attention: next waiting agent card', () => attnNext(n => n.kind === 'acp' && ACP_BAD.has(SESS[n.id]?.state)));
  cmd('wb-show-agent-cards', 'Agents: filter the canvas to agent cards', () => { setView('canvas'); tagFilter('agent'); });
  cmd('wb-show-mesh-attention', 'Agents: show the first mesh session that needs attention', () => { meshOpen(meshFlat().find(meshBad)?.id); }, () => !!INFO?.mesh);
  cmd('wb-show-attention', 'Attention: what needs a look (addresses)', () => setView('ranger', { kind: 'address', addr: 'attn:' }));
  viewCommands.register('wb-adopt-orphan', 'Add a card for a detached session. Use Attention to select a routed shell.', id => {
    if (id === undefined) { ask('Running session id (for routed shells, use Attention)', '', id => runCommand('wb-adopt-orphan', id)); return; }
    if (id.startsWith(routedOrphanPrefix)) {
      const e = detachedPtys().find(e => routedOrphanKey(e) === id);
      if (e) adoptRoutedOrphan(e);
      else toast('No detached routed shell for that selection.');
      return;
    }
    const local = id.startsWith('orphan:');
    if (!local && detachedPtys().some(e => e.sid === id)) return toast('Choose the host-qualified shell in Attention.');
    const s = SESS[local ? id.slice('orphan:'.length) : id];
    if (availableOrphan(s)) adoptOrphan(s);
    else toast('No running session without a card for that id.');
  }, { optional: 'string' });
  AGENT_TOOLS.push(
    { name: 'backlinks', description: 'Pages and notes that link to a title ([[Title]]): one line each with page:line and the linking text. Also the count of links out.', inputSchema: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] },
      run: async ({ title }: { title: string }) => { await notesLoad(); await linksLoad(true); const e = linkEntity(title); const bl = backlinksOfTitle(e ? e.title : title); return [(e ? e.title : title) + ': ← ' + bl.length + ' in' + (e ? ', → ' + linkTargets(e).length + ' out' : ' (no page or note with this title)'), ...bl.map(b => `${b.title}:${b.line} · ${b.text.slice(0, 120)}`)].join('\n'); } },
    { name: 'journal', description: 'Open or create the journal entry for a day (YYYY-MM-DD or "today"); or step: "next" / "previous" from the open day.', inputSchema: { type: 'object', properties: { day: { type: 'string' } } },
      run: async ({ day }: { day?: string } = {}) => { const d = (day || 'today').trim(); const r: { name?: string; title?: string; path?: string } | null = d === 'next' ? await journalStep(1) : d === 'previous' || d === 'prev' ? await journalStep(-1) : await journalOpen(d === 'today' ? today() : d); return r ? 'journal ' + (r.name || r.title || r.path) : 'no entry'; } },
  );
  AGENT_TOOLS.push(
    { name: 'host_status', description: 'Health of a host: load, memory, disk, uptime, shells, unit counts (failed names). host: a name from hosts.json (empty = the serving daemon).', inputSchema: { type: 'object', properties: { host: { type: 'string' } } },
      run: async ({ host }: { host?: string } = {}) => { const h = host ? hostByName(host) : null; if (host && !h) throw new Error('unknown host @' + host); const j: HostStatusReply = await (await hFetch(h, '/api/status')).json(); const gb = (b: number) => (b / 2 ** 30).toFixed(1) + ' G'; return [`@${j.host}`, j.load ? 'load ' + j.load.map(x => x.toFixed(2)).join(' ') : '', j.mem ? 'mem ' + gb(j.mem.available) + ' free of ' + gb(j.mem.total) : '', j.disk ? 'disk / ' + gb(j.disk.free) + ' free of ' + gb(j.disk.total) : '', j.uptime != null ? 'up ' + Math.floor(j.uptime / 3600) + ' h' : '', `shells ${j.sessions?.alive ?? '?'}`, j.units?.error ? 'units: ' + j.units.error : `units ${j.units.active}/${j.units.total} active, ${j.units.failed} failed` + (j.units.failedNames?.length ? ' (' + j.units.failedNames.join(', ') + ')' : '')].filter(Boolean).join(' · '); } }
  );
}
