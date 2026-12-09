import { confirmDel, copyText, SESS } from '../board/connection';
import { DESK, dirty } from '../board/persistence';
import { cam, lastLod } from './camera';
import { renderEdges, renderLinks } from './edges';
import { renderInk } from './ink';
import { byOrder, DECK, descendants, evWorld, FICON, FSHAPES, growFolder, kidsOf, KIND_GLYPH, PAD, relayout,
  relayoutInner, restack, SEP, separate, setMode, stashed, tileFolder } from './layout';
import { anchorAtCursor, confirmSessionKill, jumpNode, jumpRef, pipeFrom, refFrom, removeNode, spawnChild } from './nodes';
import { adopt, clearDrop, dropInto, hoverDrop, jumpFolder, pickToggle, renderDeck, startFolderDrag } from './selection';
import { renderTags, TAG_FILTER, tagsOf } from './tags';
import { agentLabel, mountAcp } from '../cards/agent';
import { artifactPermissions, artifactSourcePage, artifactVersions, artMount, jumpBlock, mountArtifact } from '../cards/artifact';
import { mountSketch, mountWeb, sketchClear, sketchCopy, webGo, webUrlOk } from '../cards/create';
import { imageCopy, imageNatural, imageOpen, mountImage } from '../cards/images';
import { mountPdf, pdfFindAsk, pdfQuote, pdfQuoteJump, pdfUrl, peekGo } from '../cards/pdf';
import { PtyBackend, shellName } from '../cards/terminal';
import { $, $$, clamp, cssVar, el, GRID, MONO, svgEl, uid, V } from '../core/dom';
import { activeId, edgesSvg, FR, framesEl, live, nextZ, nodeList, nodesEl, pathOf, S, setActiveId, topZ } from '../core/state';
import { bufferAddress, colName, fmtAddr } from '../pages/address';
import { frMountPage, frSchedule } from '../pages/edwin';
import { roMountPage } from '../pages/readonly';
import { pagePoint, pageState } from '../pages/text-doc';
import { columnsShow, deskColumnOf, deskColumnsAfter } from '../places/desks';
import { fsExpand, ghostOpen, HOSTCONN, hostOf, hostRes, hostRetry, mountGhost, setModeCascade } from '../places/filesystem';
import { FOCUS } from '../places/focus';
import { WS, wsEnter, wsLeave } from '../places/workspace';
import { toast } from '../shell/chrome';
import { ED, edOpen } from '../views/editor';
import { hashCancelRestore, lineFrom } from '../views/navigator';
import { openView, pageText, VIEW } from '../views/switch';

// ------------------------------------------------------------------ mounting
export function termTheme() {   // Modus tinted terminal colours, from the --ansi-* tokens in style.css
  const names = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white'];
  const t: Record<string, string> = { background: cssVar('--term-bg'), foreground: cssVar('--term-fg'), cursor: cssVar('--cursor'), cursorAccent: cssVar('--term-bg'), selectionBackground: cssVar('--sel') };
  names.forEach((nm, i) => { t[nm] = cssVar('--ansi-' + i); t['bright' + nm[0].toUpperCase() + nm.slice(1)] = cssVar('--ansi-' + (i + 8)); });
  return t;
}
export function mount(n: BoardNode) { if (n.kind === 'frame') mountFrame(n); else mountNode(n); }

