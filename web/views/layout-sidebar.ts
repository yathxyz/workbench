import { RING } from '../board/persistence';
import { el, isolatedText, visibleControls } from '../core/dom';
import { activeId, S } from '../core/state';
import { fsHostId, fsIdent, fsSplit, hostByUrl, hostOf, processHost } from '../places/filesystem';
import { FOCUS } from '../places/focus';
import { WS } from '../places/workspace';
import { runCommand, type CommandName } from '../shell/view-commands';
import { layoutCommand } from './layout-commands';
import { FS_PREFIX, keyToAddr, RG, rgDirectory, rgEntries, rgParent } from './navigator';
import type { ViewContext } from './registry';

const fsKey = (path: string, host: HostBinding) => FS_PREFIX + (host ? '@' + fsHostId(host) + ':' : '') + path;
const splitPlace = (key: string) => key.startsWith(FS_PREFIX) ? fsSplit(key.slice(FS_PREFIX.length)) : null;

function nodeDirectory(n: BoardNode): string | null {
  const node = n.kind === 'frame' && n.derived === 'process' && n.owner ? S.nodes[n.owner] || n : n;
  const fs = fsIdent(node);
  const dir = node.kind === 'ghost' && node.dir ? fs?.path : fs?.dir;
  if (fs && dir) return fsKey(dir, fs.host ? hostByUrl(fs.host) : null);
  const host = node.kind === 'term' || node.kind === 'acp' ? processHost(node) : hostOf(node);
  return host ? fsKey('~', host) : null;
}

function currentPlace(): string {
  const previous = RING.list[0] === 'view:editor-layout' ? RING.list[1] : RING.list[0];
  if (previous === 'view:ranger' && (RG.dir.startsWith(FS_PREFIX) || S.nodes[RG.dir]?.kind === 'frame')) return RG.dir;
  const focus = FOCUS.cur && S.nodes[FOCUS.cur];
  if (focus) { const dir = nodeDirectory(focus); if (dir) return dir; }
  const workspace = WS.cur && S.nodes[WS.cur];
  if (workspace) return nodeDirectory(workspace) || workspace.id;
  const active = activeId && S.nodes[activeId];
  return (active && nodeDirectory(active)) || fsKey('~', null);
}

function button(label: string, command: CommandName): HTMLButtonElement {
  const b = el('button', null, label);
  b.type = 'button'; b.dataset.command = command; b.onclick = () => runCommand(command);
  return b;
}

export type SavedSidebar = { origin: string; directory: string };
const boundedKey = (key?: JsonValue): key is string => typeof key === 'string' && key.length > 0 && key.length <= 8192 && !key.includes('\0');

function sidebarState(origin?: JsonValue, directory?: JsonValue): SavedSidebar | undefined {
  if (boundedKey(origin) && boundedKey(directory) &&
      (directory.startsWith(FS_PREFIX) || /^[\w-]{1,64}$/.test(directory))) return { origin, directory };
}

export function readLayoutSidebar(value?: JsonValue): SavedSidebar | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) return sidebarState(value.origin, value.directory);
}

export interface LayoutSidebar {
  show(saved?: SavedSidebar): void;
  hide(): void;
  snapshot(): SavedSidebar | undefined;
}

