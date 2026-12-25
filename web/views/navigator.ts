import { ADOPTING, dirty } from '../board/persistence';
import { attnCount, attnList } from '../board/shell-tools';
import { AGENT_TOOLS, findNode, n0 } from '../board/tools';
import { fitAll, termLines } from '../canvas/camera';
import { badgeOf, deactivate, mount, placeFrame, renderTree, updateAllTitles } from '../canvas/cards';
import { renderLinks } from '../canvas/edges';
import { shellDefault } from '../canvas/input';
import { pdfFromPath } from '../cards/pdf';
import { FICON, folderPath, fullPath, kidsOf, PAD, relayout, renumber, restack, setMode, stashed } from '../canvas/layout';
import { addNode, jumpNode, viewCenterWorld } from '../canvas/nodes';
import { ignoreRemoval } from '../canvas/removal';
import { adopt, findFolder, jumpFolder, removeItems } from '../canvas/selection';
import { setTags, tagsOf } from '../canvas/tags';
import { copyText } from '../core/clipboard';
import { $, clamp, el, uid } from '../core/dom';
import { activeId, BOOTED, clean, live, nodeList, pathOf, S, today } from '../core/state';
import { toast } from '../core/toast';
import { frFileOpen } from '../pages/edwin';
import { findPage, freeSpot, openPage } from '../pages/links';
import { pageState } from '../pages/text-doc';
import { allHosts, fsHost, fsHostId, fsHostKey, fsSplit, ghostOpen, hFetch, hostByUrl, hostKey, type FsPath } from '../places/filesystem';
import { focusOpen } from '../places/focus';
import { PERSP, perspBuild, perspClear, perspCur, perspRebuild, perspSet } from '../places/perspectives';
import { ask } from '../shell/ask';
import { MODE } from '../shell/chrome';
import { keyEvent } from '../shell/host-keys';
import { askName, fuzzy } from '../shell/palette';
import { runCommand, viewCommands } from '../shell/view-commands';
import { agentTreeTarget } from './agent-tree';
import { ED, edOpen } from './editor';
import { followFile } from './file-links';
import { focusView, type ViewContext } from './registry';
import { isJournal, pages, pageText, setView } from './switch';
import { VIEW, viewNavigation } from './visit';