function mountFrame(n: FrameNode) {
  const e = el('div', 'frame'); e.dataset.id = n.id;
  e.innerHTML = '<div class="flabel"><span class="ftab"><span class="fico"></span><span class="fname"></span><span class="fcount"></span><span class="fhost"></span><button class="hb fre" title="This host is unreachable: click to reconnect its shells">↻</button><button class="hb fls" title="List this directory: its entries appear as ghost cards; open one to make it real">☰</button></span>'
    + '<span class="fmodes" role="group" aria-label="Folder mode">'
    + '<button class="hb" data-m="free" title="Free: items stay where you drop them; the walls stretch to hold them. Click again to pull the walls in.">◻</button>'
    + '<button class="hb" data-m="pack" title="Pack: items flow into rows in the order you drop them">▦</button>'
    + '<button class="hb" data-m="tile" title="Tile: items fill the folder like panes in a tiling window manager; resize the folder to resize them">⊞</button>'
    + '<button class="hb" data-m="stack" title="Stack: collapse everything into a deck of cards">❐</button></span>'
    + '<button class="hb fshape" title="Change the shape: folder, box, round">◐</button>'
    + '<button class="hb fws" title="Workspace: make this folder the desktop (Enter); inside one, this leaves it (Esc)">⌂</button>'
    + '<button class="hb fdel" title="Delete folder (click twice); its items move up one level">✕</button></div>'
    + '<div class="fgrid"></div><div class="fcols"></div><div class="frows"></div><div class="deck" hidden></div><div class="rse" title="Drag: width"></div><div class="rsb" title="Drag: height"></div><div class="rs" title="Drag to resize the folder. Packed: items re-flow and shrink to fit; small enough and they stack. Tiled: panes retile."></div>';
  const ink = svgEl('svg', { class: 'ink' }); e.append(ink);
  framesEl.append(e);
  const L = live[n.id] = { el: e, ink };
  placeFrame(n);
  const label = $('.flabel', e)!, name = $('.fname', e)!;
  $('.fdel', e)!.onclick = ev => { ev.stopPropagation(); confirmDel(ev.currentTarget as HTMLElement, () => removeNode(n.id)); };
  $$('.fmodes button', e).forEach(b => { b.title += ' Shift-click: cascade it to every nested folder.'; b.onclick = ev => { ev.stopPropagation(); ev.shiftKey ? setModeCascade(n, b.dataset.m as FrameMode) : setMode(n, b.dataset.m as FrameMode); }; });
  $('.fre', e)!.onclick = ev => { ev.stopPropagation(); const h = hostOf(n); if (h?.url) hostRetry(h.url, true); };
  $('.fls', e)!.onclick = ev => { ev.stopPropagation(); fsExpand(n); };
  $('.fws', e)!.onclick = ev => { ev.stopPropagation(); WS.cur === n.id ? wsLeave() : wsEnter(n); };
  $('.fshape', e)!.onclick = ev => { ev.stopPropagation(); n.shape = FSHAPES[(FSHAPES.indexOf(n.shape || 'folder') + 1) % FSHAPES.length]; placeFrame(n); dirty(); };
  name.ondblclick = ev => { ev.stopPropagation(); rename(n, name); };
  $('.fico', e)!.ondblclick = ev => { ev.stopPropagation(); wsEnter(n); }; $('.fico', e)!.title = 'Double-click: enter this folder as a workspace (Enter / Esc)';
  label.addEventListener('pointerdown', ev => {
    if (ev.button !== 0 || (ev.target as Element).closest('button') || name.isContentEditable) return;
    if (ev.shiftKey) { ev.stopPropagation(); ev.preventDefault(); pickToggle(n.id); return; }
    startFolderDrag(ev, label, n);
  });
  e.addEventListener('dblclick', ev => {
    if (n.mode === 'stack' && (ev.target as Element).closest('.deck') && !(ev.target as Element).closest('.deck-row')) { ev.stopPropagation(); setMode(n, n.prevMode || 'free'); }
  });
  for (const [sel, axis] of [['.rs', 'xy'], ['.rse', 'x'], ['.rsb', 'y']] as const) resizeWith($(sel, e), n, 160, 2 * PAD + 60, () => frameResized(n), axis, () => frameResizeEnd(n));
  renderInk(n.id);
  return L;
}
export function placeFrame(n: FrameNode) {
  const L = live[n.id] as (LiveEntry & { el: HTMLElement }) | undefined; if (!L) return;
  Object.assign(L.el.style, { left: n.x + 'px', top: n.y + 'px', width: n.w + 'px', height: n.h + 'px' }); fitChrome(n);
  const mode = n.mode || 'free', shape = n.shape || 'folder';
  for (const m of ['free', 'pack', 'tile', 'stack']) L.el.classList.toggle('m-' + m, m === mode);
  L.el.classList.toggle('packed', mode === 'stack' && !!n.packed);
  L.el.classList.toggle('d-fs', n.derived === 'fs'); L.el.classList.toggle('d-mount', !!n.mount);
  for (const s of FSHAPES) L.el.classList.toggle('shape-' + s, s === shape);
  $('.fname', L.el)!.textContent = n.name;
  $('.fico', L.el)!.textContent = FICON[mode];
  const k = kidsOf(n.id).length;
  $('.fcount', L.el)!.textContent = k ? String(k) : '';
  { const fh = $('.fhost', L.el), h = n.host ? hostRes(n.host) : null; if (fh) { fh.textContent = h ? '@' + h.name : n.host ? '@' + (n.host.name || '?') + '?' : ''; fh.title = h ? h.url : n.host ? 'not in hosts.json' : ''; } L.el.classList.toggle('hdown', !!h && !!HOSTCONN[h.url]?.down); }
  $$('.fmodes button', L.el).forEach(b => b.classList.toggle('on', b.dataset.m === mode));
  const cols = $('.fcols', L.el)!, rows = $('.frows', L.el)!;
  cols.replaceChildren(); rows.replaceChildren();
  if (mode === 'free') {
    for (let i = 0; i * GRID < n.w; i++) { const s = el('span'); s.textContent = colName(i); s.style.left = Math.min(i * GRID + GRID / 2, n.w - 10) + 'px'; cols.append(s); }
    for (let j = 0; j * GRID < n.h; j++) { const s = el('span'); s.textContent = (j + 1) as unknown as string; s.style.top = Math.min(j * GRID + GRID / 2, n.h - 10) + 'px'; rows.append(s); }
  }
  renderDeck(n);
}