export function createLayoutSidebar(ctx: ViewContext, at: HTMLElement, open: (target: JsonObject) => void, changed: () => void): LayoutSidebar {
  let origin = '', directory = '', parent: string | null = null, shown = false, generation = 0;
  const heading = el('h2', 'layout-sidebar-title', 'Files');
  const controls = el('div', 'layout-sidebar-controls');
  const showPlaces = layoutCommand(ctx, 'sidebar-places', 'Show places', () => { if (shown) navigate('root'); });
  const showParent = layoutCommand(ctx, 'sidebar-parent', 'Go to parent directory', () => { if (shown && parent && parent !== 'root') navigate(parent); });
  const retry = layoutCommand(ctx, 'sidebar-retry', 'Retry the directory listing', () => { if (shown) { render(); path.focus({ preventScroll: true }); } });
  const places = button('Places', showPlaces), up = button('Parent directory', showParent);
  const path = el('div', 'layout-sidebar-path'); path.tabIndex = -1;
  const status = el('div', 'layout-sidebar-status'); status.setAttribute('role', 'status');
  const entries = el('ul', 'layout-sidebar-list'); entries.setAttribute('aria-label', 'Files and folders');
  controls.append(places, up);
  at.replaceChildren(heading, controls, path, status, entries);

  function navigate(key: string) {
    directory = key;
    render();
    at.scrollTop = 0;
    path.focus({ preventScroll: true });
    changed();
  }

  function identify(key: string, fs = splitPlace(key)) {
    parent = key === 'root' ? null : rgParent(key);
    up.disabled = !parent || parent === 'root';
    places.disabled = key === 'root';
    const { h, p } = fs ?? { h: null, p: key === 'root' ? 'Places' : keyToAddr(key) };
    path.replaceChildren(isolatedText(h ? `@${h.name} ${p}` : p));
    return h;
  }

  function row(name: string, dir: boolean, action: (() => void) | null, reason?: string) {
    const li = el('li');
    const b = el('button', 'layout-sidebar-entry');
    b.type = 'button'; b.dataset.kind = dir ? 'directory' : 'file';
    b.append(isolatedText(name));
    if (action) b.onclick = action;
    else { b.disabled = true; if (reason) b.title = visibleControls(reason); }
    li.append(b); entries.append(li);
  }

  function file(name: string, p: string, h: HostBinding) {
    const unavailable = h ? `Files on @${h.name} cannot be opened in this editor.` : undefined;
    row(name, false, h ? null : () => open({ kind: 'file', path: p }), unavailable);
  }

  function render() {
    const fs = splitPlace(directory), request = ++generation;
    const key = directory = fs ? FS_PREFIX + fs.key : directory;
    const host = identify(key, fs);
    entries.replaceChildren(); status.replaceChildren();
    if (!fs) {
      if (key !== 'root' && S.nodes[key]?.kind !== 'frame') { status.textContent = 'This place is no longer available.'; return; }
      for (const e of rgEntries(key)) {
        if (e.fsroot) row(e.name, true, () => navigate(e.key));
        else if (e.n?.kind === 'frame') {
          const next = nodeDirectory(e.n) || e.key;
          row(e.name, true, () => navigate(next));
        } else if (e.n) {
          const fs = fsIdent(e.n);
          if (!fs || !(fs.path || fs.dir)) continue;
          const source = fs.host ? hostByUrl(fs.host) : null;
          if (!fs.path || (e.n.kind === 'ghost' && e.n.dir)) {
            const next = fsKey(fs.path || fs.dir, source);
            row(e.name, true, () => navigate(next));
          } else file(e.name, fs.path, source);
        }
      }
      if (!entries.firstChild) status.textContent = 'No files or folders here.';
      return;
    }

    const listing = rgDirectory(key.slice(FS_PREFIX.length), true);
    const finish = (result: Exclude<typeof listing, { status: 'pending' }>) => {
      if (request !== generation) return;
      status.replaceChildren();
      if (result.status !== 'ready') {
        status.append(isolatedText(result.message));
        if (result.status === 'failed') status.append(' ', button('Retry', retry));
        return;
      }
      const canonical = FS_PREFIX + result.dir;
      const source = canonical === key ? host : identify(canonical);
      if (!result.entries.length) status.textContent = 'This directory is empty.';
      else {
        const remote = source ? `Files on @${source.name} cannot be opened in this editor.` : undefined;
        if (remote && result.entries.some(e => !e.dir)) status.append(isolatedText(remote));
        for (const e of result.entries) {
          if (e.dir) row(e.name, true, () => navigate(e.key));
          else if (source) row(e.name, false, null, remote);
          else file(e.name, e.key.slice(FS_PREFIX.length), null);
        }
      }
    };
    if (listing.status === 'pending') {
      status.textContent = 'Loading files…';
      void listing.ready.then(finish);
    } else finish(listing);
  }

  return {
    show(saved?: SavedSidebar): void {
      // Reopening the sidebar isn't a new place, even if a Navigator alias has since resolved.
      const place = origin && RING.list[0] === 'view:editor-layout' ? origin : currentPlace();
      if (shown && place === origin) return;
      if (place !== origin) {
        const old = saved && splitPlace(saved.origin);
        const savedOrigin = old ? FS_PREFIX + old.key : saved?.origin;
        directory = saved && savedOrigin === place ? saved.directory : place;
        origin = place;
      }
      shown = true;
      render();
    },
    hide(): void { shown = false; ++generation; },
    snapshot(): SavedSidebar | undefined { return sidebarState(origin, directory); },
  };
}