// ------------------------------------------------------------------ navigator: ranger-style Miller columns over folders and files
// Workspace folders and items, plus the files on each host.
// Keys follow ranger: h j k l, gg G, / filter, space mark, dd cut, pp paste, yp copy path, r rename, S shell here.
/* The navigator's state: directory, selection, filter, marks, cut list, home and bookmarks. */
interface RgState {
  dir: string; sel: Record<string, number>; filter: string; filtering?: boolean; marks: Set<string>; clip: { keys: string[] } | null;
  home?: string | null; bm: Record<string, string>;
}
export const RG: RgState = { dir: 'root', sel: {}, filter: '', marks: new Set(), clip: null, home: null, bm: {} };
let navigatorContext: ViewContext;
let filterInput: HTMLInputElement;
interface ListedDirectory { status: 'ready'; dir: string; entries: RgEntry[] }
type ListingResult = ListedDirectory | { status: 'failed' | 'unknown'; message: string };
type Listing = ListingResult | { status: 'pending'; ready: Promise<ListingResult> };
const listings = new Map<string, Listing>();
const filePreviews = new Map<string, string | null>();
interface RowSelection { matches(entry: RgEntry): boolean; found?: boolean }
let selection: RowSelection | undefined;
let navigation = 0;
export const FS_PREFIX = 'fs:';
const rgHome = () => RG.home || '~';
const isFs = (k: string) => k.startsWith(FS_PREFIX);
function rgEntryOf(n: BoardNode): RgEntry { return { key: n.id, name: n.name, kind: n.kind, dir: n.kind === 'frame', n }; }
function rgSort(list: RgEntry[]): RgEntry[] {
  if (list.length < 2) return list;
  const byName = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' }).compare;
  return list.sort((a, b) => Number(b.dir) - Number(a.dir) || byName(a.name, b.name));
}
export function rgEntries(key: string): RgEntry[] {
  if (key === 'root') {
    const roots = Object.values(S.nodes).filter(n => !n.in || !S.nodes[n.in]).map(rgEntryOf);
    const hosts = allHosts(), names = new Map<string, number>();
    for (const h of hosts) names.set(h.name, (names.get(h.name) || 0) + 1);
    return [...rgSort(roots), { key: FS_PREFIX + rgHome(), name: '~ files', kind: 'fsdir', dir: true, fsroot: true },
      ...hosts.map(h => ({ key: FS_PREFIX + '@' + fsHostId(h) + ':~', name: '@' + h.name + ' files' +
        (names.get(h.name)! > 1 ? ' (' + h.url + ')' : ''), kind: 'fsdir', dir: true, fsroot: true, host: h })),
      ...rgPerspRoots()];
  }
  if (isFs(key)) return rgFsList(key.slice(FS_PREFIX.length));
  if (/^(tag|note|journal|link|attn):/.test(key)) return rgRelList(key);
  return S.nodes[key] ? rgSort(kidsOf(key).map(rgEntryOf)) : [];
}
export function rgDirectory(path: string, retry = false): Listing {
  return getListing(fsSplit(path), retry);
}
function getListing({ h, p: rel, source, key }: FsPath, retry = false): Listing {
  if (h?.url === null) return { status: 'unknown', message: 'Unknown host @' + h.name };
  const cached = listings.get(key);
  if (cached && !(retry && cached.status === 'failed')) return cached;

  const pre = source ? '@' + source + ':' : '';
  const settle = (result: ListingResult) => {
    listings.set(key, result);
    if (result.status === 'ready') {
      const alias = listings.get(result.dir);
      if (!alias || alias.status === 'failed') listings.set(result.dir, result);
      if (RG.dir === FS_PREFIX + key) applyListing(result);
    }
    renderRanger();
    return result;
  };
  const ready = navigatorContext.files(rel, source).then((j): ListedDirectory => {
    const base = FS_PREFIX + pre + j.path.replace(/\/$/, '') + '/';
    const entries = j.entries.map(e => ({ key: base + e.name, name: e.name, kind: e.dir ? 'fsdir' : 'file', dir: e.dir, size: e.size, mtime: e.mtime, link: e.link, host: h, meta: e.mount ? 'mount' : e.nlink! > 1 ? 'hardlink ×' + e.nlink : e.link ? '→ ' + e.link : undefined, ino: e.ino, dev: e.dev, nlink: e.nlink, mount: e.mount }));
    if (rel === '~' && !h && !RG.home) RG.home = j.path;
    return { status: 'ready', dir: rel === '~' ? pre + j.path : key, entries };
  }).then(settle, e => settle({ status: 'failed', message: e instanceof Error ? e.message : String(e) }));
  const pending: Listing = { status: 'pending', ready };
  listings.set(key, pending);
  return pending;
}
export function rgFsList(path: string): RgEntry[] {
  const listing = rgDirectory(path);
  return listing.status === 'ready' ? listing.entries : [];
}
export function rgParent(key: string): string | null {
  if (key === 'root') return null;
  if (/^(tag|note|journal|link|attn):/.test(key)) return rgRelParent(key);
  if (isFs(key)) {
    const raw = key.slice(FS_PREFIX.length), [, pre = '', p] = raw.match(/^(@[^:]+:)?([\s\S]*)$/)!;
    const i = p.replace(/\/+$/, '').lastIndexOf('/');
    return i < 0 ? 'root' : FS_PREFIX + pre + (p.slice(0, i) || '/');
  }
  const n = S.nodes[key]; return n?.in && S.nodes[n.in] ? n.in : 'root';
}
function rgLabel(key: string): string {
  if (key === 'root') return 'workspace';
  if (/^(tag|note|journal|link|attn):/.test(key)) return keyToAddr(key);
  if (isFs(key)) return keyToAddr(key);
  return S.nodes[key] ? fullPath(S.nodes[key]) : '?';
}
const rgList = () => { const all = rgEntries(RG.dir), f = RG.filter.toLowerCase(); return f ? all.filter(e => fuzzy(f, e.name)) : all; };
function rgCur() { const l = rgList(); const i = clamp(RG.sel[RG.dir] ?? 0, 0, Math.max(0, l.length - 1)); RG.sel[RG.dir] = i; return { list: l, i, e: l[i] }; }
const RG_GLYPH: Record<string, string> = { frame: '▸', fsdir: '▸', file: '·', buffer: '¶', term: '$', acp: '✦', ref: '❝', artifact: '◧', persp: '⊳', itag: '#', inote: '¶', iblock: '§', ijournal: '▸', ghost: '◌', iattn: '!' };
function rgRow(e: RgEntry, on: boolean): HTMLElement {
  const r = el('div', 'rg-row' + (on ? ' on' : '') + (e.dir ? ' dir' : '') + (RG.marks.has(e.key) ? ' marked' : '') + (RG.clip?.keys.includes(e.key) ? ' cut' : '') + (e.n && stashed(e.n) ? ' dim' : ''));
  r.innerHTML = '<span class="g"></span><span class="nm"></span><span class="mt"></span>';
  $('.g', r)!.textContent = e.n?.kind === 'frame' ? FICON[e.n.mode || 'free'] : RG_GLYPH[e.kind] || '·';
  $('.nm', r)!.textContent = e.name;
  $('.mt', r)!.textContent = e.n?.kind === 'frame' ? String(kidsOf(e.key).length) : e.n ? badgeOf(e.n) : e.meta != null ? e.meta : e.dir ? '' : e.size != null ? fmtSize(e.size) : '';
  if (e.attn === 'bad') r.classList.add('bad');
  r.dataset.key = e.key;
  return r;
}
const fmtSize = (b: number) => b < 1024 ? b + ' B' : b < 1048576 ? (b / 1024).toFixed(1) + ' K' : (b / 1048576).toFixed(1) + ' M';
function rgBacklinks(box: HTMLElement, title: string) {
  const bl = backlinksOfTitle(title); if (!bl.length) return;
  const h = el('div', 'rg-meta', '← ' + bl.length + ' backlink' + (bl.length === 1 ? '' : 's')); box.append(h);
  for (const b of bl.slice(0, 40)) { const r = el('div', 'rg-row rg-bl'); r.innerHTML = '<span class="rg-nm"></span><span class="rg-meta2"></span>'; $('.rg-nm', r)!.textContent = b.title + ':' + b.line; $('.rg-meta2', r)!.textContent = b.text.slice(0, 80); r.onclick = () => b.page ? edOpen(b.page, lineFrom(b.page, b.line)) : b.note ? noteOpen({ ...b.note, line: b.line }) : null; box.append(r); }
}
export const lineFrom = (n: BoardNode, line: number) => { const st = pageState(n); if (!st) return undefined; const doc = st.doc; return doc.line(clamp(line, 1, doc.lines)).from; };
function rgEmpty(key: string, filter = ''): HTMLElement {
  const box = el('div', 'rg-empty');
  if (isFs(key)) {
    const path = key.slice(FS_PREFIX.length), listing = rgDirectory(path);
    if (listing.status === 'pending') { box.textContent = 'loading…'; return box; }
    if (listing.status === 'unknown') { box.textContent = listing.message; return box; }
    if (listing.status === 'failed') {
      const button = el('button', null, 'Retry'); button.type = 'button';
      button.onclick = () => runCommand('wb-ranger-retry', key);
      box.append(listing.message + ' ', button);
      return box;
    }
  }
  box.textContent = filter ? 'no match for “' + filter + '”' : 'empty';
  return box;
}
export function rgPreview(e: RgEntry | undefined) {
  const box = $('#rg-prev')!; box.replaceChildren();
  if (!e) return;
  if (e.dir) { const l = rgEntries(e.key); box.append(...l.slice(0, 200).map(x => rgRow(x, false))); if (!l.length) box.append(rgEmpty(e.key)); return; }
  const pre = el('pre', 'rg-text');
  if (e.note) { const meta = el('div', 'rg-meta'); meta.textContent = [keyToAddr(e.key), e.note.path + (e.note.line > 1 ? ':' + e.note.line : ''), (e.note.tags || []).map(t => '#' + t).join(' ')].filter(Boolean).join(' · '); pre.textContent = e.note.body || '(empty)'; box.append(meta, pre); if (e.note.kind === 'file') rgBacklinks(box, e.note.title); return; }
  const ln = typeof e.link === 'object' ? e.link : null;   // a link view's entry; a symlink's link is its target, a string, and it previews as a file
  if (ln) { const meta = el('div', 'rg-meta'); meta.textContent = keyToAddr(e.key) + (ln.page ? ' · board page' : ln.note ? ' · ' + ln.note.path : ' · no page yet'); pre.textContent = ln.page ? pageText(ln.page).slice(0, 1200) : ln.note ? (ln.note.body || '(empty)') : 'Enter creates the page.'; box.append(meta, pre); rgBacklinks(box, ln.title); return; }
  if (e.n) {
    const n = e.n, L = live[n.id];
    if (n.kind === 'buffer') pre.textContent = pageText(n);
    else if (L?.term) pre.textContent = termLines(L, 60).join('\n');
    else if (n.kind === 'acp') pre.textContent = L?.backend?.text!(60) || '';
    else pre.textContent = (n as RefNode).text || '';
    const meta = el('div', 'rg-meta'); meta.textContent = [badgeOf(n), folderPath(n) ? 'in ' + folderPath(n) + '/' : 'loose on the canvas', (n as TermNode).cwd && n.kind === 'term' ? 'cwd ' + n.cwd : ''].filter(Boolean).join(' · ');
    box.append(meta, pre); return;
  }
  const fp = fsSplit(e.key.slice(FS_PREFIX.length)), path = fp.key;
  if (fp.h?.url === null) { pre.textContent = 'Unknown host @' + fp.h.name; box.append(pre); return; }
  if (!filePreviews.has(path)) { filePreviews.set(path, null); hFetch(fp.h, '/api/cat?path=' + encodeURIComponent(fp.p)).then(r => r.json()).then(j => { filePreviews.set(path, j.text); if (rgCur().e?.key === e.key) rgPreview(e); }).catch(() => { filePreviews.set(path, '(cannot read)'); }); }
  pre.textContent = filePreviews.get(path) ?? 'loading…'; box.append(pre);
}
export function renderRanger() {
  if (VIEW !== 'ranger' || !S || navigatorContext.signal.aborted) return;
  const { list, i, e } = rgCur(), par = rgParent(RG.dir);
  const pc = $('#rg-parent')!; pc.replaceChildren();
  if (par) { const pl = rgEntries(par); pc.append(...pl.map(x => rgRow(x, x.key === RG.dir))); }
  const cc = $('#rg-cur')!; cc.replaceChildren(...list.map((x, j) => rgRow(x, j === i)));
  if (!list.length) cc.append(rgEmpty(RG.dir, RG.filter));
  cc.querySelector('.on')?.scrollIntoView({ block: 'nearest' }); pc.querySelector('.on')?.scrollIntoView({ block: 'nearest' });
  rgPreview(e);
  $('#rg-path')!.textContent = rgLabel(RG.dir) + (e ? (RG.dir === 'root' ? ' › ' : '/') + e.name : '');
  const info = [];
  if (e?.n?.kind === 'frame') info.push(`folder · ${e.n.mode || 'free'} · ${e.n.shape || 'folder'}`); else if (e?.n) info.push(badgeOf(e.n)); else if (e) info.push(e.dir ? 'directory' : 'file' + (e.size != null ? ' · ' + fmtSize(e.size) : ''));
  if (e?.n && tagsOf(e.n).length) info.push(tagsOf(e.n).map(t => '#' + t).join(' '));
  info.push(`${list.length ? i + 1 : 0}/${list.length}`);
  if (RG.marks.size) info.push(`${RG.marks.size} marked`);
  if (RG.clip) info.push(`${RG.clip.keys.length} cut`);
  if (RG.filter && !RG.filtering) info.push(`filter: ${RG.filter}`);
  filterInput.hidden = !RG.filtering;
  $('#rg-info')!.textContent = info.join('   ');
}
function applySelection(entries: RgEntry[]) {
  if (!selection) return;
  const i = entries.findIndex(selection.matches);
  selection.found = i >= 0;
  selection = undefined;
  if (i >= 0) RG.sel[RG.dir] = i;
}
function applyListing(result: ListedDirectory) {
  const canonical = listings.get(result.dir);
  if (canonical?.status === 'ready') {
    RG.dir = FS_PREFIX + result.dir;
    applySelection(canonical.entries);
  } else applySelection(result.entries);
}
export function hideNavigator(): void { ++navigation; selection = undefined; RG.filtering = false; }
function visitDirectory(key: string, wanted?: RowSelection): Listing | undefined {
  ++navigation;
  hashCancelRestore();
  const fs = isFs(key) ? fsSplit(key.slice(FS_PREFIX.length)) : null;
  if (fs) key = FS_PREFIX + fs.key;
  RG.dir = key; RG.filter = ''; RG.filtering = false;
  selection = wanted;
  const listing = fs ? getListing(fs, true) : undefined;
  if (listing?.status === 'ready') applyListing(listing);
  else if (!listing && wanted) applySelection(rgEntries(key));
  renderRanger();
  return listing;
}
export function rgGo(key: string, selKey?: string) {
  visitDirectory(key, selKey ? { matches: e => e.key === selKey } : undefined);
}
function rgOpen(e: RgEntry | undefined, canvas?: boolean) {
  if (!e) return;
  if (e.dir && !canvas) return rgGo(e.key);
  if (e.n?.kind === 'frame') return jumpFolder(e.n);
  if (e.n && e.kind === 'iattn' && MODE.v === 'phone') return focusOpen(e.n);   // F-A13: a full-screen card, not a pan of the canvas viewer
  if (!canvas && e.n?.kind === 'ghost' && !e.n.dir && (e.n.path || e.n.noteId)) return ghostOpen(e.n);
  if (e.n) return e.n.kind === 'buffer' && !canvas ? edOpen(e.n) : jumpNode(e.n);
  if (e.note) return canvas ? rgFileOnCanvas(e.note.path, e.note.line) : noteOpen(e.note);
  if (e.go) return e.go();
  if (e.kind === 'file') {
    const { h, p } = fsSplit(e.key.slice(FS_PREFIX.length));
    if (h) toast('No Edwin connection to @' + h.name);
    else return canvas ? rgFileOnCanvas(p) : followFile(p);
  }
}
function rgFileOnCanvas(path: string, line?: number) {
  if (/\.pdf$/i.test(path)) return pdfFromPath(path);
  const c = viewCenterWorld();
  return frFileOpen(path, freeSpot(c.x - 210, c.y - 150, 420, 300), line);
}
const rgTargets = () => { const { e } = rgCur(); return RG.marks.size ? [...RG.marks] : e ? [e.key] : []; };
function rgShellHere() {
  const fsh = isFs(RG.dir) ? fsSplit(RG.dir.slice(FS_PREFIX.length)) : null, folder = !fsh && RG.dir !== 'root' ? S.nodes[RG.dir] : null;
  if (fsh?.h?.url === null) return toast('Unknown host @' + fsh.h.name);
  setView('canvas');
  const c = viewCenterWorld(), w = 560, h = 320;
  const n = addNode({ kind: 'term', backend: 'pty', shell: shellDefault(), name: 'sh' + (nodeList().filter(m => m.kind === 'term').length + 1), env: {}, ...freeSpot(c.x - w / 2, c.y - h / 2, w, h), w, h,
    cwd: fsh?.p || undefined, hostUrl: fsh?.h?.url || undefined, in: folder ? folder.id : undefined });
  jumpNode(n, 1, () => live[n.id]?.term?.focus());
}
function rgSelect(j: number): void {
  ++navigation; selection = undefined;
  if (j !== RG.sel[RG.dir]) hashCancelRestore();
  RG.sel[RG.dir] = j; renderRanger();
}
function rgMove(delta: number) {
  const { list, i } = rgCur();
  rgSelect(clamp(i + delta, 0, Math.max(0, list.length - 1)));
}
function rgOpenSelected(key?: string) {
  const { list, e } = rgCur();
  if (key !== undefined) { void rgOpen(list.find(row => row.key === key)); return; }
  if (!e && isFs(RG.dir) && rgDirectory(RG.dir.slice(FS_PREFIX.length)).status === 'failed') {
    runCommand('wb-ranger-retry', RG.dir);
  } else void rgOpen(e);
}
function rgCut() {
  const keys = rgTargets().filter(x => !isFs(x) && S.nodes[x]);
  if (keys.length) { RG.clip = { keys }; RG.marks.clear(); toast(`${keys.length} item(s) cut. Go to a folder to paste.`); }
  renderRanger();
}
function rgPaste() {
  if (!RG.clip) return toast('Nothing cut. Cut the selection first.');
  if (isFs(RG.dir)) return toast('Workspace items go into folders, not file directories.');
  const t = RG.dir === 'root' ? null : S.nodes[RG.dir] as FrameNode;
  for (const key of RG.clip.keys) { const n = S.nodes[key]; if (n && n !== t) adopt(n, t, null, true); }
  toast(`Moved ${RG.clip.keys.length} item(s) to ${t ? fullPath(t) + '/' : 'the canvas'}`);
  RG.clip = null; renderRanger();
}
function rgRename() {
  const n = rgCur().e?.n;
  if (n) askName('Rename ' + n.name, n.name, v => {
    n.name = clean(v); n.kind === 'frame' ? placeFrame(n) : updateAllTitles(); renderTree(); renderRanger(); dirty();
  });
}
function rgCreate(folder: boolean) {
  if (isFs(RG.dir)) return;
  askName(folder ? 'New folder name' : 'New page name', '', v => {
    const par = RG.dir === 'root' ? null : S.nodes[RG.dir] as FrameNode;
    let n: BoardNode;
    if (folder) {
      const c = viewCenterWorld();
      n = addNode({ kind: 'frame', name: clean(v), ...freeSpot(c.x - 300, c.y - 160, 600, 320), w: 600, h: 320, mode: 'free', shape: 'folder', in: undefined });
    } else n = openPage(v, null, true);
    if (par && n.in !== par.id) adopt(n, par, null, true);
    setView('ranger', { kind: 'address', addr: keyToAddr(RG.dir), select: n.id });
  });
}
function rgStartFilter() {
  ++navigation; selection = undefined;
  RG.filtering = true; RG.filter = filterInput.value = '';
  renderRanger(); filterInput.focus();
}
function rgFinishFilter(keep: boolean) {
  if (!keep) RG.filter = '';
  const focused = document.activeElement === filterInput;
  RG.filtering = false; renderRanger();
  if (focused && VIEW === 'ranger') focusView('ranger', true);
}
function rgBookmark(register: string, save: boolean) {
  if ([...register].length !== 1) return toast('A Navigator bookmark register is one character.');
  if (save) {
    RG.bm[register] = RG.dir; S.rgBookmarks = RG.bm; dirty();
    toast(`Bookmark ${register} → ${rgLabel(RG.dir)}`);
  } else {
    const dir = RG.bm[register];
    if (dir) rgGo(dir); else toast('No bookmark ' + register);
  }
}

