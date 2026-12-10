import { ask, netKick } from '../board/connection';
import { dirty } from '../board/persistence';
import { INFO, Rpc, RPC } from '../board/rpc';
import { AGENT_TOOLS } from '../board/tools';
import { activate, mount, placeFrame, renderTree, updateTitle } from '../canvas/cards';
import { renderLinks } from '../canvas/edges';
import { ancestors, depthOf, descendants, FICON, foldTarget, fullPath, kidsOf, LABEL_H, PAD, relayout, renumber, restack,
  SEP, setMode } from '../canvas/layout';
import { addNode, jumpNode } from '../canvas/nodes';
import { adopt, findFolder, layoutSnap } from '../canvas/selection';
import { artMount } from '../cards/artifact';
import { uid } from '../core/dom';
import { FR, frameList, live, nodeList, S } from '../core/state';
import { appPath, appWsUrl } from '../core/urls';
import { frMoved } from '../pages/edwin';
import { PERSP, perspCur } from './perspectives';
import { WS } from './workspace';
import { toast } from '../shell/chrome';
import { runCommand, viewCommands } from '../shell/view-commands';
import { followFile } from '../views/file-links';
import { journalOpen, noteById, noteOpen, RG } from '../views/navigator';

// ------------------------------------------------------------------ hosts, perspectives, cascading folder modes
// ---- hosts: a folder may carry a host {name, url, token}. Everything inside it that needs a process (shell, file
// listing) runs on that host's daemon; folders without a host use the daemon that served the page. One page, one board,
// several daemons. Sampling always goes through the serving daemon (one API key, in its environment).
export let HOSTLIST: Host[] = [];           // known hosts; empty since wb-web serves no /api/hosts (multi-host is a non-goal)
export const HOSTCONN: Record<string, HostConn & { rpc?: Rpc }> = {};         // url -> { rpc, down, since }
export const hostKey = (h: HostBinding): string | null => h ? h.url : '';
function urlHost(h: Partial<Host>): Host | null {
  const u = h.url && URL.parse(h.url);
  if (!u || !/^https?:$/.test(u.protocol) || u.username || u.password || /[?#]/.test(u.href)) return null;
  const url = u.href.replace(/\/$/, '');
  return { name: h.name || url, url, token: h.token || '' };
}
function* configuredHosts(): Generator<Host> {
  for (const binding of HOSTLIST) { const h = urlHost(binding); if (h) yield h; }
}
function uniqueHost(hosts: Iterable<Host>, name: string): Host | null {
  let match: Host | null = null;
  for (const h of hosts) if (h.name === name) {
    if (match && match.url !== h.url) return null;
    match ??= h;
  }
  return match;
}
export function hostRes(h: FolderHost | null | undefined): Host | null {
  if (!h) return null;
  if (!h.url) return h.name ? uniqueHost(configuredHosts(), h.name) : null;
  const target = urlHost(h);
  if (target) for (const known of configuredHosts()) if (known.url === target.url)
    return h.name && h.name !== known.name ? { ...known, name: h.name } : known;
  return target;
}
export function hostOf(n: BoardNode | null | undefined): HostBinding {
  const manual = S?.manual;
  for (let cur = n, g = 0; cur && g++ < 40;) {
    if (cur.kind === 'frame' && cur.host) return hostRes(cur.host) || { name: cur.host.name || '?', url: null };
    // A perspective changes the displayed parent, not the folder that binds the process.
    const parent: string | null | undefined = manual && cur.id in manual.in ? manual.in[cur.id] : cur.in;
    cur = parent ? manual?.frames?.[parent] || S.nodes[parent] : null;
  }
  return null;
}
export function processHost(n: BoardNode, configuredOnly = false): HostBinding { return n.hostUrl ? hostByUrl(n.hostUrl, configuredOnly) : hostOf(n); }
// Host names can change or collide. `!!` is distinct from the old alias
// spellings (plain names and `!` + base64url), and neither the id nor its URL includes the token.
export function fsHostId(h: { url: string | null }): string {
  return '!!' + (h.url ? new TextEncoder().encode(h.url).toBase64({ alphabet: 'base64url', omitPadding: true }) : '');
}
function decodeHostId(id: string): string | null {
  try { return new TextDecoder().decode(Uint8Array.fromBase64(id, { alphabet: 'base64url' })); }
  catch { return null; }
}
function* resolvedHosts(): Generator<Host> {
  yield* configuredHosts();
  // Manual folders remain the source of bindings when a perspective takes them off the canvas.
  const manual = S.manual?.frames;
  if (manual) for (const id in manual) { const h = hostRes(manual[id].host); if (h) yield h; }
  for (const id in S.nodes) { const n = S.nodes[id]; if (n.kind === 'frame' && n.host) { const h = hostRes(n.host); if (h) yield h; } }
}
export function hostByUrl(url: string, configuredOnly = false): NonNullable<HostBinding> {
  const target = urlHost({ url });
  if (!target) return { name: url, url: null };
  for (const h of resolvedHosts()) if (h.url === target.url) return h;
  return configuredOnly ? { name: url, url: null } : target;
}
export function hostByName(name: string): Host | null {
  const alias = name.startsWith('!') ? decodeHostId(name.slice(1)) : name;
  return alias ? uniqueHost(resolvedHosts(), alias) : null;
}
export function fsHost(id: string): Host | null {
  if (!id.startsWith('!!')) return hostByName(id);
  const url = decodeHostId(id.slice(2));
  if (url) for (const h of resolvedHosts()) if (h.url === url) return h;
  return null;
}
export function allHosts(): Host[] { const m = new Map<string, Host>(); for (const h of resolvedHosts()) if (!m.has(h.url)) m.set(h.url, h); return [...m.values()]; }
// A folder route is its own daemon base (possibly another mount on this origin).
// Bound requests use only that token and do not forward it through redirects.
export function hFetch(h: Host | null | undefined, path: string, opts: RequestInit = {}): Promise<Response> {
  if (h) {
    const headers = new Headers(opts.headers);
    headers.set('X-Token', h.token || '');
    return fetch(h.url + path, { ...opts, headers, credentials: 'omit', redirect: 'error' });
  }
  return fetch(appPath(path), opts).catch(e => { if (!opts.signal?.aborted) netKick(); throw e; });   // caller cancellation is not a connection failure
}
export function hWs(h: Host | null | undefined, path: string): string { return h ? h.url.replace(/^http/, 'ws') + path + '?token=' + encodeURIComponent(h.token || '') : appWsUrl(path); }
export function rpcFor(h: Host | null | undefined) { if (!h) return RPC; const c = HOSTCONN[h.url] || (HOSTCONN[h.url] = {}); return c.rpc || (c.rpc = new Rpc(h)); }
export interface FsPath { h: HostBinding; p: string; key: string; source?: string }
export function fsSplit(raw: string): FsPath {
  if (!raw.startsWith('@')) return { h: null, p: raw, key: raw };
  const i = raw.indexOf(':'), id = i < 0 ? raw.slice(1) : raw.slice(1, i);
  const p = i < 0 ? '~' : raw.slice(i + 1) || '~';
  const h = fsHost(id);
  if (!h) return { h: { name: id, url: null }, p, key: raw };
  const source = fsHostId(h);
  return { h, p, source, key: '@' + source + ':' + p };
}
export function hostFrames(url: string): FrameNode[] { return frameList().filter(f => f.host && hostRes(f.host)?.url === url); }
export function hostDown(h: Host): void { const c = HOSTCONN[h.url] || (HOSTCONN[h.url] = {}); if (!c.down) { c.down = true; c.since = Date.now(); for (const f of hostFrames(h.url)) placeFrame(f); } }
export function hostUp(h: Host): void { const c = HOSTCONN[h.url] || (HOSTCONN[h.url] = {}); if (c.down) { c.down = false; for (const f of hostFrames(h.url)) placeFrame(f); toast('@' + h.name + ' is reachable again.'); } }
// reconnect policy (the user's default): automatic, with backoff, for shells inside the open workspace; elsewhere a shell parks
// until ↻ on the folder tab, the palette, or entering that workspace
export function hostAuto(n: BoardNode): boolean { const f = WS.cur && S.nodes[WS.cur]; return !!f && (n.id === f.id || ancestors(n).some(a => a.id === f.id)); }
export function hostRetry(url: string, loud?: boolean): number {
  let k = 0;
  for (const n of nodeList()) { const b = live[n.id]?.backend; if (b?.reconnect && n.hostUrl === url && b.parked) { b.reconnect(); k++; } }
  const c = HOSTCONN[url]; if (c?.rpc && c.rpc.ws.readyState > 1) { c.rpc.tries = 0; c.rpc.connect(); }
  if (loud) toast(k ? `Reconnecting ${k} shell(s)…` : 'No parked shell on that host.');
  return k;
}
export function cwdMoved(n: TermNode): void { PERSP.onCwd?.(n); }

// ---- cascading folder modes (user, 11:26): Shift-click a mode button, leader E B T R S, or the palette
export function setModeCascade(f: BoardNode | null | undefined, m: FrameMode, quiet?: boolean): void {
  if (!f || f.kind !== 'frame' || !FICON[m]) return;
  const fs = [f, ...descendants(f.id).filter((d): d is FrameNode => d.kind === 'frame')].sort((a, b) => depthOf(b) - depthOf(a));   // deepest first, so each parent lays out settled children
  layoutSnap('cascade ' + m);
  for (const k of fs) if ((k.mode || 'free') !== m || m === 'free') setMode(k, m, true);
  restack(); renderTree(); renderLinks(); dirty();
  if (!quiet) toast(`${f.name} and ${fs.length - 1} nested folder(s): ${m}. Ctrl-Z undoes.`);
}

// ---- filesystem perspective (user, 09:36): the host's directory tree is one more relation, tagged as its own edge kind.
// A directory is a derived folder (`derived: 'fs'`, `fsHost`, `fsPath`); a node sits in the directory it lives in: a shell in
// its cwd (it moves when the daemon reports a cd), a file artifact beside its file. Nothing lists a whole
// host: ☰ on a directory lists it once, as ghost cards; a ghost becomes real when opened. Symlinks: a ghost under its own
// directory with a dashed `symlink` edge to the target when that target is on the board. Dropping into a directory: a shell
// cd's there; a file is moved on the host (mv) after a confirm.
const fsDirname = (p: string): string => { const i = p.lastIndexOf('/'); return i > 0 ? p.slice(0, i) : i === 0 ? '/' : ''; };
export const fsBase = (p: string): string => p.replace(/\/$/, '').split('/').pop() || p;
function fsNorm(p: string, base?: string): string {
  if (!p) return p;
  if (!p.startsWith('/') && !p.startsWith('~')) p = (base || '/') + '/' + p;
  const out = []; for (const seg of p.split('/')) { if (!seg || seg === '.') continue; if (seg === '..') out.pop(); else out.push(seg); }
  return p.startsWith('~') ? out.join('/') : '/' + out.join('/');
}
function fsHome(host: string): string | null { const h = host ? HOSTCONN[host]?.home : RG.home; return h || null; }
function fsTilde(p: string, host: string): string { const h = fsHome(host); return h && p.startsWith('~') ? h + p.slice(1) : p; }
export function fsCommonDir(dirs: string[]): string { const segs = dirs.map(d => d.split('/')); const out = []; for (let i = 0; ; i++) { const s = segs[0][i]; if (s === undefined || segs.some(x => x[i] !== s)) break; out.push(s); } return out.join('/') || (dirs[0]?.startsWith('/') ? '/' : dirs[0] || '/'); }
export function fsHostKey(n: BoardNode): string | null { return hostKey(processHost(n)); }
/* Where a node sits in a host's file tree: its host url ('' for this one), its directory and its file. */
export interface FsIdent { host: string; dir: string; path?: string }
export function fsIdent(n: BoardNode): FsIdent | null {
  if (n.kind === 'frame') return n.derived === 'fs' ? { host: n.fsHost || '', dir: n.fsPath! } : null;
  if (n.kind === 'ghost') return n.path ? { host: n.host || '', dir: fsDirname(n.path), path: n.path } : null;
  if (n.kind === 'term') {
    const host = fsHostKey(n), d = n._cwdLive || n.cwd;
    if (!d || host === null) return null; return { host, dir: fsTilde(fsNorm(d), host) };
  }
  if (n.kind === 'artifact' && n.file) { const f = fsTilde(fsNorm(n.file, '~'), ''); return { host: '', dir: fsDirname(f), path: f }; }
  if (n.kind === 'pdf' && n.path) { const f = fsTilde(fsNorm(n.path, '~'), ''); return { host: '', dir: fsDirname(f), path: f }; }
  // A frames-mode page is its file on this host: buf is an id of edwind's (R6.1), notesDir-relative, ~/… or absolute.
  if (n.kind === 'buffer' && FR.on && n.buf && !n.buf.startsWith('name:')) {
    const abs = /^[/~]/.test(n.buf); if (!abs && !INFO?.notes) return null;
    const f = fsTilde(abs ? n.buf : INFO!.notes!.replace(/\/$/, '') + '/' + n.buf, '');
    return { host: '', dir: fsDirname(f), path: f };
  }
  return null;
}
const fsFrame = (host: string, dir: string): FrameNode | undefined => frameList().find(f => f.derived === 'fs' && (f.fsHost || '') === host && f.fsPath === dir);
const fsAncestorFrame = (host: string, dir: string): boolean => frameList().some(f => f.derived === 'fs' && (f.fsHost || '') === host && (f.fsPath === dir || dir.startsWith(f.fsPath!.replace(/\/$/, '') + '/')));
export function fsFrameFor(host: string, dir: string, near?: BoardPoint | null): FrameNode {
  let f = fsFrame(host, dir); if (f) return f;
  const up = fsDirname(dir), parent = up && up !== dir && fsAncestorFrame(host, up) ? fsFrameFor(host, up, near) : null;
  const hn = host ? hostByUrl(host) : null, was = PERSP.building; PERSP.building = true;
  f = addNode({ kind: 'frame', name: parent ? fsBase(dir) : dir + (hn ? ' @' + hn.name : ''), mode: 'pack', shape: 'folder', derived: 'fs', fsHost: host, fsPath: dir, in: null, ...(hn && !parent ? { host: { name: hn.name, url: host } } : {}), x: near ? near.x - PAD : 0, y: near ? near.y - PAD - LABEL_H : 0, w: 520, h: 300 }) as FrameNode;
  if (parent) adopt(f, parent, null, true);
  PERSP.building = was; return f;
}
export function mountGhost(n: GhostNode, L: LiveEntry): void {
  const body = L.body!;
  body.classList.add('ghost-body');
  body.ondblclick = ev => { ev.stopPropagation(); runCommand('wb-ghost-open', n.id); };
  if (n.journalDay && !n.noteId) { body.textContent = '▦ ' + n.name; body.title = 'No entry for ' + n.journalDay + ' yet. Double-click or ↗ creates it.'; return; }
  if (n.noteId && !n.alias) { body.textContent = '¶ ' + n.name + (n.meta ? '  ' + n.meta : ''); body.title = 'A note in the index, not on the board. Double-click or ↗ to open.'; return; }
  if (n.linkTitle && !n.alias) { body.textContent = '[[' + n.name + ']]  ' + (n.meta || 'no page yet'); body.title = 'Linked, but no page or note has this title. Double-click or ↗ creates the page.'; return; }
  if (n.alias) { const r = S.nodes[n.alias]; body.textContent = '≡ ' + (r?.name || n.name) + '  (' + (n.meta || 'also here') + ')'; body.title = 'A copy: the real node sits under its first tag. Double-click or ↗ jumps to it.'; return; }
  body.textContent = (n.hardlink ? '⧉ ' : n.mount ? '⛁ ' : n.dir ? '▸ ' : '· ') + n.name + (n.link ? '  →  ' + n.link : n.hardlink ? '  (also ' + ((S.nodes[n.hardlink] as GhostNode | undefined)?.path || 'elsewhere') + ')' : n.nlink! > 1 ? '  ×' + n.nlink : n.mount ? '  mount' : '');
  body.title = n.path + (n.link ? ' → ' + n.link : n.hardlink ? ' is the same file as ' + ((S.nodes[n.hardlink] as GhostNode | undefined)?.path || '?') : n.nlink! > 1 ? ' has ' + n.nlink + ' names (hard links)' : n.mount ? ' is a mount point' : '') + '. Double-click or ↗ to open.';
}
function removeGhost(n: BoardNode): void { const L = live[n.id]; if (L) { L.el!.remove(); delete live[n.id]; } delete S.nodes[n.id]; PERSP.edges = PERSP.edges.filter(e => e.from !== n.id && e.to !== n.id); }
export async function fsExpand(f: FrameNode | null | undefined): Promise<number> {
  if (!f || f.derived !== 'fs') { toast('Pick a directory folder in the filesystem perspective.'); return 0; }
  const host = f.fsHost || '', h = host ? hostByUrl(host) : null; let entries: (Pick<LsEntry, 'name' | 'dir'> & Partial<LsEntry>)[];
  if (h?.url === null) { toast('Unknown host @' + h.name); return 0; }
  try { const r = await hFetch(h, '/api/ls?path=' + encodeURIComponent(f.fsPath!)); const j = await r.json(); if (!r.ok) throw new Error(j.error || r.status); entries = j.entries; if (f.fsPath === '~' && j.path) { if (h) (HOSTCONN[host] ||= {}).home = j.path; else RG.home = RG.home || j.path; } } catch (e) { toast('Could not list ' + f.fsPath + (h ? ' on @' + h.name : '') + ': ' + (e.message || e)); return 0; }
  const have = new Set(kidsOf(f.id).map(k => k.kind === 'frame' ? k.fsPath : fsIdent(k)?.path).filter(Boolean));
  let k = 0, order = kidsOf(f.id).length;
  for (const e of entries.slice(0, 150)) {
    const path = f.fsPath!.replace(/\/$/, '') + '/' + e.name; if (have.has(path)) continue;
    const n: GhostNode = { id: uid('n'), kind: 'ghost', ghost: true, name: e.name, path, dir: !!e.dir, link: e.link, host, in: f.id, order: order++, x: f.x + PAD, y: f.y + PAD, w: 220, h: 54 };
    if (e.mount) n.mount = true;
    if (e.nlink! > 1) { n.nlink = e.nlink; n.ino = e.ino; n.dev = e.dev; const twin = nodeList().find(m => m.kind === 'ghost' && m !== n && (m.host || '') === host && m.ino === e.ino && m.dev === e.dev); if (twin) n.hardlink = twin.id; }
    S.nodes[n.id] = n; mount(n); k++;
  }
  f.fsListed = true;
  SEP.keep = f; relayout(f, true); SEP.keep = null; restack(); renderTree(); perspEdgesRebuild(); renderLinks(); dirty();
  toast(k ? `${f.fsPath}: ${k} entr${k === 1 ? 'y' : 'ies'} as ghost cards${entries.length > 150 ? ' (first 150)' : ''}.` : `${f.fsPath}: nothing new to list.`);
  return k;
}
export function ghostOpen(n: BoardNode | null | undefined) {
  if (!n || n.kind !== 'ghost') return null;
  if (n.alias) { const r = S.nodes[n.alias]; if (r) jumpNode(r); return r || null; }
  if (n.journalDay && !n.noteId) { journalOpen(n.journalDay); return null; }
  if (n.noteId) { const r = noteById(n.noteId); if (r) return noteOpen(r); toast('That note is no longer in the index.'); return null; }
  if (n.linkTitle) { const f = n.in && S.nodes[n.in] as FrameNode; const p = addNode({ kind: 'buffer', name: n.linkTitle, text: '# ' + n.linkTitle + '\n\n- ', in: f ? f.id : undefined, x: n.x, y: n.y, w: 420, h: 300 }); removeGhost(n); if (f) { renumber(f); relayout(f, true); } restack(); renderTree(); dirty(); return p; }
  const f = n.in && S.nodes[n.in] as FrameNode, host = n.host || '', target = n.link ? fsNorm(n.link, fsDirname(n.path!)) : n.path!;
  if (n.dir) { const d = fsFrameFor(host, n.link ? target : n.path!, n); if (n.mount) { d.mount = true; placeFrame(d); } removeGhost(n); if (f) relayout(f, true); restack(); renderTree(); renderLinks(); dirty(); fsExpand(d); activate(d.id); return d; }
  if (host) { toast('Files on another host do not open here.'); return null; }
  return followFile(target);
}
export function perspEdgesRebuild(): void {
  PERSP.edges = []; if (perspCur() !== 'fs') return;
  const byPath = new Map<string, BoardNode>();
  for (const n of Object.values(S.nodes)) { const p = n.kind === 'frame' ? (n.derived === 'fs' ? n.fsPath : null) : fsIdent(n)?.path, host = n.kind === 'frame' ? (n.fsHost || '') : (fsIdent(n)?.host || ''); if (p) byPath.set(host + '|' + p, n); }
  for (const n of Object.values(S.nodes)) if (n.kind === 'ghost' && n.link) { const t = byPath.get((n.host || '') + '|' + fsNorm(n.link, fsDirname(n.path!))); if (t && t !== n) PERSP.edges.push({ id: 'pe:' + n.id, from: n.id, to: t.id, type: 'symlink', persp: true }); }
  for (const n of Object.values(S.nodes)) if (n.kind === 'ghost' && n.hardlink && S.nodes[n.hardlink]) PERSP.edges.push({ id: 'pe:' + n.id, from: n.id, to: n.hardlink, type: 'hardlink', persp: true });
}
export function fsDrop(n: BoardNode, t: FrameNode) {
  const host = t.fsHost || '', dst = t.fsPath!, hn = host ? hostByUrl(host) : null, where = dst + (hn ? ' @' + hn.name : ''), i = fsIdent(n);
  if (hn?.url === null) return toast('Unknown host @' + hn.name);
  const settle = () => { PERSP.building = true; adopt(n, t, null, true); PERSP.building = false; perspEdgesRebuild(); renderLinks(); updateTitle(n); dirty(); };
  if (n.kind === 'frame') return toast('Directories are moved from a shell (mv); these folders mirror the host.');
  if (n.kind === 'term') {   // a shell lives in its cwd: dropping it into a directory is cd
    if (fsHostKey(n) !== host) return toast('That directory is on another host; open a shell there instead.');
    const backend = live[n.id]?.backend; if (!backend) return toast('This shell is not running.');
    backend.input(` cd '${dst.replace(/'/g, "'\\''")}'\r`); toast(`${n.name}: cd ${dst}. It moves when the shell reports its new directory.`);
    return;
  }
  if (!i?.path) return toast(`${n.name} has no file on a host; only files and shells move between directories.`);
  if ((i.host || '') !== host) return toast('Moving a file to another host is not supported; copy it from a shell.');
  if (fsDirname(i.path) === dst) return;
  const newPath = dst.replace(/\/$/, '') + '/' + fsBase(i.path);
  ask(`Move ${i.path} into ${where}? Enter = yes, Esc = no`, 'yes', async v => {
    if (!/^y/i.test(v)) return;
    try { await fsMv(hn, i.path!, newPath); } catch (e) { toast('mv failed: ' + (e.message || e)); return; }
    if (n.kind === 'ghost') { n.path = newPath; const L = live[n.id]; if (L) mountGhost(n, L); }
    else if (n.kind === 'artifact' && n.file) { n.file = newPath; delete n.fileMtime; artMount(n, live[n.id]); }
    settle();
    toast(`Moved to ${newPath}${hn ? ' on @' + hn.name : ''}.`);
  });
}
// POST /api/mv on host HN (null: this one). Through edwind the answer names the buffer ids of both ends: pages on the file,
// or on files under the directory, follow it (frMoved).
export async function fsMv(hn: Host | null, src: string, dst: string) {
  const r = await hFetch(hn, '/api/mv', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ src, dst }) });
  const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(j.error || r.status);
  if (!hn && FR.on) frMoved(j.from, j.to, !!j.dir);
  return j;
}