// ------------------------------------------------------------------ folder tree: the same nesting as a list
export function renderTree() {
  const list = $('#tp-list'); if (!list || !S) return;
  const closed = S.treeClosed || (S.treeClosed = {});
  const rows = [];
  const row = (n: BoardNode, d: number) => {
    const isF = n.kind === 'frame', owner = isF && n.owner && S.nodes[n.owner], kids = isF ? kidsOf(n.id).sort(byOrder).filter(k => !owner || k.id !== owner.id) : [];
    const r = el('div', 'tp-row' + (isF ? ' tp-f' : '') + (n.id === activeId ? ' on' : '') + (stashed(n) ? ' tp-stashed' : ''));
    r.style.setProperty('--d', d as unknown as string); r.draggable = true; r.dataset.id = n.id; r.setAttribute('role', 'treeitem');
    const tw = el('button', 'tp-tw'); tw.textContent = isF && kids.length ? (closed[n.id] ? '▸' : '▾') : '';
    tw.onclick = ev => { ev.stopPropagation(); closed[n.id] = !closed[n.id]; renderTree(); dirty(); };
    const ic = el('span', 'tp-ic'); ic.textContent = owner ? (KIND_GLYPH[owner.kind] || '·') + FICON[(n as FrameNode).mode || 'free'] : isF ? FICON[n.mode || 'free'] : KIND_GLYPH[n.kind] || '·';
    const nm = el('span', 'tp-nm'); nm.textContent = owner ? owner.name : n.name;
    const mt = el('span', 'tp-mt'); mt.textContent = (isF ? (n.mode === 'stack' ? (n.packed ? `package of ${kids.length}` : `deck of ${kids.length}`) : String(kids.length || '')) : badgeOf(n)) + tagsOf(owner || n).filter(t => t !== 'aggregator' || !isF).map(t => ' #' + t).join('');
    if (TAG_FILTER && !tagsOf(n).includes(TAG_FILTER)) r.classList.add('dim');
    r.append(tw, ic, nm, mt);
    r.onclick = () => (owner ? jumpNode(owner) : isF ? jumpFolder(n) : jumpNode(n));
    rows.push(r);
    if (n.kind === 'buffer' && (n.id === activeId || (VIEW === 'editor' && ED.node === n))) {   // the focused page's heading tree
      const lines = pageText(n).split('\n'), stack: number[] = [];
      lines.forEach((ln, i) => { const m = ln.match(/^(#{1,6}) (.*)$/); if (!m) return; const lv = m[1].length; while (stack.length && stack[stack.length - 1] >= lv) stack.pop(); const depth = stack.length; stack.push(lv);
        const h = el('div', 'tp-row tp-h'); h.style.setProperty('--d', d + 1 + depth as unknown as string); h.dataset.id = n.id; h.dataset.line = i + 1 as unknown as string;
        const ic = el('span', 'tp-ic', '§'), nm = el('span', 'tp-nm', m[2].replace(/\s*\^[\w-]+$/, '')), mt = el('span', 'tp-mt', 'h' + lv); h.append(el('span', 'tp-tw'), ic, nm, mt);
        h.onclick = ev => { ev.stopPropagation(); edOpen(n, lineFrom(n, i + 1)); }; rows.push(h); });
    }
    if (isF && !closed[n.id]) kids.forEach(k => row(k, d + 1));
  };
  const all = Object.values(S.nodes), roots = all.filter(n => !n.in || !S.nodes[n.in]);
  roots.filter(n => n.kind === 'frame').sort((a, b) => a.y - b.y || a.x - b.x).forEach(f => row(f, 0));
  const loose = roots.filter(n => n.kind !== 'frame').sort((a, b) => a.y - b.y || a.x - b.x);
  const cv = el('div', 'tp-row tp-root'); cv.dataset.id = ''; cv.innerHTML = '<span class="tp-tw"></span><span class="tp-ic">∞</span><span class="tp-nm">loose on the canvas</span><span class="tp-mt"></span>';
  $('.tp-mt', cv)!.textContent = (loose.length || '') as unknown as string;
  rows.push(cv); loose.forEach(n => row(n, 1));
  list.replaceChildren(...rows);
}
export function toggleTree(open?: boolean) {
  open = open ?? !document.body.classList.contains('tree-open');
  document.body.classList.toggle('tree-open', open);
  $('#toggle-tree')!.classList.toggle('on', open);
  if (S) { S.tree = open; dirty(); }
}

export type MountedLive = LiveEntry & { el: HTMLElement; hdr: HTMLElement; body: HTMLElement; lod: HTMLElement; ink: SVGSVGElement };
function mountNode(n: BoardNode): MountedLive {
  const e = el('div', 'node k-' + n.kind); e.dataset.id = n.id;
  const hdr = Object.assign(el('div', 'hdr'), { innerHTML: '<i class="dot"></i><span class="path"><span class="anc"></span><b class="name"></b></span><span class="badge"></span><span class="tags"></span><span class="btns"></span>' });
  const body = el('div', 'body'), lod = Object.assign(el('div', 'lod'), { innerHTML: '<b></b><pre></pre>' }), ink = svgEl('svg', { class: 'ink' });
  const port = el('div', 'port'); port.title = 'Drag onto another node to add a pipe';
  const rs = el('div', 'rs'), rse = el('div', 'rse'), rsb = el('div', 'rsb'); rs.title = 'Drag to resize'; rse.title = 'Drag: width'; rsb.title = 'Drag: height';
  e.append(hdr, body, lod, ink, port, rse, rsb, rs); nodesEl.append(e);
  e.style.zIndex = nextZ() as unknown as string;
  const L: MountedLive = live[n.id] = { el: e, hdr, body, lod, ink };
  const btns = $('.btns', hdr)!;
  const B = (label: string, title: string, fn: (b: HTMLButtonElement) => unknown) => { const b = el('button', 'hb'); b.textContent = label; b.title = title; b.onclick = ev => { ev.stopPropagation(); fn(b); }; btns.append(b); return b; };
  if (n.kind === 'term' && n.backend === 'pty') {
    B('⑂', 'Branch: spawn a child that inherits this node’s context', () => spawnChild(n));
    B('⇢', 'Send the selected output along pipe edges', () => pipeFrom(n));
    B('❝', 'Pin the selected output as a reference card', () => refFrom(n));
  } else if (n.kind === 'buffer') {
    B('⚓', 'Drop a named anchor at the cursor', () => anchorAtCursor(n));
    B('⧉', 'Copy a ((block ref)) to the cursor position', () => { const st = pageState(n); if (st) copyText('((' + fmtAddr(bufferAddress(n, st, pagePoint(n))) + '))'); });
    B('⇢', 'Send the selection (or current line) along pipe edges', () => pipeFrom(n));
    B('❝', 'Pin the selection as a reference card', () => refFrom(n));
  } else if (n.kind === 'ref') {
    B('↗', 'Jump to the source', () => jumpRef(n));
  } else if (n.kind === 'acp') {
    B('⑂', 'New session: same agent, same folder (a new conversation, not a fork)', () => spawnChild(n));
    B('⇢', 'Send the selected text along pipe edges', () => pipeFrom(n));
    L.revive = B('↻', 'Revive: restart the agent and resume this conversation', () => L.backend?.revive!());
    L.revive.hidden = true;
  } else if (n.kind === 'artifact') {
    B('↻', 'Reload the page', () => artMount(n, live[n.id]));
    B('↗', 'Open as view', () => openView('artifact', { kind: 'artifact', id: n.id }).catch(() => {}));
    if (n.block) B('✎', 'Jump to the html block this card shows', () => jumpBlock(n));
    else { B('✎', 'Edit the source as a page; publish it back from the palette', () => artifactSourcePage(n)); B('⧉', 'Versions', () => artifactVersions(n)); }
    B('⚙', 'Permissions: what this page may use', () => artifactPermissions(n));
    if (n.file) B('⌁', 'File-backed: ' + n.file + ' (reloads when the file changes)', () => toast('Backed by ' + n.file));
  } else if (n.kind === 'web') {
    B('↻', 'Reload', () => webGo(n, live[n.id]));
    B('↗', 'Open in a browser tab', () => { if (webUrlOk(n.url)) window.open(n.url, '_blank', 'noopener'); else toast('Only http and https URLs open in a tab.'); });
  } else if (n.kind === 'sketch') {
    B('PNG', 'Copy as PNG: the ink on the clipboard (transparent, 2×), for Krita or another program', () => sketchCopy('png', n));
    B('SVG', 'Copy as SVG: the ink on the clipboard as vector paths, for Krita, Inkscape or another program', () => sketchCopy('svg', n));
    B('⌫', 'Clear the ink on this card', () => sketchClear(n));
  } else if (n.kind === 'image') {
    B('↗', 'Open the image in a browser tab', () => imageOpen(n));
    B('⧉', 'Copy the image to the clipboard, for another program (PNG)', () => imageCopy(n));
    B('1:1', 'Natural size: the card shows the image at its own size', () => imageNatural(n));
    if (n.at) B('⤴', 'Go to the place in the PDF this peek shows', () => peekGo(n));
  } else if (n.kind === 'pdf') {
    B('❝', 'Quote the selected text as a card that finds it again (q)', () => pdfQuote(n));
    B('⇢', 'Send the selected text along pipe edges', () => pipeFrom(n));
    B('⌕', 'Find in the PDF (/)', () => pdfFindAsk(n));
    B('↗', 'Open the PDF in a browser tab (downloads it)', () => { const u = pdfUrl(n); if (u && !u.startsWith('data:')) window.open(u, '_blank', 'noopener'); else toast('This PDF is embedded in the board.'); });
  } else if (n.kind === 'ghost') {
    B('↗', n.alias ? 'Jump to the real node' : n.dir ? 'Open: this directory becomes a folder' : 'Open: make it real (a page on the file when edwind edits it)', () => ghostOpen(n));
  }
  if (n.kind === 'acp' || n.kind === 'term' && n.backend === 'pty') B('■', 'Kill session', () => confirmSessionKill(n, L)).classList.add('session-kill');
  B('✕', 'Delete (click twice)', b => confirmDel(b, () => removeNode(n.id))).classList.add('hdel');
  place(n); updateTitle(n);
  if (n.kind === 'term') mountTerm(n, L);
  else if (n.kind === 'buffer') mountBuffer(n, L);
  else if (n.kind === 'ref') mountRef(n, L);
  else if (n.kind === 'acp') mountAcp(n, L);
  else if (n.kind === 'artifact') mountArtifact(n, L);
  else if (n.kind === 'web') mountWeb(n, L);
  else if (n.kind === 'sketch') mountSketch(n, L);
  else if (n.kind === 'image') mountImage(n, L);
  else if (n.kind === 'pdf') mountPdf(n, L);
  else if (n.kind === 'ghost') mountGhost(n, L);
  wireNode(n, L, port, rs);
  renderInk(n.id);
  return L;
}
export function place(n: BoardNode) { const L = live[n.id]; if (L) { Object.assign(L.el!.style, { left: n.x + 'px', top: n.y + 'px', width: n.w + 'px', height: n.h + 'px' }); fitChrome(n); if (FR.on && n.kind === 'buffer') frSchedule(); } }
// a folder's tab and a card's header keep their screen size, so a narrow item (or a far zoom) cannot show all of them:
// t-narrow drops the count, badge and tags; t-tiny drops the mode buttons, host and all header buttons but ✕. The name
// is always the last thing to go (ellipsis). Re-run when the zoom moves (applyCam) and when an item is placed.
export let chromeZ = 1;
const CHROME = { frame: [250, 170], node: [240, 150] };
export function fitChrome(n: BoardNode, z = cam().z) {
  const L = live[n.id]; if (!L || n.id === 'dock') return;
  const sw = n.w * z, t = CHROME[n.kind === 'frame' ? 'frame' : 'node'];
  L.el!.classList.toggle('t-narrow', sw < t[0]); L.el!.classList.toggle('t-tiny', sw < t[1]);
}
export function fitChromeAll(z = cam().z) { chromeZ = z; for (const id in live) if (S.nodes[id]) fitChrome(S.nodes[id], z); }
export function badgeOf(n: BoardNode): string {
  if (n.kind === 'frame' && n.owner && S.nodes[n.owner]) return '✦ ' + S.nodes[n.owner].name;
  if (n.kind === 'artifact') return n.head ? 'v ' + String(n.head).slice(0, 6) : '';
  if (n.kind === 'ghost') return n.alias ? 'copy' : n.journalDay && !n.noteId ? 'journal' : n.noteId ? 'note' : n.linkTitle ? 'link' : n.hardlink ? 'hardlink' : n.link ? 'symlink' : n.mount ? 'mount' : n.dir ? 'directory' : 'file';
  if (n.kind === 'term') return n.backend === 'pty' ? shellName(n) || 'shell' : 'inactive shell';
  if (n.kind === 'acp') return agentLabel(n.agent) + ' · ' + (live[n.id]?.backend?.stateText!() || (SESS[n.id]?.state || '…').replace(/_/g, ' '));
  if (n.kind === 'pdf') return n.pages ? `p. ${n.pos?.page || 1} / ${n.pages}` : 'pdf';
  return ({ buffer: 'page', ref: 'ref' } as Record<string, string>)[n.kind] || n.kind;
}
export function updateTitle(n: BoardNode) {
  const L = live[n.id]; if (!L?.hdr) return;
  const p = pathOf(n.id), i = p.lastIndexOf('/');
  $('.anc', L.hdr)!.textContent = i >= 0 ? p.slice(0, i + 1) : '';
  $('.name', L.hdr)!.textContent = n.name;
  $('.badge', L.hdr)!.textContent = badgeOf(n);
  renderTags(n, L);
  $('b', L.lod)!.textContent = p;
}
export const updateAllTitles = () => nodeList().forEach(updateTitle);
export function rename(n: BoardNode, nameEl: HTMLElement) {
  const old = n.name;
  nameEl.contentEditable = 'true'; nameEl.focus();
  const r = document.createRange(); r.selectNodeContents(nameEl); const sel = getSelection()!; sel.removeAllRanges(); sel.addRange(r);
  const done = (commit: boolean) => {
    nameEl.contentEditable = 'false'; nameEl.onkeydown = nameEl.onblur = null;
    const v = nameEl.textContent.replace(/[\/›#@]/g, '-').trim();
    n.name = commit && v ? v : old;
    if (n.kind === 'frame') placeFrame(n); else updateAllTitles();
    renderTree(); dirty();
  };
  nameEl.onkeydown = ev => { ev.stopPropagation(); if (ev.key === 'Enter') { ev.preventDefault(); done(true); } if (ev.key === 'Escape') done(false); };
  nameEl.onblur = () => done(true);
}

export function mountTerm(n: TermNode, L: LiveEntry, viewerEpoch?: number) {
  if (n.backend !== 'pty') { L.body!.textContent = 'This card has no PTY. Create a shell to run commands.'; return; }
  const term = new V.Terminal({ fontFamily: MONO, fontSize: 13, lineHeight: 1.12, cursorBlink: true, scrollback: 5000, theme: termTheme(), allowProposedApi: true });
  const fit = new V.FitAddon(); term.loadAddon(fit);
  term.open(L.body!); L.term = term;
  L.fitNow = () => {
    if ((lastLod && S.nodes[n.id] === n) || !L.body!.clientWidth || !L.body!.isConnected) return;
    try { fit.fit(); } catch {}
    L.backend?.resize?.(term.cols, term.rows);
  };
  L.ro = new ResizeObserver(() => { clearTimeout(L.fitT); L.fitT = setTimeout(L.fitNow!, 40); });
  L.ro.observe(L.body!);
  term.textarea?.addEventListener('focus', () => L.backend?.resize?.(term.cols, term.rows));   // focus makes this tab the one that sizes the PTY
  L.fitNow();
  L.backend = new PtyBackend(n, term, L, viewerEpoch);
  term.onData(d => L.backend!.input(d));
}

function mountBuffer(n: PageNode, L: MountedLive) {
  if (FR.on) return frMountPage(n, L);   // an Edwin frame on the page's shared buffer (F-A27)
  roMountPage(n, L);   // no edwind: the page's text, read-only
}
function mountRef(n: RefNode, L: MountedLive) {
  const src = el('div', 'ref-src'); src.textContent = '↗ ' + (n.srcLabel || 'source'); src.title = 'Jump to the source';
  src.onclick = () => jumpRef(n);
  const pre = el('pre'); pre.textContent = n.text || '';
  L.body.append(src, pre);
}

// ------------------------------------------------------------------ dragging and node wiring
export function dragWith(ev: PointerEvent, handle: HTMLElement, items: { x: number; y: number }[], onMove: (e: PointerEvent) => unknown, onEnd?: (e: PointerEvent) => unknown) {
  const sx = ev.clientX, sy = ev.clientY, starts = items.map(m => ({ m, x: m.x, y: m.y }));
  handle.setPointerCapture(ev.pointerId);
  const mv = (e: PointerEvent) => { const dx = (e.clientX - sx) / cam().z, dy = (e.clientY - sy) / cam().z; for (const s of starts) { s.m.x = Math.round(s.x + dx); s.m.y = Math.round(s.y + dy); } onMove(e); };
  const up = (e: PointerEvent) => { handle.removeEventListener('pointermove', mv); handle.removeEventListener('pointerup', up); handle.removeEventListener('pointercancel', up); onEnd?.(e); dirty(); };
  handle.addEventListener('pointermove', mv); handle.addEventListener('pointerup', up); handle.addEventListener('pointercancel', up);
}
export const RESIZING = { n: null } as { n: BoardNode | null; w0: number; h0: number; w: number; h: number };
// resizing a card. Free/pack: its own size. Tile: the drag changes that pane's share of the split it sits in (dwm's
// mfact for the first pane, its own factor for the others), the folder retiles live. Ribbon: width only.
export function nodeResized(n: BoardNode) {
  const f = n.in && S.nodes[n.in] as FrameNode;
  if (f && f.mode === 'tile' && n.tile) {
    const t = n.tile, r = clamp((t.axis === 'x' ? n.w : n.h) / t.avail, 0.15, 0.85);
    if (t.first) f.mfact = r; else n.tfact = r;
    tileFolder(f); placeFrame(f); return;
  }
  place(n); if (f) relayout(f);
}
// resizing a folder. Pack: the dragged size is what the items must fit: rows re-flow, and when they still do not fit the
// items shrink together; below a deck's size the folder stacks. Tile: the panes retile into the new size. A deck
// dragged open un-stacks into the mode it had.
export function frameResized(f: FrameNode) {
  const r = RESIZING;
  if (f.mode === 'stack') { if (r.w > DECK.w * 1.4 || r.h > DECK.h * 1.4) { const m = f.prevMode && f.prevMode !== 'stack' ? f.prevMode : 'pack'; setMode(f, m, true); f.fit = { w: r.w, h: r.h }; relayoutInner(f); } else { f.w = DECK.w; f.h = DECK.h; placeFrame(f); } return; }
  if (f.mode === 'pack' || f.mode === 'tile') {
    if (r.w < DECK.w * 0.9 && r.h < DECK.h * 0.9) { f.prevMode = f.mode; setMode(f, 'stack', true); toast(f.name + ' stacked: too small for its items. Drag the deck open to unstack.'); return; }
    if (f.mode === 'pack') f.fit = { w: f.w, h: f.h };
  }
  relayoutInner(f); if (f.in) relayout(S.nodes[f.in] as FrameNode);
}
function frameResizeEnd(f: FrameNode) { if (f.mode === 'free') { growFolder(f); placeFrame(f); } }
function resizeWith(handle: HTMLElement | null, n: BoardNode, minW: number, minH: number, onMove: () => unknown, axis = 'xy', onEnd?: () => unknown) {
  if (!handle) return;
  handle.addEventListener('pointerdown', ev => {
    if (ev.button !== 0) return; ev.stopPropagation(); ev.preventDefault();
    const sx = ev.clientX, sy = ev.clientY, w0 = n.w, h0 = n.h;
    handle.setPointerCapture(ev.pointerId); RESIZING.n = n; RESIZING.w0 = w0; RESIZING.h0 = h0;
    const mv = (e: PointerEvent) => { if (axis.includes('x')) n.w = Math.round(Math.max(minW, w0 + (e.clientX - sx) / cam().z)); if (axis.includes('y')) n.h = Math.round(Math.max(minH, h0 + (e.clientY - sy) / cam().z)); RESIZING.w = n.w; RESIZING.h = n.h; onMove(); renderLinks(); };
    const up = () => { handle.removeEventListener('pointermove', mv); handle.removeEventListener('pointerup', up); RESIZING.n = null; if (onEnd) onEnd(); SEP.keep = n; if (n.in && S.nodes[n.in]) relayout(S.nodes[n.in] as FrameNode, true); else separate(null, n); SEP.keep = null; deskColumnsAfter(n); restack(); renderLinks(); dirty(); };
    handle.addEventListener('pointermove', mv); handle.addEventListener('pointerup', up);
  });
}
// whether a pointer is down: a camera move waits for it to come up, so a drag that starts with a click never slides
const PDOWN: { on: boolean; then: (() => void) | null } = { on: false, then: null };
export function deactivate() {
  pdfQuoteJump?.finish();
  if (!activeId) return;
  live[activeId]?.el!.classList.remove('active');
  setActiveId(null);
  $$('#tp-list .tp-row.on').forEach(row => row.classList.remove('on'));
}
export function activate(id: string) {
  if (pdfQuoteJump && pdfQuoteJump.id !== id) pdfQuoteJump.finish();
  if (activeId && live[activeId]) live[activeId].el!.classList.remove('active');
  hashCancelRestore();
  setActiveId(id);
  const L = live[id]; if (!L) return;
  L.el!.classList.add('active');
  if (L.term) L.backend?.resize?.(L.term.cols, L.term.rows);   // the card the user looks at sizes its PTY
  if (L.el!.parentNode === nodesEl && +L.el!.style.zIndex < topZ) L.el!.style.zIndex = nextZ() as unknown as string;
  $$('#tp-list .tp-row').forEach(r => r.classList.toggle('on', r.dataset.id === id));
  L.backend?.maybeSeen?.();
  if (DESK.cur && VIEW === 'canvas' && !FOCUS.cur) {   // a columns desk scrolls to the selected column; under a pointer, once it is up (a drag first)
    const go = () => { if (activeId === id) columnsShow(deskColumnOf(S.nodes[id])); };
    if (PDOWN.on) PDOWN.then = go; else go();
  }
}
function wireNode(n: BoardNode, L: MountedLive, port: HTMLElement, rs: HTMLElement) {
  L.el.addEventListener('pointerdown', () => activate(n.id));
  L.hdr.addEventListener('pointerdown', ev => {
    if (ev.button !== 0 || (ev.target as HTMLElement).closest('button') || (ev.target as HTMLElement).isContentEditable) return;
    ev.preventDefault();
    if (ev.shiftKey) { ev.stopPropagation(); pickToggle(n.id); return; }
    const moved = { x: n.x, y: n.y };
    dragWith(ev, L.hdr, [n], e => { place(n); renderLinks(); hoverDrop(e, n); }, e => { if (n.x !== moved.x || n.y !== moved.y) { dropInto(n, e); deskColumnsAfter(n); } else clearDrop(); });
  });
  L.lod.addEventListener('pointerdown', ev => {  // far out, the snapshot card is the handle
    if (ev.button !== 0) return; ev.preventDefault(); activate(n.id);
    const moved = { x: n.x, y: n.y };
    dragWith(ev, L.lod, [n], e => { place(n); renderLinks(); hoverDrop(e, n); }, e => { if (n.x !== moved.x || n.y !== moved.y) dropInto(n, e); else clearDrop(); });
  });
  L.hdr.addEventListener('dblclick', ev => {
    if ((ev.target as HTMLElement).closest('button')) return;
    if ((ev.target as HTMLElement).classList.contains('name')) { rename(n, ev.target as HTMLElement); return; }
    jumpNode(n, 1);
  });
  for (const [h, axis] of [[rs, 'xy'], [$('.rse', L.el), 'x'], [$('.rsb', L.el), 'y']] as [HTMLElement | null, string][]) resizeWith(h, n, 200, 110, () => nodeResized(n), axis);
  port.addEventListener('pointerdown', ev => {
    if (ev.button !== 0) return; ev.stopPropagation(); ev.preventDefault();
    port.setPointerCapture(ev.pointerId);
    const p1 = { x: n.x + n.w / 2, y: n.y + n.h };
    const tmp = svgEl('path', { class: 'edge e-temp' }); edgesSvg.append(tmp);
    const mv = (e: PointerEvent) => { const w = evWorld(e); tmp.setAttribute('d', `M${p1.x},${p1.y} C${p1.x},${p1.y + 80} ${w.x},${w.y - 80} ${w.x},${w.y}`); };
    const up = (e: PointerEvent) => {
      port.removeEventListener('pointermove', mv); port.removeEventListener('pointerup', up); tmp.remove();
      const t = document.elementFromPoint(e.clientX, e.clientY)?.closest<HTMLElement>('.node');
      if (t && t.dataset.id !== n.id) {
        if (S.edges.some(x => x.from === n.id && x.to === t.dataset.id)) return toast('Those nodes are already linked.');
        S.edges.push({ id: uid('e'), from: n.id, to: t.dataset.id!, type: 'pipe' }); renderEdges(); dirty();
        toast('Pipe added. Select text and press ⇢ to send it. Click the label to change the edge type.');
      }
    };
    port.addEventListener('pointermove', mv); port.addEventListener('pointerup', up);
  });
}

export function registerCards(): void {
  (() => {
    const list = $('#tp-list')!; let dragId: string | null = null, over: HTMLElement | null = null;
    const target = (e: DragEvent) => (e.target as Element).closest<HTMLElement>('.tp-f, .tp-root');
    list.addEventListener('dragstart', e => { const r = (e.target as Element).closest<HTMLElement>('.tp-row'); dragId = r?.dataset.id || null; if (dragId) { e.dataTransfer!.setData('text/plain', S.nodes[dragId].name); e.dataTransfer!.effectAllowed = 'move'; } });
    list.addEventListener('dragover', e => {
      const t = target(e); if (!dragId || !t) return;
      const f = t.dataset.id ? S.nodes[t.dataset.id] : null, n = S.nodes[dragId];
      if (f && (f === n || (n.kind === 'frame' && descendants(n.id).includes(f)))) return;
      e.preventDefault(); if (over !== t) { over?.classList.remove('drop'); over = t; t.classList.add('drop'); }
    });
    list.addEventListener('dragleave', e => { if (over && !over.contains(e.relatedTarget as Node | null)) { over.classList.remove('drop'); over = null; } });
    list.addEventListener('drop', e => {
      e.preventDefault(); over?.classList.remove('drop'); over = null;
      const t = target(e), n = dragId && S.nodes[dragId]; dragId = null; if (!t || !n) return;
      const f = t.dataset.id ? S.nodes[t.dataset.id] as FrameNode : null;
      if ((n.in || null) === (f ? f.id : null)) return;
      adopt(n, f, null);
    });
    list.addEventListener('dragend', () => { over?.classList.remove('drop'); over = null; dragId = null; });
  })();
  $('#toggle-tree')!.onclick = () => toggleTree();
  $('#tp-close')!.onclick = () => toggleTree(false);
  $('#tp-new')!.onclick = () => $('#add-frame')!.click();
  document.addEventListener('pointerdown', () => { PDOWN.on = true; PDOWN.then = null; }, true);
  for (const t of ['pointerup', 'pointercancel']) document.addEventListener(t, () => { PDOWN.on = false; const f = PDOWN.then; PDOWN.then = null; if (f) setTimeout(f, 0); }, true);
}