function rgDelete() {
  if (ignoreRemoval()) return;
  const nodes = rgTargets().map(key => S.nodes[key]).filter(Boolean);
  if (!nodes.length) return toast('Select a board item first.');
  const label = nodes.length === 1 ? nodes[0].name : `${nodes.length} items`;
  removeItems(nodes, [], [], label);
  RG.marks.clear(); renderRanger(); toast(`Removed ${label}. Undo brings it back.`);
}
function registerNavigatorCommands({ commands }: ViewContext) {
  const command = (id: string, doc: string, action: () => void | Promise<void>, ...keys: string[]) => {
    const name = `wb-ranger-${id}` as const;
    commands.register(name, doc, action, undefined, undefined, 'ranger');
    for (const key of keys) commands.bind('ranger', key, name);
  };
  commands.bind('ranger', 'g a', 'wb-address');
  command('next', 'Navigator: next entry', () => rgMove(1), 'j', '<down>');
  command('previous', 'Navigator: previous entry', () => rgMove(-1), 'k', '<up>');
  command('first', 'Navigator: first entry', () => rgSelect(0), 'g g', '<home>');
  command('last', 'Navigator: last entry', () => rgMove(Infinity), 'G', '<end>');
  const screen = () => Math.max(1, Math.floor($('#rg-cur')!.clientHeight / 60)) * 2;
  command('page-down', 'Navigator: scroll down a page', () => rgMove(screen()), '<next>');
  command('page-up', 'Navigator: scroll up a page', () => rgMove(-screen()), '<prior>');
  commands.register('wb-ranger-parent', 'Navigator: parent directory', key => {
    const parent = rgParent(RG.dir); if (parent) rgGo(parent, key ?? RG.dir);
  }, { optional: 'string' }, undefined, 'ranger');
  for (const key of ['h', '<left>', 'DEL']) commands.bind('ranger', key, 'wb-ranger-parent');
  commands.register('wb-ranger-open-preview', 'Navigator: enter the preview directory', key => {
    const entry = rgCur().e; if (entry?.dir) rgGo(entry.key, key);
  }, { optional: 'string' }, undefined, 'ranger');
  commands.register('wb-ranger-open', 'Navigator: open the selected entry', rgOpenSelected, { optional: 'string' }, undefined, 'ranger');
  for (const key of ['l', '<right>', 'RET']) commands.bind('ranger', key, 'wb-ranger-open');
  commands.register('wb-ranger-retry', 'Navigator: retry the directory listing', (dir = RG.dir) => {
    if (isFs(dir)) { rgDirectory(dir.slice(FS_PREFIX.length), true); renderRanger(); }
  }, { optional: 'string' }, undefined, 'ranger');
  command('open-canvas', 'Navigator: open the selected entry on the canvas', () => { void rgOpen(rgCur().e, true); }, 'o');
  command('edit', 'Navigator: open the selected page in the editor', () => { const n = rgCur().e?.n; if (n?.kind === 'buffer') edOpen(n); }, 'e');
  command('home', 'Navigator: home files', () => rgGo(FS_PREFIX + rgHome()), 'g h');
  command('root', 'Navigator: workspace root', () => rgGo('root'), 'g w', 'g r');
  command('filter', 'Navigator: filter entries', rgStartFilter, '/');
  commands.register('wb-ranger-filter-apply', 'Navigator: keep the current filter', () => { if (RG.filtering) rgFinishFilter(true); }, undefined, () => RG.filtering, 'ranger');
  commands.register('wb-ranger-filter-cancel', 'Navigator: cancel filtering', () => { if (RG.filtering) rgFinishFilter(false); }, undefined, () => RG.filtering, 'ranger');
  commands.bind('ranger-filter', 'RET', 'wb-ranger-filter-apply');
  commands.bind('ranger-filter', 'ESC', 'wb-ranger-filter-cancel');
  command('clear', 'Navigator: clear marks, cut entries and filter', () => { RG.marks.clear(); RG.clip = null; rgFinishFilter(false); }, 'ESC');
  const toggleMark = (key: string) => { if (!RG.marks.delete(key)) RG.marks.add(key); };
  command('mark', 'Navigator: toggle the mark and select the next entry', () => {
    const { e, i, list } = rgCur(); if (e) toggleMark(e.key); rgSelect(Math.min(i + 1, Math.max(0, list.length - 1)));
  }, 'SPC');
  command('invert-marks', 'Navigator: invert marks for the visible entries', () => { for (const row of rgList()) toggleMark(row.key); renderRanger(); }, 'v');
  command('cut', 'Navigator: cut marked or selected board items', rgCut, 'd d');
  command('paste', 'Navigator: paste cut board items here', rgPaste, 'p p');
  command('copy-path', 'Navigator: copy the selected path', () => {
    const e = rgCur().e; if (e) copyText(e.n ? (e.n.kind === 'frame' ? fullPath(e.n) + '/' : pathOf(e.n.id)) : e.key.slice(3));
  }, 'y p');
  command('delete', 'Navigator: remove marked or selected board items', rgDelete, 'D D');
  for (const key of ['C-z', '<super-z>']) commands.bind('ranger', key, 'wb-selection-undo-remove');
  command('rename', 'Navigator: rename the selected item', rgRename, 'r');
  command('new-folder', 'Navigator: create a folder here', () => rgCreate(true), '+');
  command('new-page', 'Navigator: create a page here', () => rgCreate(false), 'n');
  command('shell', 'Navigator: open a shell here', rgShellHere, 'S');
  for (const [mode, ...keys] of [['free', '1'], ['pack', '2'], ['tile', '3', '5'], ['stack', '4']] as const) {
    command(`folder-${mode}`, `Navigator: set the selected folder to ${mode}`, () => {
      const n = rgCur().e?.n; if (n?.kind === 'frame') { setMode(n, mode); renderRanger(); }
    }, ...keys);
  }
  command('focus', 'Navigator: fit the selected folder in the canvas or focus the card', () => {
    const n = rgCur().e?.n; if (n) focusOpen(n);
  }, 'f');
  commands.bind('ranger', '] d', 'wb-journal-next-day');
  commands.bind('ranger', '[ d', 'wb-journal-previous-day');
  for (const [prefix, action, verb] of [['m', 'set', 'Set'], ["'", 'jump', 'Jump to']] as const) {
    const save = action === 'set', name = `wb-ranger-bookmark-${action}` as const;
    commands.register(name, `Navigator: ${verb.toLowerCase()} a bookmark`, register => rgBookmark(register, save), {
      string: 'Bookmark register: ',
      argument: () => {
        const key = keyEvent()?.key;
        return key && [...key].length === 1 ? key : undefined;
      },
    }, undefined, 'ranger');
    commands.bind('ranger', `${prefix} RET`, name);
    // Edwin chooses a command for each leaf. The actual character is its argument,
    // and the prompt also accepts registers that aren't on a printable ASCII key.
    for (let code = 32; code <= 126; code++) {
      const register = String.fromCharCode(code), key = code === 32 ? 'SPC' : register;
      commands.bind('ranger', `${prefix} ${key}`, name);
    }
  }
}