export function registerFilesystem(): void {
  viewCommands.register('wb-host-reconnect', 'Reconnect to a host', id => {
    const frame = id === undefined ? foldTarget() : S.nodes[id];
    const url = frame ? hostOf(frame)?.url : id && URL.parse(id)?.origin;
    if (url) hostRetry(url, true);
  }, { optional: 'string' }, () => !!hostOf(foldTarget())?.url);
  AGENT_TOOLS.push({ name: 'folder_mode', description: 'Set a folder\'s mode: free, pack, tile or stack. cascade applies it to the nested folders too. tile on a tiled folder steps to the next aspect ratio (screen, 16:9, 3:2, 4:3, 1:1, 3:4, 9:16).', inputSchema: { type: 'object', properties: { path: { type: 'string' }, mode: { type: 'string' }, cascade: { type: 'boolean' } }, required: ['path', 'mode'] },
    run: ({ path, mode, cascade }: { path: string; mode: FrameMode; cascade?: boolean }) => { const f = findFolder(path); if (!f) throw new Error('no folder at ' + path); if (!FICON[mode]) throw new Error('mode must be free, pack, tile or stack'); cascade ? setModeCascade(f, mode, true) : setMode(f, mode, true); return `${fullPath(f)}: ${mode}${cascade ? ' (cascaded)' : ''}`; } });
}

export function registerFilesystem2(): void {
  PERSP.onCwd = n => {
    if (perspCur() !== 'fs') return;
    const i = fsIdent(n); if (!i) return;
    const cur = (n.in && S.nodes[n.in]) as FrameNode | null | undefined; if (cur?.derived === 'fs' && cur.fsPath === i.dir && (cur.fsHost || '') === i.host) return;
    const f = fsFrameFor(i.host, i.dir, n);
    PERSP.building = true; adopt(n, f, null, true); PERSP.building = false;
    live[n.id]?.el!.classList.remove('persp-dim'); restack(); renderTree(); renderLinks(); dirty();
  };
}