// ------------------------------------------------------------------ the path grammar and one navigator over every relation
// Every node has an address `relation:path`: board:/Research/canvas · fs:@build1/srv (host omitted for the serving daemon) ·
// note:Title#Heading#^anchor · tag:grc/vocab · journal:2026/10/10 · link:Page. The navigator walks these relations
// with the same columns; the canvas shows the active perspective;
// the URL hash carries the current address so that every place is a link.
const ADDR_KINDS = ['board', 'fs', 'note', 'tag', 'journal', 'link', 'attn'];
/* What resolveAddr finds at an address: the navigator key with its node, entries and canonical address; or only an error. */
interface AddrResolution { error?: string; key: string; n: BoardNode | null; entries: RgEntry[]; addr: string }
export function parseAddr(a: string | null | undefined): BoardAddr | null {
  const m = String(a || '').match(/^\s*([a-z]+):([\s\S]*)$/); if (!m || !ADDR_KINDS.includes(m[1])) return null;
  let rest = m[1] === 'fs' ? m[2] : m[2].trimEnd(), host = null;
  if (m[1] === 'fs' && rest.startsWith('@')) { const hm = rest.match(/^@([^/~]+)([\s\S]*)$/); if (!hm) return null; host = hm[1]; rest = hm[2]; }
  return { kind: m[1], host, path: rest };
}
function fsAddr(hostUrl: string | undefined, path: string | undefined): string { const h = hostUrl ? hostByUrl(hostUrl) : null; return 'fs:' + (h ? '@' + fsHostId(h) : '') + (path || '~'); }
export function addrOf(n: BoardNode | null | undefined): string {
  if (!n) return '';
  if (n.kind === 'frame' && n.derived === 'fs') return fsAddr(n.fsHost, n.fsPath);
  if (n.kind === 'frame' && n.derived === 'tag') return 'tag:' + n.tag;
  if (n.kind === 'ghost' && n.alias) return addrOf(S.nodes[n.alias]);
  if (n.kind === 'ghost') return fsAddr(n.host, n.path);
  if (n.kind === 'frame' && n.derived === 'process') return S.nodes[n.owner!] ? addrOf(S.nodes[n.owner!]) : 'board:/' + n.name;
  if (S.manual && perspCur() !== 'manual') {   // inside a derived perspective the board address is still the manual one
    const parts: string[] = []; let cur = S.manual.in[n.id], g = 0;
    while (cur && g++ < 40) { const f = S.manual.frames[cur] || S.nodes[cur]; if (!f) break; parts.unshift(f.name); cur = S.manual.in[cur]; }
    return 'board:/' + [...parts, n.name].join('/');
  }
  return 'board:/' + (n.kind === 'frame' ? fullPath(n) : (folderPath(n) ? folderPath(n) + '/' : '') + n.name);
}
// navigator keys <-> addresses. Keys: node id · 'root' · 'fs:[@host:]path' · 'tag:x' · 'note:<id>' · 'journal:Y/M/D' · 'link:Title'
export function keyToAddr(key: string): string {
  if (key === 'root') return 'board:/';
  if (isFs(key)) return key.replace(/^fs:(@[^:]+):/, 'fs:$1');
  if (key.startsWith('note:')) { const r = noteById(key.slice(5)); return r ? 'note:' + noteAddrPath(r) : key; }
  if (/^(tag|journal|link|attn):/.test(key)) return key;
  return S.nodes[key] ? addrOf(S.nodes[key]) : key;
}
export function addrToKey(addr: string): string | null {
  const a = parseAddr(addr);
  return a && addrKey(a);
}
function addrKey(a: BoardAddr): string | null {
  if (a.kind === 'board') { const p = a.path.replace(/^\/+|\/+$/g, ''); if (!p) return 'root'; const f = findFolder(p); if (f) return f.id; const n = boardAt(p); return n ? n.id : null; }
  if (a.kind === 'fs') { const h = a.host ? fsHost(a.host) : null; if (a.host && !h) return null; return FS_PREFIX + (h ? '@' + fsHostId(h) + ':' : '') + (a.path || '~'); }
  if (a.kind === 'note') { if (!a.path) return 'note:'; const r = noteByAddrPath(a.path); return r ? 'note:' + r.id : null; }
  if (a.kind === 'journal') { let p = a.path.replace(/^\/+|\/+$/g, ''); if (p === 'today') p = today().replace(/-/g, '/'); else if (/^\d{4}-\d{2}-\d{2}$/.test(p)) p = p.replace(/-/g, '/'); return 'journal:' + p; }
  if (a.kind === 'link') return 'link:' + a.path.replace(/^\/+|\/+$/g, '');
  if (a.kind === 'attn') return 'attn:' + a.path.replace(/^\/+|\/+$/g, '');
  return a.kind + ':' + a.path;
}
export function boardAt(p: string): BoardNode | null { const parts = p.split('/'), name = parts.pop()!.toLowerCase(), dir = parts.join('/').toLowerCase(); return nodeList().find(n => n.name.toLowerCase() === name && folderPath(n).toLowerCase() === dir) || nodeList().find(n => n.name.toLowerCase() === name) || null; }
export function resolveAddr(addr: string): AddrResolution {
  const a = parseAddr(addr); if (!a) return { error: 'not an address: ' + addr + ' (relation:path; relations ' + ADDR_KINDS.join(', ') + ')' } as AddrResolution;
  const key = addrKey(a); if (key == null) return { error: 'nothing at ' + addr } as AddrResolution;
  const n = S.nodes[key] || null;
  return { key, n, entries: rgEntries(key), addr: keyToAddr(key) };
}
// The navigator reads files and headings from the notes index.
/* The heading tree of one notes file (noteTree): each row's parent id, each id's children, and the file's own row. */
interface NoteTreeIndex { parent: Record<string, string | null>; kids: Record<string, NoteRow[]>; file: NoteRow | undefined }
/* One link of the notes index (/api/links). */
interface NotesLink { src: string; srcFile: string; dst: string; dstFile: string | null; kind: string; path: string; line: number }
/* The notes index's link graph (/api/links): its links, its files by id, and backlink counts by file id. */
interface NotesLinkGraph { links: NotesLink[]; files: Record<string, { title: string }>; backlinks: Record<string, number> }
/* What a link points at: a board page, or a file of the notes index. */
type NavLinkEntity = { title: string; page: PageNode; note?: undefined } | { title: string; note: NoteRow; page?: undefined };
/* A line that links to a title (backlinksOfTitle). */
interface NavBacklink { title: string; page?: PageNode; note?: NoteRow | null; line: number; text: string }
/* A journal file of the notes index, with its date parts. */
interface NoteJournalRow { r: NoteRow; y: string; mo: string; d: string }
/* A day of the journal tree: a board page, an index file, or today with no entry yet. */
interface JournalDayEntry { day: string; page?: PageNode; note?: NoteRow; empty?: boolean }
export const NOTES: { rows: NoteRow[]; at: number; byPath: Record<string, NoteRow[]>; tree?: Record<string, NoteTreeIndex> } = { rows: [], at: 0, byPath: {} };
let coldNotes: Promise<NoteRow[]> | null = null;
function notesReady(): Promise<NoteRow[]> { return coldNotes ??= notesLoad().finally(() => { coldNotes = null; }); }
export async function notesLoad(force?: boolean): Promise<NoteRow[]> {
  if (!force && Date.now() - NOTES.at < 30000) return NOTES.rows;
  try { const j = await (await hFetch(null, '/api/nodes?limit=20000')).json(); NOTES.rows = j.nodes || []; } catch { NOTES.rows = []; }
  NOTES.at = Date.now(); NOTES.byPath = {}; NOTES.tree = {}; for (const r of NOTES.rows) (NOTES.byPath[r.path] ||= []).push(r);
  linksLoad(force);
  if (VIEW === 'ranger') renderRanger();
  return NOTES.rows;
}
const noteFiles = () => NOTES.rows.filter(r => r.kind === 'file');
export const noteById = (id: string): NoteRow | null => NOTES.rows.find(r => r.id === id) || null;
function noteAddrPath(r: NoteRow): string { const f = r.kind === 'file' ? r : (NOTES.byPath[r.path] || []).find(x => x.kind === 'file'); const t = (f || r).title.replace(/[#]/g, ''); if (r.kind === 'file') return t; const an = String(r.id).match(/#\^([\w-]+)$/); return t + '#' + r.title.replace(/[#]/g, '') + (an ? '#^' + an[1] : ''); }
export function noteByAddrPath(p: string): NoteRow | null {
  const am = p.match(/^#?\^([\w-]+)$/); if (am) return NOTES.rows.find(x => String(x.id).endsWith('#^' + am[1])) || null;   // an anchor alone finds its block anywhere
  const segs = p.split('#'), title = segs[0], anchor = segs.length > 1 && /^\^/.test(segs[segs.length - 1]) ? segs.pop() : undefined, heading = segs.length > 1 ? segs[segs.length - 1] : undefined;
  const f = noteFiles().find(r => r.title.toLowerCase() === title.toLowerCase()) || noteFiles().find(r => r.path.replace(/\.(md|org)$/, '').toLowerCase() === title.toLowerCase());
  if (!f) return null;
  if (!anchor && !heading) return f;
  const rows = NOTES.byPath[f.path] || [];
  if (anchor) { const an = anchor.replace(/^\^/, ''); const r = rows.find(x => String(x.id).endsWith('#^' + an)); if (r) return r; }
  return heading ? rows.find(x => x.kind !== 'file' && x.title.toLowerCase() === heading.toLowerCase()) || null : null;
}
export const LINKS: { g: NotesLinkGraph | null; at: number; p: Promise<NotesLinkGraph | null> | null } = { g: null, at: 0, p: null };
// A 503 (edwind down or not configured) leaves no index graph; board pages still link among themselves.
export function linksLoad(force?: boolean): Promise<NotesLinkGraph | null> {
  if (LINKS.p) return LINKS.p;   // one fetch in flight: every caller awaits the same one
  if (!force && Date.now() - LINKS.at < 30000) return Promise.resolve(LINKS.g);
  return LINKS.p = (async () => { try { const r = await hFetch(null, '/api/links'), j = await r.json(); LINKS.g = r.ok && Array.isArray(j?.links) && j.files ? j : null; } catch { LINKS.g = null; } LINKS.at = Date.now(); LINKS.p = null; if (VIEW === 'ranger') renderRanger(); return LINKS.g; })();
}
const WIKI_RE = /\[\[([^\[\]\n]+)\]\]/g;
const linkTitle = (t: string) => t.replace(/^id:/, '').split('#')[0].trim();
// a "page-like" thing: a board page or an index file. Board pages win when a title is both.
export function linkEntity(title: string): NavLinkEntity | null { const p = findPage(title); if (p) return { title: p.name, page: p }; const r = noteFiles().find(f => f.title.toLowerCase() === String(title).toLowerCase() || f.path.replace(/\.(md|org)$/, '').toLowerCase() === String(title).toLowerCase()); return r ? { title: r.title, note: r } : null; }
export function linkEntities(): NavLinkEntity[] { const out: NavLinkEntity[] = pages().map(p => ({ title: p.name, page: p })), seen = new Set(out.map(e => e.title.toLowerCase())); for (const r of noteFiles()) if (!seen.has(r.title.toLowerCase())) { out.push({ title: r.title, note: r }); seen.add(r.title.toLowerCase()); } return out; }
// titles an entity links to, with how many times (the pick rule for multi-parent nodes = the parent that links most)
export function linkTargets(e: NavLinkEntity): { title: string; n: number }[] {
  const c: Record<string, number> = {};
  if (e.page) for (const m of pageText(e.page).matchAll(WIKI_RE)) { const t = linkTitle(m[1]); if (t && t.toLowerCase() !== e.title.toLowerCase()) c[t] = (c[t] || 0) + 1; }
  else if (LINKS.g) for (const l of LINKS.g.links) if (l.srcFile === e.note.id) { const t = l.dstFile ? (LINKS.g.files[l.dstFile]?.title || linkTitle(l.dst)) : l.kind === 'title' || l.kind === 'file' ? linkTitle(l.dst) : null; if (t && l.dstFile !== e.note.id) c[t] = (c[t] || 0) + 1; }
  return Object.entries(c).sort((a, b) => b[1] - a[1]).map(([t, n]) => ({ title: t, n }));
}
export function backlinkCount(x: string | PageNode | NoteRow): number {   // x: a board page, an index file row, or a title
  const title = typeof x === 'string' ? x : x.kind === 'buffer' ? (x as PageNode).name : (x as NoteRow).title, low = title.toLowerCase();
  let n = 0;
  for (const p of pages()) if (p.name.toLowerCase() !== low) for (const m of pageText(p).matchAll(WIKI_RE)) if (linkTitle(m[1]).toLowerCase() === low) n++;
  if (LINKS.g) { const f = Object.entries(LINKS.g.files).find(([, v]) => v.title.toLowerCase() === low); if (f) n += LINKS.g.backlinks[f[0]] || 0; }
  return n;
}
export function backlinksOfTitle(title: string): NavBacklink[] {
  const low = title.toLowerCase(), out: NavBacklink[] = [];
  for (const p of pages()) if (p.name.toLowerCase() !== low) { const lines = pageText(p).split('\n'); lines.forEach((ln, i) => { for (const m of ln.matchAll(WIKI_RE)) if (linkTitle(m[1]).toLowerCase() === low) out.push({ title: p.name, page: p, line: i + 1, text: ln.trim() }); }); }
  if (LINKS.g) { const f = Object.entries(LINKS.g.files).find(([, v]) => v.title.toLowerCase() === low); if (f) for (const l of LINKS.g.links) if (l.dstFile === f[0] && l.srcFile !== f[0]) { const row = noteById(l.src) || noteById(l.srcFile); out.push({ title: LINKS.g.files[l.srcFile]?.title || l.path, note: row, line: l.line, text: '[[' + l.dst + ']]' }); } }
  return out;
}
const JOURNAL_RE = /^(?:journal|daily|dailies)\/(\d{4})-(\d{2})-(\d{2})\.(?:md|org)$/;
const journalRows = (): NoteJournalRow[] => noteFiles().map(r => { const m = r.path.match(JOURNAL_RE) || r.title.match(/^(\d{4})-(\d{2})-(\d{2})$/); return m ? { r, y: m[1], mo: m[2], d: m[3] } : null; }).filter(Boolean) as NoteJournalRow[];
// the heading tree of a file. A heading's parent is the nearest heading above it with a smaller level; a list item hangs under
// the nearest heading above it; everything else hangs from the file. Computed once per index load, per file.
export function noteTree(path: string): NoteTreeIndex {
  const t = (NOTES.tree ||= {}); if (t[path]) return t[path];
  const rows = (NOTES.byPath[path] || []).filter(x => x.kind !== 'file').slice().sort((a, b) => a.line - b.line), file = (NOTES.byPath[path] || []).find(x => x.kind === 'file');
  const parent: Record<string, string | null> = {}, kids: Record<string, NoteRow[]> = {}, stack: NoteRow[] = [];   // stack of open headings [row]
  for (const r of rows) {
    if (r.kind === 'heading') { while (stack.length && stack[stack.length - 1].level! >= (r.level || 1)) stack.pop(); parent[r.id] = stack.length ? stack[stack.length - 1].id : (file ? file.id : null); stack.push(r); }
    else parent[r.id] = stack.length ? stack[stack.length - 1].id : (file ? file.id : null);
    (kids[parent[r.id] as string] ||= []).push(r);
  }
  return t[path] = { parent, kids, file };
}
export const noteKids = (r: NoteRow): NoteRow[] => (noteTree(r.path).kids[r.id] || []);
const noteParent = (r: NoteRow): NoteRow | null => { const p = noteTree(r.path).parent[r.id]; return p ? noteById(p) : null; };
function noteEntry(r: NoteRow): RgEntry { const kids = noteKids(r), bl = r.kind === 'file' ? backlinkCount(r) : 0; return { key: 'note:' + r.id, name: r.title, kind: r.kind === 'file' ? 'inote' : 'iblock', dir: kids.length > 0, note: r, meta: [r.kind === 'file' ? (kids.length ? String(kids.length) : '') : (r.kind === 'item' ? 'item' : 'h' + r.level), bl ? '← ' + bl : ''].filter(Boolean).join(' · ') }; }
function rgPerspRoots(): RgEntry[] {
  if (!NOTES.at) notesReady();
  const out: RgEntry[] = [{ key: 'tag:', name: '# tags', kind: 'persp', dir: true, meta: 'tag:' }, { key: 'note:', name: '¶ notes', kind: 'persp', dir: true, meta: 'note:' }, { key: 'journal:', name: '▦ journal', kind: 'persp', dir: true, meta: 'journal:' }, { key: 'link:', name: '⇄ links', kind: 'persp', dir: true, meta: 'link:' }];
  out.push({ key: 'attn:', name: '! attention', kind: 'persp', dir: true, meta: attnCount() ? String(attnCount()) : '' });
  return out;
}
function allTags(): string[] { const t = new Set<string>(); for (const n of nodeList()) for (const x of tagsOf(n)) if (x !== 'aggregator') t.add(x); for (const r of NOTES.rows) for (const x of r.tags || []) t.add(String(x).toLowerCase()); return [...t].sort(); }
function rgRelList(key: string): RgEntry[] {
  const [kind, rest] = [key.slice(0, key.indexOf(':')), key.slice(key.indexOf(':') + 1)];
  if (kind === 'attn') return attnList();
  if (kind === 'tag') {
    const tags = allTags(), pre = rest ? rest + '/' : '';
    const subs = [...new Set(tags.filter(t => t.startsWith(pre) && t !== rest).map(t => pre + t.slice(pre.length).split('/')[0]))];
    const out: RgEntry[] = subs.map(t => ({ key: 'tag:' + t, name: '#' + t.slice(pre.length), kind: 'itag', dir: true, meta: String(nodeList().filter(n => tagsOf(n).includes(t)).length + NOTES.rows.filter(r => (r.tags || []).map(x => String(x).toLowerCase()).includes(t)).length) }));
    if (rest) { for (const n of nodeList()) if (tagsOf(n).includes(rest)) out.push(rgEntryOf(n)); for (const r of NOTES.rows) if ((r.tags || []).map(x => String(x).toLowerCase()).includes(rest)) out.push(noteEntry(r)); }
    return out;
  }
  if (kind === 'note') { if (!rest) return noteFiles().sort((a, b) => a.path.localeCompare(b.path)).map(noteEntry); const r = noteById(rest); return r ? noteKids(r).map(noteEntry) : []; }
  if (kind === 'journal') {
    const rows = journalRows(), parts = rest.split('/').filter(Boolean);
    if (parts.length === 0) return [...new Set(rows.map(x => x.y))].sort().reverse().map(y => ({ key: 'journal:' + y, name: y, kind: 'ijournal', dir: true, meta: String(rows.filter(x => x.y === y).length) }));
    if (parts.length === 1) return [...new Set(rows.filter(x => x.y === parts[0]).map(x => x.mo))].sort().reverse().map(mo => ({ key: 'journal:' + parts[0] + '/' + mo, name: parts[0] + '-' + mo, kind: 'ijournal', dir: true, meta: String(rows.filter(x => x.y === parts[0] && x.mo === mo).length) }));
    if (parts.length === 2) return rows.filter(x => x.y === parts[0] && x.mo === parts[1]).sort((a, b) => b.d.localeCompare(a.d)).map(x => ({ ...noteEntry(x.r), key: 'journal:' + x.y + '/' + x.mo + '/' + x.d, name: x.y + '-' + x.mo + '-' + x.d + (x.r.title !== x.y + '-' + x.mo + '-' + x.d ? '  ' + x.r.title : '') }));
    const x = rows.find(x => x.y === parts[0] && x.mo === parts[1] && x.d === parts[2]); return x ? (NOTES.byPath[x.r.path] || []).filter(r => r.kind !== 'file').map(noteEntry) : [];
  }
  if (kind === 'link') {
    const entry = (e: NavLinkEntity, n?: number): RgEntry => { const out = linkTargets(e).length, bl = backlinkCount(e.title); return { key: 'link:' + e.title, name: e.title, kind: e.page ? 'buffer' : 'inote', dir: out > 0, n: e.page, note: e.note, link: e, meta: [n ? '×' + n : '', out ? '→ ' + out : '', bl ? '← ' + bl : ''].filter(Boolean).join(' ') }; };
    if (!rest) return linkEntities().map((e): [NavLinkEntity, number, number] => [e, linkTargets(e).length, backlinkCount(e.title)]).filter(([, o, i]) => o || i).sort((a, b) => (b[2] - a[2]) || (b[1] - a[1]) || a[0].title.localeCompare(b[0].title)).map(([e]) => entry(e));
    const e = linkEntity(rest); if (!e) return [];
    return linkTargets(e).map(({ title, n }) => { const q = linkEntity(title); return q ? entry(q, n > 1 ? n : 0) : { key: 'link:' + title, name: title, kind: 'ghost', dir: false, link: { title }, meta: 'no page yet', go: () => openPage(title) }; });
  }
  return [];
}
function rgRelParent(key: string): string {
  const [kind, rest] = [key.slice(0, key.indexOf(':')), key.slice(key.indexOf(':') + 1)];
  if (!rest) return 'root';
  if (kind === 'attn') return 'attn:';
  if (kind === 'tag') return rest.includes('/') ? 'tag:' + rest.slice(0, rest.lastIndexOf('/')) : 'tag:';
  if (kind === 'journal') { const parts = rest.split('/').filter(Boolean); parts.pop(); return 'journal:' + parts.join('/'); }
  if (kind === 'note') { const r = noteById(rest); const p = r && r.kind !== 'file' && noteParent(r); return p ? 'note:' + p.id : 'note:'; }
  return kind + ':';
}
// the journal as a tree (year > month > day) over journal/YYYY-MM-DD.md and board pages named by date
export const journalDays = (): JournalDayEntry[] => { const days: Record<string, JournalDayEntry> = {}; for (const p of pages()) if (isJournal(p)) days[p.name] = { day: p.name, page: p }; for (const x of journalRows()) { const d = x.y + '-' + x.mo + '-' + x.d; if (!days[d]) days[d] = { day: d, note: x.r }; } return Object.values(days).sort((a, b) => a.day.localeCompare(b.day)); };
const journalKey = (day: string) => 'journal:' + day.replace(/-/g, '/');
export function journalCurrentDay(): string {
  if (VIEW === 'ranger') { const m = String(RG.dir).match(/^journal:(\d{4})\/(\d{2})\/(\d{2})$/); if (m) return m[1] + '-' + m[2] + '-' + m[3]; const e = rgCur().e; const k = e && String(e.key).match(/^journal:(\d{4})\/(\d{2})\/(\d{2})$/); if (k) return k[1] + '-' + k[2] + '-' + k[3]; if (e?.note) { const r = journalRows().find(x => x.r === e.note); if (r) return r.y + '-' + r.mo + '-' + r.d; } if (e?.n && isJournal(e.n)) return e.n.name; }
  if (VIEW === 'editor' && ED.node && isJournal(ED.node)) return ED.node.name;
  const n = n0(); if (n && isJournal(n)) return n.name;
  return today();
}
export async function journalOpen(day: string, quiet?: boolean) {
  if (day === 'today') day = today();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) { toast('A day is YYYY-MM-DD.'); return null; }
  const p = findPage(day); if (p) { if (VIEW === 'ranger') rgGo(journalKey(day)); else edOpen(p); return p; }
  const origin = VIEW, nav = viewNavigation;
  const show = (r: NoteRow) => {
    if (nav !== viewNavigation) return;
    if (origin === 'ranger') rgGo(journalKey(day)); else void noteOpen(r, origin);
  };
  await notesLoad(); const x = journalRows().find(x => x.y + '-' + x.mo + '-' + x.d === day);
  if (x) { show(x.r); return x.r; }
  try { const r = await hFetch(null, '/api/journal', { method: 'POST', body: JSON.stringify({ day }), headers: { 'Content-Type': 'application/json' } }); const j = await r.json(); if (!r.ok) throw new Error(j.error || r.status); await notesLoad(true); const y = journalRows().find(x => x.y + '-' + x.mo + '-' + x.d === day); if (!quiet) toast((j.created ? 'Created ' : 'Opened ') + j.path); if (y) show(y.r); return y ? y.r : null; } catch (e) { toast('Journal: ' + e.message); return null; }
}
export function journalStep(delta: number) {
  const cur = journalCurrentDay(), days = journalDays().map(d => d.day);
  const next = delta > 0 ? days.find(d => d > cur) : days.slice().reverse().find(d => d < cur);
  if (!next) { if (delta > 0 && cur < today()) return journalOpen(today()); toast(delta > 0 ? 'No later journal entry (today is ' + today() + ').' : 'No earlier journal entry.'); return null; }
  return journalOpen(next, true);
}
export function journalPerspBuild(related: Set<string>): void {
  const frames: Record<string, FrameNode> = {}, c = viewCenterWorld(); let gx = c.x - 600;
  const frameFor = (key: string, name: string, parent?: FrameNode) => { if (frames[key]) return frames[key]; const f = addNode({ kind: 'frame', name, mode: 'pack', shape: 'folder', derived: 'journal', journal: key, in: null, x: gx, y: c.y - 200, w: 560, h: 320 }); if (parent) adopt(f, parent, null, true); else gx += 620; return frames[key] = f; };
  const now = today(), days = journalDays(); if (!days.some(d => d.day === now)) days.push({ day: now, empty: true });
  for (const d of days.sort((a, b) => a.day.localeCompare(b.day))) {
    const [y, mo] = d.day.split('-'), yf = frameFor(y, y), mf = frameFor(y + '-' + mo, y + '-' + mo, yf);
    if (d.page) { related.add(d.page.id); adopt(d.page, mf, null, true); continue; }
    const g: GhostNode = { id: uid('n'), kind: 'ghost', ghost: true, journalDay: d.day, noteId: d.note ? d.note.id : undefined, name: d.day + (d.empty ? '  (today, no entry yet)' : d.note && d.note.title !== d.day ? '  ' + d.note.title : ''), in: mf.id, order: 1e9, x: mf.x + PAD, y: mf.y + PAD, w: 300, h: 54 };
    S.nodes[g.id] = g; mount(g); renumber(mf); relayout(mf);
  }
}
// the link perspective, rooted at one page (the MOC view). A page sits under the parent that links to it most; other parents hold a copy.
export function linkPerspBuild(related: Set<string>): void {
  const rootT = PERSP.linkRoot, root = rootT && linkEntity(rootT); if (!root) { PERSP.linkWait = 'no page named ' + rootT; return; }
  const best: Record<string, { parent: string; parentTitle: string; n: number; title: string }> = {}, order = [root.title.toLowerCase()], q = [root], seen = new Set(order), edges: [string, string, number][] = [];
  while (q.length) { const e = q.shift()!; for (const { title, n } of linkTargets(e)) { const low = title.toLowerCase(); if (low === root.title.toLowerCase()) continue; edges.push([e.title, title, n]); if (!best[low] || best[low].n < n) best[low] = { parent: e.title.toLowerCase(), parentTitle: e.title, n, title }; if (!seen.has(low)) { seen.add(low); order.push(low); const q2 = linkEntity(title); if (q2 && order.length < 200) q.push(q2); } } }
  const childrenOf = (low: string) => order.filter(x => best[x] && best[x].parent === low).sort((a, b) => best[b].n - best[a].n);
  const c = viewCenterWorld(), frames: Record<string, FrameNode> = {};
  const build = (e: NavLinkEntity, parentF: FrameNode | null, depth: number) => {
    const low = e.title.toLowerCase(), kids = childrenOf(low);
    const f = addNode({ kind: 'frame', name: '⇄ ' + e.title, mode: 'pack', shape: 'folder', derived: 'link', linkTitle: e.title, in: null, x: c.x - 300, y: c.y - 200, w: 600, h: 340 }); frames[low] = f; if (parentF) adopt(f, parentF, null, true);
    if (e.page) { related.add(e.page.id); adopt(e.page, f, null, true); } else ghostIn(f, { noteId: e.note.id, name: e.title, meta: '← ' + backlinkCount(e.title) });
    for (const low2 of kids) { const t = best[low2].title, q2 = linkEntity(t); if (q2 && childrenOf(low2).length && depth < 4) build(q2, f, depth + 1); else if (q2?.page) { related.add(q2.page.id); adopt(q2.page, f, null, true); } else if (q2) ghostIn(f, { noteId: q2.note.id, name: t, meta: '← ' + backlinkCount(t) }); else ghostIn(f, { linkTitle: t, name: t, meta: 'no page yet' }); }
    for (const [from, to, n] of edges) if (from.toLowerCase() === low && best[to.toLowerCase()]?.parent !== low) { const q2 = linkEntity(to); ghostIn(f, { alias: q2?.page?.id, noteId: q2?.note?.id, linkTitle: !q2 ? to : undefined, name: to, meta: (n > 1 ? '×' + n + ' ' : '') + (q2 ? 'also under ' + best[to.toLowerCase()].parentTitle : 'no page yet') }); }
    return f;
  };
  build(root, null, 0);
}
function ghostIn(f: FrameNode, props: Partial<GhostNode> & { name: string }): GhostNode { const g: GhostNode = { id: uid('n'), kind: 'ghost', ghost: true, in: f.id, order: 1e9, x: f.x + PAD, y: f.y + PAD, w: 300, h: 54, ...props }; S.nodes[g.id] = g; mount(g); renumber(f); relayout(f); return g; }
export function linkPerspFrom(title: string): void { const e = title && linkEntity(title); if (!e) { toast('No page or note named ' + title); return; } PERSP.linkRoot = e.title; if (perspCur() === 'link') { perspClear(); perspBuild('link'); restack(); renderTree(); renderLinks(); dirty(); toast('Links from ' + e.title); } else perspSet('link'); }
export function noteOpen(r: { path: string; line?: number }, origin = VIEW) {
  return followFile(r.path, r.line, origin);
}
function showResolution(r: AddrResolution) {
  if (r.key !== 'root' && r.n?.kind !== 'frame' && !r.entries.length && !isFs(r.key) && !/^(attn|tag|note|journal|link):$/.test(r.key)) rgGo(rgParent(r.key) || 'root', r.key);
  else rgGo(r.key);
}

async function visitSelection(key: string, wanted: RowSelection, missing: string): Promise<void> {
  const listing = visitDirectory(key, wanted);
  const here = navigation;
  const result = listing?.status === 'pending' ? await listing.ready : listing;
  if (VIEW !== 'ranger' || here !== navigation) return;
  if (result && result.status !== 'ready') throw new Error(result.message);
  if (!wanted.found) throw new Error(missing);
}

export async function openNavigatorTarget(t: JsonObject): Promise<void> {
  if (t.kind === 'file') {
    const path = t.path as string;
    if (!/^(\/|~\/)/.test(path)) throw new Error('Navigator files require an absolute path or ~/');
    const dir = path.slice(0, path.lastIndexOf('/')) || '/';
    const name = path.slice(path.lastIndexOf('/') + 1);
    return visitSelection(FS_PREFIX + dir, { matches: e => e.name === name }, 'No file at ' + path);
  }
  const r = resolveAddr(t.addr as string);
  if (r.error) throw new Error(r.error);
  const select = t.select as string | undefined;
  if (select) return visitSelection(r.key, { matches: e => e.key === select }, `No entry ${select} at ${r.addr}`);
  showResolution(r);
}

function askAddress(value: string) {
  ask('Address (board:/path · fs:@host/dir · note:Title#Heading · tag:x · journal:2026/10/10 · link:Page)', value, goAddr, { raw: true });
}

// go to an address: board nodes on the canvas, everything else in the navigator
export function goAddr(addr: string, push = true): boolean {
  hashCancelRestore();
  const r = resolveAddr(addr); if (r.error) { toast(r.error); return false; }
  if (r.n && !isFs(r.key)) { r.n.kind === 'frame' ? (VIEW === 'ranger' ? rgGo(r.key) : jumpFolder(r.n)) : (VIEW === 'ranger' ? rgGo(rgParent(r.key) || 'root', r.key) : jumpNode(r.n)); }
  else if (r.key === 'root') {
    if (VIEW === 'ranger') rgGo('root');
    else {
      fitAll();
      const focused = document.activeElement;
      if (activeId && focused instanceof HTMLElement && live[activeId]?.el?.contains(focused)) focused.blur();
      deactivate();
    }
  }
  else setView('ranger', { kind: 'address', addr: r.addr });
  if (push) hashSync(r.addr, true);
  return true;
}
const HASH = { last: '', pending: '' };
function readHash(): string {
  try { return decodeURIComponent(location.hash.slice(1)); } catch { return ''; }
}
export function hashCancelRestore(): void { if (!ADOPTING) HASH.pending = ''; }
// A hidden canvas selection isn't an address for Graph, Tasks or an artifact.
// Keep explicit incoming links at boot; drop the old surface's hash on navigation.
export function hashLeaveAddress(): void {
  if (!BOOTED || !location.hash) return;
  history.replaceState(null, '', location.origin + location.pathname + location.search);
  HASH.last = '';
}
export function hashRestore(kind: 'note' | 'board'): void {
  const addr = HASH.pending; if (!addr.startsWith(kind + ':')) return;
  HASH.pending = '';
  if (readHash() === addr && (kind !== 'board' || addrToKey(addr))) goAddr(addr, false);
}
export function currentAddr(): string { if (VIEW === 'ranger') return keyToAddr(RG.dir); const n = activeId && S.nodes[activeId]; return n ? addrOf(n) : 'board:/'; }
export function hashSync(addr?: string | null, push?: boolean): void {
  // Back/Forward and fragment links change location before hashchange runs.
  // The canvas still describes the old entry in that interval.
  if (!push && readHash() !== HASH.last) return;
  // An explicit navigation must win even if it returns to the last address we wrote.
  addr = addr || currentAddr(); if (!addr || (addr === HASH.last && (!push || addr === readHash()))) return;
  try {
    // Keep relation and path separators readable in links, but never leave a raw '%' or '#'.
    const url = '#' + encodeURI(addr).replace(/#/g, '%23');
    if (push) history.pushState(null, '', url); else history.replaceState(null, '', url);
    HASH.last = addr;
  } catch {}
}
export function hashInit(): void {
  const start = readHash(), a = parseAddr(start);
  HASH.last = start;
  const tree = agentTreeTarget();
  if (tree) setView('agents', tree);
  else if (a?.kind === 'note' && a.path && !NOTES.at) {
    HASH.pending = start; notesReady().then(() => hashRestore('note'), hashCancelRestore);
  } else if (a && !goAddr(start, false) && a.kind === 'board') HASH.pending = start;
  if (HASH.pending) setTimeout(hashCancelRestore, 5000);   // only boot can arm a restore
  addEventListener('hashchange', e => {
    if (e.newURL !== location.href) return; // A later navigation already superseded this event.
    hashCancelRestore();
    const tree = agentTreeTarget();
    if (tree) { setView('agents', tree); return; }
    const addr = readHash();
    if (addr === HASH.last) return;
    HASH.last = addr;
    if (parseAddr(addr)) goAddr(addr, false);
  });
  setInterval(() => { if ((VIEW === 'canvas' || VIEW === 'ranger') && !HASH.pending && !document.hidden) hashSync(); }, 1500);
}
// ---- dropping into a tag folder tags the node; dragging between tag folders retags it; out of a tag folder removes the tag
export function tagDrop(n: BoardNode, t: FrameNode | null | undefined, from: FrameNode | null | undefined): void {
  const real = n.kind === 'ghost' && n.alias ? S.nodes[n.alias] : n; if (!real || real.kind === 'frame') { toast('Tag folders take nodes, not folders.'); return; }
  const add = t?.derived === 'tag' ? t.tag : null, rm = from?.derived === 'tag' ? from.tag : null;
  if (add && !t) return;
  if (rm) setTags(real, [rm], { remove: true });
  if (add) setTags(real, [add]);
  toast(`${real.name}: ${tagsOf(real).filter(x => x !== 'aggregator').map(x => '#' + x).join(' ') || 'no tags'}`);
  perspRebuild();
}

export function mountNavigator(context: ViewContext): void {
  navigatorContext = context;
  const { signal } = context;
  const input = filterInput = el('input');
  input.id = 'rg-filter'; input.hidden = true; input.type = 'text';
  input.autocomplete = 'off'; input.spellcheck = false;
  input.setAttribute('aria-label', 'Filter Navigator entries');
  $('.rg-bar')!.prepend(input);
  context.onDispose(() => input.remove());
  input.addEventListener('input', e => {
    RG.filter = input.value;
    if (!(e as InputEvent).inputType?.startsWith('delete')) RG.sel[RG.dir] = 0;
    renderRanger();
  }, { signal });
  registerNavigatorCommands(context);
  $('#rg-cur')!.addEventListener('click', (e: MouseEvent) => {
    const row = (e.target as Element).closest<HTMLElement>('.rg-row');
    if (!row) return;
    const list = rgList(), j = list.findIndex(x => x.key === row.dataset.key);
    if (j < 0) return;
    rgSelect(j);
    if (MODE.v === 'phone' && list[j].kind === 'iattn' && list[j].n) runCommand('wb-ranger-open', list[j].key);
  }, { signal });   // on a phone one tap opens an Attention card
  $('#rg-cur')!.addEventListener('dblclick', (e: MouseEvent) => {
    const row = (e.target as Element).closest<HTMLElement>('.rg-row');
    if (row) runCommand('wb-ranger-open', row.dataset.key);
  }, { signal });
  $('#rg-parent')!.addEventListener('click', (e: MouseEvent) => {
    const row = (e.target as Element).closest<HTMLElement>('.rg-row');
    if (row) runCommand('wb-ranger-parent', row.dataset.key);
  }, { signal });
  $('#rg-prev')!.addEventListener('click', (e: MouseEvent) => {
    const row = (e.target as Element).closest<HTMLElement>('.rg-row');
    if (row) runCommand('wb-ranger-open-preview', row.dataset.key);
  }, { signal });
}

export function registerNavigator2(): void {
  viewCommands.register('wb-address', 'Go to address…', () => askAddress(currentAddr()));
  viewCommands.register('wb-copy-active-address', 'Copy the address of the active node', () => {
    const n = activeId && S.nodes[activeId];
    if (n) { copyText(addrOf(n)); toast(addrOf(n)); } else toast('Pick a node first.');
  });
  AGENT_TOOLS.push(
    { name: 'list_addr', description: 'List what an address holds: board:/folder, fs:@host/dir, note:Title (its headings), tag:x, journal:2026/10, link:Page, attn:. Returns one entry per line with its own address.', inputSchema: { type: 'object', properties: { addr: { type: 'string' } }, required: ['addr'] },
      run: async ({ addr }: { addr: string }) => {
        if (/^(note|tag|journal):/.test(addr)) await notesLoad();
        const r = resolveAddr(addr); if (r.error) throw new Error(r.error);
        let entries = r.entries;
        if (isFs(r.key)) {
          const listing = rgDirectory(r.key.slice(FS_PREFIX.length), true);
          const result = listing.status === 'pending' ? await listing.ready : listing;
          if (result.status !== 'ready') throw new Error(result.message);
          entries = result.entries;
        }
        return entries.map(e => `${keyToAddr(e.key)}${e.dir ? '/' : ''}${e.n ? ' · ' + (e.n.kind === 'frame' ? 'folder' : e.n.kind) : e.note ? ' · ' + e.note.kind : e.kind === 'file' ? ' · file' : ''}${e.meta ? ' · ' + e.meta : ''}`).join('\n') || '(empty)';
      } },
    { name: 'open_addr', description: 'Go to an address: a board node is shown on the canvas, anything else opens in the navigator.', inputSchema: { type: 'object', properties: { addr: { type: 'string' } }, required: ['addr'] },
      run: async ({ addr }: { addr: string }) => { if (/^(note|tag|journal):/.test(addr)) await notesLoad(); const r = resolveAddr(addr); if (r.error) throw new Error(r.error); goAddr(addr); return 'at ' + r.addr; } },
    { name: 'node_addr', description: 'The address of a node (by board path), or of the active node when path is empty.', inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
      run: ({ path }: { path?: string } = {}) => { const n = path ? (findNode(path) || findFolder(path)) : activeId && S.nodes[activeId]; if (!n) throw new Error('no node at ' + (path || '(active)')); return addrOf(n); } },
    { name: 'cd_shell', description: 'Send cd to a shell so that it moves to a directory given as an fs: address (fs:/srv or fs:@host/srv). shell: the shell\'s board path; empty = the active shell.', inputSchema: { type: 'object', properties: { addr: { type: 'string' }, shell: { type: 'string' } }, required: ['addr'] },
      run: ({ addr, shell }: { addr: string; shell?: string }) => { const a = parseAddr(addr); if (!a || a.kind !== 'fs') throw new Error('addr must be fs:[@host]/dir'); const n = shell ? findNode(shell) : activeId && S.nodes[activeId]; if (!n || n.kind !== 'term') throw new Error('no shell at ' + (shell || '(active)')); const h = a.host ? fsHost(a.host) : null; if (a.host && !h) throw new Error('unknown host @' + a.host); if (hostKey(h) !== fsHostKey(n)) throw new Error('that directory is on another host than the shell'); const d = a.path || '~'; const b = live[n.id]?.backend; if (!b) throw new Error('shell not live'); b.input(` cd '${d.replace(/'/g, "'\\''")}'\r`); return `${pathOf(n.id)}: cd ${d}`; } },
  );
}
