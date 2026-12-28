import { backoff, bar, barClear, NET, netKick, netSet } from '../board/connection';
import { boardBrowserKey, boardScope, dirty, SAVE } from '../board/persistence';
import { INFO, SAMPLE_OFF } from '../board/rpc';
import { AGENT_TOOLS, findNode, getSample, pulse, str } from '../board/tools';
import { activity } from '../canvas/camera';
import { updateTitle } from '../canvas/cards';
import { renderLinks } from '../canvas/edges';
import { frameTouch, frameTouchDrop } from '../canvas/input';
import { addNode, jumpBuffer, jumpNode, viewCenterWorld } from '../canvas/nodes';
import { approveArtifactPins } from './artifact-author';
import { dbDocument, dbFits, dbJsonSize, dbWritePath } from './artifact-db-json';
import { requestArtifactLink } from './artifact-link';
import { admitArtifactPublication, artifactCapabilities, artifactIsStandalone, ARTIFACT_CSP, EMBEDDING_DOC, inspectArtifactHtml, prepareArtifactHtml,
  type ArtifactDependencies, type ArtifactFiles } from './artifact-policy';
import { artFromFile, artWatch, newArtifactFromFile } from './pdf';
import { $, clamp, clipboardHeld, el, store, uid, visibleControls } from '../core/dom';
import { activeId, clean, FR, live, nodeList, pathOf, S } from '../core/state';
import { toast } from '../core/toast';
import { appPath } from '../core/urls';
import { frBufOf, frUnlessDown, frWhenBuf } from '../pages/edwin';
import { findPage, freeSpot, openPage } from '../pages/links';
import { pageEdit, pagePoint, pageSetText, pageState, pageTextFull } from '../pages/text-doc';
import { LEADER, leaderOpen } from '../shell/actions';
import { leaderKeyName } from '../shell/host-keys';
import { askName, openPicker } from '../shell/palette';
import { viewCommands } from '../shell/view-commands';
import { brainClient } from '../views/brain';
import type { BoardView, ViewContext } from '../views/registry';
import { openFromArtifact, openView, pageText, pendingArtifactNavigation, setView, validateArtifactViewRequest } from '../views/switch';
import { VIEW } from '../views/visit';

// ------------------------------------------------------------------ artifacts: sandboxed HTML pages as nodes
// Artifact pages run in opaque sandboxed frames. The bridge exposes only the capabilities the user grants,
// routing model requests to the daemon.
const CAPS_ALL = ['sample', 'artifact', 'db', 'permissions', 'downloads', 'user', 'room', 'open', 'brain'];
const CAP_TEXT: Record<string, string> = { sample: 'ask the language model', artifact: 'publish new versions of itself', db: 'keep a document store in this workspace', permissions: 'request permission decisions', downloads: 'hand you files to save', user: 'know who is viewing', room: 'talk to other open copies of itself', open: 'open Workbench views on data', brain: 'read your agenda, journal and due flashcards from second-brain' };
export const DEFAULT_CAPS: Record<string, object> = { sample: { images: true }, artifact: {}, db: {} };
export const ARTIFACT_KEYBOARD_HANDOFF = 'wb-artifact-keyboard-handoff';
let bridgeLoad: Promise<string> | undefined;
function bridgeSrc(): Promise<string> {
  const path = appPath('/bridge.js');
  return bridgeLoad ??= fetch(path, { mode: 'same-origin', redirect: 'error' }).then(r => {
    if (!r.ok || !/^(?:text|application)\/javascript(?:\s*;|$)/i.test(r.headers.get('Content-Type') || '')) throw new Error('not a Workbench script');
    return r.text();
  }).catch(e => {
    bridgeLoad = undefined; // A failed sign-in or connection must not poison future mounts.
    throw new Error(`Cannot load ${path}: ${e.message}`);
  });
}
const ART_SKELETON = '<style>:root{color-scheme:light;box-sizing:border-box}body{margin:0;padding:0;font:14px -apple-system,BlinkMacSystemFont,sans-serif;background:#fff;color:#000}img{max-width:100%}[hidden]:not([hidden=until-found i]){display:none!important}</style>';
function wrapFragment(root: HTMLHtmlElement, bridge: string, standalone: boolean, theme: string): string {
  // Keep the policy in the first actual head, even when source started with comments or malformed markup.
  const head = root.querySelector<HTMLHeadElement>(':scope > head') ?? root.ownerDocument.createElement('head');
  if (root.firstChild !== head) root.prepend(head);
  if (!standalone && !root.hasAttribute('data-theme')) root.dataset.theme = theme;
  const defaults = standalone ? '' : `<meta name="viewport" content="width=device-width,initial-scale=1">${ART_SKELETON}`;
  head.insertAdjacentHTML('afterbegin', `<meta http-equiv="Content-Security-Policy" content="${ARTIFACT_CSP}"><meta charset="utf-8">${defaults}<script>${bridge.replace(/<\/script/gi, '<\\/script')}</script>`);
  return '<!doctype html>' + root.outerHTML;
}
const artTheme = () => (S.theme === 'light' || S.theme === 'dark') ? S.theme : (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
interface ArtPane { n: ArtifactNode; L: LiveEntry; open: ViewContext['open']; inView: () => boolean; content?: HTMLIFrameElement; window?: Window; revision?: string }
// One read of the source per node; each presentation gets its own opaque document and port.
interface ArtSource { card: LiveEntry; panes: Set<ArtPane>; stamp: string; doc: string | null; revision?: string; publishing: number; notice: string; load?: AbortController; dbRead?: AbortController; ready?: Promise<void>; generation: number }
const sources = new Map<ArtifactNode, ArtSource>();
const publishers = new WeakMap<ArtifactNode, ActiveArtCall>();
export const HOSTS = new Map<MessageEventSource | null, ArtPane>();
const sourceStamp = (n: ArtifactNode) => {
  const page = n.block && S.nodes[n.block.page];
  return JSON.stringify([n.head, n.file, n.fileMtime, n.block, n.capabilities, page?.kind === 'buffer' && page.buf]);
};
const declared = (n: ArtifactNode, cap: string) => CAPS_ALL.includes(cap) && Object.hasOwn(n.capabilities || {}, cap) && (cap !== 'brain' || !!INFO?.brain);
// Match wb-web's node_id, before the URL parser ever sees board data.
const artifactId = (id: unknown): id is string => typeof id === 'string' && id.length > 0 && id.length <= 64 && !/[^A-Za-z0-9_-]/.test(id);
const INVALID_ID = 'Invalid artifact ID (use 1–64 ASCII letters, digits, underscores or hyphens).';
const grantRevision = (revision: string) => /^(?:block:)?[a-f0-9]{64}$/.test(revision);
async function artifactFetch(n: ArtifactNode, resource: 'artifact' | 'db', init?: RequestInit, version?: string) {
  checkNode(n, init?.signal ?? undefined);
  const query = version === undefined ? '' : '?' + new URLSearchParams({ v: version });
  return fetch(appPath(`/api/${resource}/${n.id}${query}`), { ...init, mode: 'same-origin', redirect: 'error' });
}
function checkNode(n: ArtifactNode, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (!artifactId(n.id)) throw new Error(INVALID_ID);
  if (S.nodes[n.id] !== n) throw new Error('Artifact no longer exists');
}
function revisionOf(n: ArtifactNode, duringPublish = false): string | undefined {
  const s = sources.get(n);
  if (!s?.revision || (s.publishing && !duringPublish) || S.nodes[n.id] !== n) return;
  return (n.block ? blockOf(n)?.code === s.card.blockCode : n.head === s.revision) ? s.revision : undefined;
}
type ArtDecision = 'granted' | 'denied';
const decisionPrefix = () => boardBrowserKey('artifact-permission:');
const decisionKey = (n: ArtifactNode, revision: string, cap: string) => decisionPrefix() + JSON.stringify([n.id, revision, cap]);
// A withdrawal has its own stamp. An Allow racing a withdrawal in another tab cannot
// erase it: an Allow is valid only for the last withdrawal the owner actually saw.
function decisionVersion(n: ArtifactNode, revision: string | undefined, cap: string): string | undefined {
  if (!revision) return;
  if (!boardScope || !grantRevision(revision)) return 'unavailable';
  const key = decisionKey(n, revision, cap);
  try {
    const grantedFor = localStorage.getItem(key), withdrawn = localStorage.getItem(key + ':withdrawn');
    return grantedFor === (withdrawn ?? '') ? 'granted' : withdrawn ?? undefined;
  } catch { return 'unavailable'; }
}
function decision(n: ArtifactNode, revision: string | undefined, cap: string): ArtDecision | undefined {
  const v = decisionVersion(n, revision, cap);
  return v === 'granted' ? v : v ? 'denied' : undefined;
}
function authorized(n: ArtifactNode, revision: string | undefined, cap: string) {
  return !!revision && revision === revisionOf(n) && declared(n, cap) && decision(n, revision, cap) === 'granted';
}
function revokeCalls(n: ArtifactNode, withdrawn?: string | null) {
  const pending = pendingArtifactNavigation(n);
  if (pending && (withdrawn === null ||
      (withdrawn !== undefined && withdrawn === decisionKey(n, pending.revision, 'open')) ||
      !authorized(n, pending.revision, 'open'))) pending.dismiss();
  const source = sources.get(n), revision = revisionOf(n);
  const publisher = publishers.get(n), publisherRevision = publisher ? revisionOf(n, true) : undefined;
  for (const p of source?.panes || []) {
    const port = p.L.port, conn = port && connections.get(port);
    if (!conn) continue;
    if (conn.revision !== revision) { conn.navigationLife?.abort(); delete conn.navigationLife; }
    for (const call of conn.live.values()) {
      const liveRevision = call === publisher ? publisherRevision : revision;
      if (conn.revision !== liveRevision || (call.granted && (withdrawn === null ||
          (withdrawn !== undefined && withdrawn === decisionKey(n, conn.revision, call.cap)) ||
          !declared(n, call.cap) || decision(n, conn.revision, call.cap) !== 'granted'))) {
        call.cancel(PERMISSION_WITHDRAWN);
      }
    }
  }
}
function decide(n: ArtifactNode, revision: string, cap: string, allow: boolean, version = ''): boolean {
  if (!boardScope || !grantRevision(revision)) return false;
  const key = decisionKey(n, revision, cap);
  if (allow) {
    try { localStorage.setItem(key, version); } catch { return false; }
    return decision(n, revision, cap) === 'granted';
  }
  try { localStorage.setItem(key + ':withdrawn', crypto.getRandomValues(new Uint32Array(4)).join('-')); }
  catch { return false; }
  revokeCalls(n, key);
  return true;
}
function decisionsChanged(event: StorageEvent) {
  if (!boardScope) return;
  const prefix = decisionPrefix(), key = event.key;
  if (key !== null && !key.startsWith(prefix)) return;
  try { if (event.storageArea !== localStorage) return; } catch {}
  const marker = ':withdrawn';
  const withdrawn = key === null ? null : key.endsWith(marker) && event.newValue !== null ? key.slice(0, -marker.length) : undefined;
  // Use current storage for decisions, but cancel work across even a brief withdrawal.
  for (const n of sources.keys()) if (key === null || key.startsWith(prefix + '[' + JSON.stringify(n.id) + ',')) revokeCalls(n, withdrawn);
  showGrant();
}

// What a publish carries: a page, or files (index.html is the page; null or {delete} removes one).
interface ArtPublishInput { html?: string; files?: Record<string, string | { text?: string; delete?: boolean } | null> }
// What artPublish answers the page.
interface ArtPublished { version: string; changed: boolean; shas: Record<string, string> }
export function artPublish(n: ArtifactNode, input: ArtPublishInput = {}, capabilities?: Record<string, object>, signal?: AbortSignal): Promise<ArtPublished> {
  return publishArtifact(n, input, capabilities, signal);
}
interface ArtPublisher { call: ActiveArtCall; check: () => void; acknowledge: (r: ArtPublished) => void }
const ARTIFACT_CONFLICT = 'another tab published a newer version; reload the card first';
async function publishArtifact(n: ArtifactNode, { html, files }: ArtPublishInput, capabilities?: Record<string, object>, signal?: AbortSignal, publisher?: ArtPublisher): Promise<ArtPublished> {
  const source = sources.get(n), head = n.head, generation = source?.generation;
  const check = () => {
    checkNode(n, signal);
    if (!source || sources.get(n) !== source || source.generation !== generation || source.publishing || n.head !== head) {
      throw { code: 'conflict', message: ARTIFACT_CONFLICT };
    }
    publisher?.check();
  };
  check();
  if (n.block) throw new Error('Edit the source block to publish changes to this artifact.');
  let dependencies: ArtifactDependencies | undefined;
  if (html !== undefined || files !== undefined) {
    const page = html === undefined ? undefined : inspectArtifactHtml(html, undefined);
    const base = head && (!page || page.pins.size) ? await readArtVersion(n, head, signal) : undefined;
    check();
    const merged = html === undefined && files ? patchArtifactFiles(base, files) : undefined;
    const scan = page ?? inspectArtifactHtml(merged?.['index.html']?.text ?? '', merged);
    dependencies = await admitArtifactPublication(scan, signal, { stored: base?.dependencies, allowFetch: !publisher });
    check();
  }
  return writeArtifact(n, { html, files }, head, dependencies, capabilities, signal, publisher);
}

function declaredBy(page: string | undefined): Record<string, object> | undefined {
  const names = page === undefined ? undefined : artifactCapabilities(page);
  return names && Object.fromEntries(names.map(name => {
    if (!CAPS_ALL.includes(name)) throw new Error(`Unknown artifact capability in wb-capabilities: ${name}.`);
    return [name, DEFAULT_CAPS[name] ?? {}];
  }));
}

function patchArtifactFiles(base: ArtContent | undefined, patch: NonNullable<ArtPublishInput['files']>): ArtifactFiles {
  const files: ArtifactFiles = Object.assign(Object.create(null), base?.files ?? (base && { 'index.html': { text: base.html } }));
  for (const [path, value] of Object.entries(patch)) {
    if (value === null || (typeof value !== 'string' && value.delete)) delete files[path];
    else files[path] = { text: typeof value === 'string' ? value : value.text! };
  }
  if (!Object.keys(files).length) throw new Error('An artifact needs at least one file.');
  return files;
}

async function writeArtifact(n: ArtifactNode, { html, files }: ArtPublishInput, head: string | undefined,
  dependencies: ArtifactDependencies | undefined, capabilities?: Record<string, object>, signal?: AbortSignal, publisher?: ArtPublisher): Promise<ArtPublished> {
  // Only the owner's publishes read the page's own declaration: a page that publishes itself cannot widen what it may ask for.
  if (!publisher) {
    const page = html ?? files?.['index.html'];
    capabilities = declaredBy(typeof page === 'string' ? page : page?.text) ?? capabilities;
  }
  const source = sources.get(n)!;
  source.publishing++;
  if (publisher) publishers.set(n, publisher.call); else publishers.delete(n);
  source.generation++; cancelGrants(n); revokeCalls(n);
  try {
    publisher?.check();
    const r = await artifactFetch(n, 'artifact', { method: 'PUT', signal, headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ html, files, dependencies, capabilities, ifMatch: head ?? null }) });
    const j = await r.json();
    checkNode(n, signal);
    publisher?.check();
    if (!r.ok) throw { code: j.error?.code || 'upstream_error', message: j.error?.code === 'conflict' ? ARTIFACT_CONFLICT : j.error?.message || j.error || 'publish failed', head: j.error?.head };
    n.head = j.version; n.versions = j.meta.versions.slice(-30); n.url = j.url;
    if (capabilities) n.capabilities = capabilities;
    delete n.html; dirty();
    const published = { version: j.version, changed: true, shas: {} };
    // The PUT was authorized by the old document. Only its own receipt crosses this revision change.
    publisher?.acknowledge(published);
    return published;
  } finally {
    source.publishing--;
    if (publisher && publishers.get(n) === publisher.call) publishers.delete(n);
  }
}
async function artSource(n: ArtifactNode): Promise<string> {
  if (n.block) return blockOf(n)?.code || '';
  const { content } = await readStoredArtifact(n);
  if (!content) return n.html ?? '';
  return content.kind === 'page' ? content.html : (content.files['index.html']?.text ?? '');
}
// The head the server holds, and its versions into the node: another tab or a `wb` publish may have moved it.
// null while the server holds none. A node's own head that the server never had is dropped, so its next publish
// (ifMatch null) is not refused.
export async function artHead(n: ArtifactNode, signal?: AbortSignal): Promise<string | null> {
  return (await readHead(n, signal))?.html ?? null;
}
type ArtContent = { html: string; revision: string; files?: ArtifactFiles; dependencies?: ArtifactDependencies };
type StoredArtContent = ({ kind: 'page'; html: string } | { kind: 'files'; files: ArtifactFiles }) & { dependencies?: ArtifactDependencies };
type StoredArtifact = { meta: { head: string | null; versions: ArtifactNode['versions']; capabilities: ArtifactNode['capabilities'] }; content: StoredArtContent | null };
function contentAt(content: StoredArtContent, revision: string): ArtContent {
  const { dependencies } = content;
  return content.kind === 'page' ? { html: content.html, dependencies, revision }
    : { html: content.files['index.html']?.text ?? '', files: content.files, dependencies, revision };
}
async function readStoredArtifact(n: ArtifactNode, signal?: AbortSignal, sha?: string): Promise<StoredArtifact> {
  const r = await artifactFetch(n, 'artifact', { cache: 'no-store', signal }, sha); const j = await r.json();
  checkNode(n, signal);
  if (!r.ok) throw new Error(j.error?.message || j.error || 'HTTP ' + r.status);
  return j;
}
async function readArtVersion(n: ArtifactNode, sha: string, signal?: AbortSignal): Promise<ArtContent> {
  const { content } = await readStoredArtifact(n, signal, sha);
  if (!content) throw new Error('No such artifact version.');
  return contentAt(content, sha);
}
async function readHead(n: ArtifactNode, signal?: AbortSignal): Promise<ArtContent | null> {
  const j = await readStoredArtifact(n, signal);
  const head = j.meta?.head ?? null, caps = j.meta?.capabilities;
  const headChanged = head !== (n.head ?? null);
  const capsChanged = head && caps && JSON.stringify(caps) !== JSON.stringify(n.capabilities);
  if (headChanged || capsChanged) {
    const s = sources.get(n);
    if (s && s.load?.signal !== signal) invalidateSource(n, s);
    if (headChanged) {
      if (head) { n.head = head; n.versions = (j.meta.versions || []).slice(-30); } else delete n.head;
    }
    if (capsChanged) n.capabilities = caps;
    dirty();
  }
  return j.content && head ? contentAt(j.content, head) : null;
}
function closePane(p: ArtPane) {
  const { n, L } = p;
  clearTimeout(L.helloT);
  if (p.window) { HOSTS.delete(p.window); delete p.window; }
  delete p.content;
  delete p.revision;
  if (L.port) {
    const port = L.port; L.port = null; port.onmessage = null; port.close();
    cancelGrants(port);
    const calls = connections.get(port);
    if (calls) {
      calls.life.abort(); calls.navigationLife?.abort();
      for (const c of calls.live.values()) c.cancel();
      connections.delete(port);
    }
    if (sources.get(n)?.card === L) frameTouchDrop(n.id);
  }
  const frame = L.frame as HTMLIFrameElement | null;
  if (frame) { frame.onload = null; frame.remove(); }
  L.frame = null; L.hello = false;
}
function resetPane(p: ArtPane) {
  closePane(p);
  const { n, L } = p;
  const f = el('iframe', 'art-frame'); f.title = n.name; f.referrerPolicy = 'no-referrer';
  if (!L.notice) { L.notice = el('div', 'art-notice'); L.body!.append(L.notice); }
  L.notice.hidden = true; L.notice.textContent = '';
  L.frame = f; L.notice.before(f);
}
function fillPane(p: ArtPane, source: ArtSource) {
  const { L } = p, f = L.frame as HTMLIFrameElement, html = source.doc;
  if (html === null) { L.notice!.textContent = source.notice; L.notice!.hidden = !source.notice; return; }
  p.revision = source.revision;
  f.onload = () => {
    const host = f.contentDocument;
    if (host?.URL !== 'about:srcdoc') return; // not the initial empty document
    f.onload = null;
    if (p.revision !== source.revision) return;
    // Nothing from the artifact is parsed by the trusted outer document. Only
    // the already-sandboxed inner frame receives the admitted HTML.
    const content = p.content = host.createElement('iframe');
    content.className = 'art-content'; content.title = f.title; content.referrerPolicy = 'no-referrer';
    content.setAttribute('sandbox', 'allow-scripts allow-forms allow-pointer-lock allow-modals');
    content.srcdoc = html;
    host.body.append(content);
    p.window = content.contentWindow!; HOSTS.set(p.window, p);
    if (document.activeElement === f && visiblePane(p)) content.focus({ preventScroll: true });
  };
  f.srcdoc = EMBEDDING_DOC;
  L.helloT = setTimeout(() => { L.notice!.hidden = false; L.notice!.textContent = 'The page did not answer the bridge within 6 s. It still runs, but window.wb.use() resolves null for it.'; }, 6000);
}
async function loadSource(n: ArtifactNode, L: LiveEntry, signal: AbortSignal): Promise<ArtContent> {
  if (n.block) {
    let down = false;
    const p = S.nodes[n.block.page];
    if (FR.on && p?.kind === 'buffer' && p.buf && !frBufOf(p)) {
      // The board's cached preview is not the file that the card follows.
      const w = frWhenBuf(p); down = !(await frUnlessDown(w).catch(() => null)); checkNode(n, signal);
      if (down) w.then(buf => { if (buf && !signal.aborted) artMount(n, L); }, () => {});
    }
    const b = down ? null : blockOf(n);
    L.blockCode = b?.code;
    if (!b) throw new Error(down ? `${p?.name || 'The page'} shows its blocks once edwind is connected again` : blockMissing(n));
    // TextEncoder replaces lone surrogates, which would alias a different srcdoc.
    if (!b.code.isWellFormed()) throw new Error('The HTML block is not well-formed Unicode.');
    // Without SubtleCrypto the nonce still separates loaded documents, but is
    // not a grant revision. Only a full SHA-256 may key capability decisions.
    const bytes = crypto.subtle ? new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(b.code)))
      : crypto.getRandomValues(new Uint8Array(16));
    return { html: b.code, revision: 'block:' + bytes.toHex() };
  }
  let content = await readHead(n, signal);
  if (n.file) {
    try { if (await artFromFile(n, signal)) content = await readHead(n, signal); }
    catch (e) { throw new Error('Cannot read ' + n.file + ': ' + (e?.message || e)); }
  }
  if (!content && n.html !== undefined) {
    await artPublish(n, { html: n.html }, n.capabilities, signal);
    content = await readHead(n, signal);
  }
  if (!content) throw new Error('Empty artifact. Publish a page from the assistant or the palette.');
  return content;
}
function invalidateSource(n: ArtifactNode, s: ArtSource) {
  // Keep the old DOM through the edit debounce, but give it no live authority.
  s.generation++;
  s.revision = undefined; s.doc = null; s.notice = '';
  s.load?.abort();
  cancelGrants(n);
  revokeCalls(n, null);
}
export function artMount(n: ArtifactNode, L: LiveEntry) {
  const s = sources.get(n); if (!s || s.card !== L || S.nodes[n.id] !== n) return;
  return s.ready = reloadArtifact(n, s);
}
async function reloadArtifact(n: ArtifactNode, s: ArtSource) {
  invalidateSource(n, s);
  const ctl = s.load = new AbortController();
  s.stamp = sourceStamp(n);
  for (const p of s.panes) resetPane(p);
  try {
    const { html, revision, files, dependencies } = await loadSource(n, s.card, ctl.signal);
    checkNode(n, ctl.signal);
    const [root, bridge] = await Promise.all([prepareArtifactHtml(html, files, dependencies, ctl.signal), bridgeSrc()]);
    checkNode(n, ctl.signal);
    if (n.block ? blockOf(n)?.code !== html : n.head !== revision) return;
    s.doc = wrapFragment(root, bridge, artifactIsStandalone(html), artTheme());
    s.revision = revision;
  } catch (e) {
    if (ctl.signal.aborted || S.nodes[n.id] !== n) return;
    s.notice = e?.message || String(e);
  }
  s.stamp = sourceStamp(n);
  for (const p of s.panes) fillPane(p, s);
}
export function mountArtifact(n: ArtifactNode, L: LiveEntry) {
  if (!artifactId(n.id) || S.nodes[n.id] !== n) {
    // Keep an imported bad record recoverable, without loading its HTML, DB or watched file.
    L.notice = el('div', 'art-notice', INVALID_ID); L.body!.append(L.notice); return;
  }
  n.capabilities ||= { ...DEFAULT_CAPS }; n.db ||= { docs: {} };
  const s: ArtSource = { card: L, panes: new Set([{ n, L, open: openView, inView: () => VIEW === 'canvas' }]), publishing: 0, generation: 0, stamp: '', doc: null, notice: '' };
  sources.set(n, s); dbResume(n); artMount(n, L);
  if (n.file) artWatch(n);
}
export interface ArtifactPresentation {
  syncBoard(): boolean;
  focus(): void;
  hide(): void;
  close(): void;
}

// Full-size and tab presentations use the card's source, never its frame or port.
export function mountArtifactPane(n: ArtifactNode, element: HTMLElement, open: ViewContext['open'], inView: () => boolean): ArtifactPresentation | undefined {
  const source = sources.get(n);
  if (!source || live[n.id] !== source.card) return;
  const pane: ArtPane = { n, L: { el: element, body: element }, open, inView };
  source.panes.add(pane); resetPane(pane); fillPane(pane, source);
  return {
    syncBoard() {
      if (S.nodes[n.id] !== n || sources.get(n) !== source || live[n.id] !== source.card) return false;
      const frame = pane.L.frame as HTMLIFrameElement | null;
      if (frame && frame.title !== n.name) frame.title = n.name;
      if (pane.content) pane.content.title = n.name;
      return true;
    },
    focus() { if (visiblePane(pane)) (pane.content ?? pane.L.frame as HTMLIFrameElement).focus({ preventScroll: true }); },
    hide() {
      const port = pane.L.port, conn = port && connections.get(port);
      if (!conn) return;
      conn.navigationLife?.abort(); delete conn.navigationLife;
      for (const call of conn.live.values()) if (foregroundCap(call.cap)) call.cancel(VISIBLE_ARTIFACT_REQUIRED);
    },
    close() { closePane(pane); source.panes.delete(pane); pane.L.notice?.remove(); },
  };
}
export function makeArtifactView(n: ArtifactNode): { view: BoardView; element: HTMLElement } {
  const element = el('section', 'view artifact-view'); element.hidden = true; element.dataset.artifact = n.id;
  let context: ViewContext, pane: ArtifactPresentation | undefined;
  const view: BoardView = {
    id: `artifact:${n.id}`, get title() { return n.name; },
    mount(_, ctx) { context = ctx; element.setAttribute('aria-label', n.name); },
    show() {
      checkNode(n); element.hidden = false;
      pane ??= mountArtifactPane(n, element, context.open, () => VIEW === `artifact:${n.id}`);
    },
    hide() { element.hidden = true; pane?.hide(); },
    dispose() { pane?.close(); pane = undefined; element.remove(); },
  };
  return { view, element };
}
export function syncArtifactPresentations() {
  for (const [n, s] of sources) {
    if (S.nodes[n.id] !== n || live[n.id] !== s.card) {
      invalidateSource(n, s); for (const p of s.panes) closePane(p);
      s.dbRead?.abort(); dbSuspend(n);
      clearInterval(n._poll); sources.delete(n);
    } else {
      dbEdit(n);   // adoption can replace the store in place
      if (s.stamp !== sourceStamp(n)) { if (n.file) artWatch(n); artMount(n, s.card); }
      else revokeCalls(n);
    }
  }
  showGrant();
}
// A tool call's answer from the page.
type ArtToolReply = Extract<ArtPageMsg, { t: 'tool_result' | 'tool_error' }>;
interface ActiveArtCall {
  cap: string; granted?: boolean; cancel: (error?: ArtCallError) => void; tools?: Map<string, (r?: ArtToolReply) => void>
}
interface ArtConnection {
  live: Map<string, ActiveArtCall>; life: AbortController; revision: string;
  navigationLife?: AbortController;
  calls: number; watches: number;
}
// Bridge ids start at c1 in *each* document. Cancellation and tool replies never cross ports.
const connections = new WeakMap<MessagePort, ArtConnection>();
// The arguments of the page's calls, by capability (the bridge sends one object).
interface ArtSampleArgs { input?: unknown; modelTier?: string; model?: string; effort?: string; images?: Blob[]; tools?: { name: string; description: string; inputSchema: JsonObject }[] }
interface ArtPermArgs { name: string; names?: string[] }
interface ArtRoomArgs { type: string; payload: unknown }
interface ArtBrainArgs { from: string; days: number; date: string; to?: string; limit?: number }
// What the host answers a failed call with.
interface ArtCallError { code: string; message: string; text?: string }
const PERMISSION_WITHDRAWN: ArtCallError = { code: 'not_granted', message: 'Permission withdrawn' };
const GRANT_DEADLINE = 60_000;
const GRANT_TIMEOUT: ArtCallError = { code: 'not_granted', message: 'Permission request timed out' };
const VISIBLE_ARTIFACT_REQUIRED: ArtCallError = { code: 'not_granted', message: 'A visible artifact is required' };
const foregroundCap = (cap: string) => cap === 'open' || cap === 'downloads';

// Bound long-lived subscriptions independently of transient calls, including the arguments they retain.
const PORT_CALLS = 8, ART_CALLS = 32, ART_ARG_BYTES = 16 << 20, ART_HELD_BYTES = 32 << 20;
const callPool = { count: 0, bytes: 0, maxBytes: ART_HELD_BYTES };
const watchPool = { count: 0, bytes: 0, maxBytes: 8 << 20 };
// Completed downloads retain their Blob URL briefly so the browser can open it.
let downloadUrls = 0, downloadBytes = 0;
const canonicalCap = (cap: string) => cap === 'self' ? 'artifact' : cap;
const artRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);
const artString = (v: unknown, max: number, min = 0): v is string => typeof v === 'string' && v.length >= min && v.length <= max;
const safeArtKey = (k: string) => k !== '__proto__' && k !== 'constructor' && k !== 'prototype';
function artShape(v: unknown, ...keys: string[]): v is Record<string, unknown> {
  if (!artRecord(v)) return false;
  for (const k in v) if (Object.hasOwn(v, k) && !keys.includes(k)) return false;
  return true;
}
function artList(v: unknown, max: number): v is unknown[] {
  if (!Array.isArray(v) || v.length > max) return false;
  let count = 0;
  for (const k in v) if (Object.hasOwn(v, k)) {
    const i = Number(k);
    if (!Number.isInteger(i) || i < 0 || i >= v.length || String(i) !== k) return false;
    count++;
  }
  return count === v.length;
}
function artArgSize(args: Record<string, unknown>, binaryKey?: string): number {
  let budget = ART_ARG_BYTES, slots = 8192;
  // Charge shared subtrees on each visit: downstream serialization may expand them.
  const visit = (v: unknown, depth: number, binary: boolean): boolean => {
    if (--slots < 0 || (budget -= 64) < 0 || depth > 16) return false;
    if (v == null || typeof v === 'boolean') return true;
    if (typeof v === 'number') return Number.isFinite(v);
    if (typeof v === 'string') return (budget -= v.length * 2) >= 0;
    if (binary && v instanceof Blob) return artString(v.type, 256) &&
      (!(v instanceof File) || artString(v.name, 512)) && (budget -= v.size + (v.type.length + (v instanceof File ? v.name.length : 0)) * 2) >= 0;
    if (Array.isArray(v)) return artList(v, 1024) && v.every(x => visit(x, depth + 1, binary));
    if (!artRecord(v)) return false;
    let fields = 0;
    for (const k in v) if (Object.hasOwn(v, k)) {
      if (++fields > 256 || !artString(k, 1024) || !safeArtKey(k) || (budget -= k.length * 2) < 0 ||
          !visit(v[k], depth + 1, binary)) return false;
    }
    return true;
  };
  for (const k in args) if (Object.hasOwn(args, k) && !visit(args[k], 0, k === binaryKey)) return -1;
  return ART_ARG_BYTES - budget + 64;
}
function artFilePath(path: string) {
  if (!artString(path, 256, 1) || path.includes('\0') || path.split('/').some(s => !s || s === '.' || s === '..')) return false;
  let bytes = 0;
  for (const c of path) {
    const cp = c.codePointAt(0)!;
    bytes += cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
  }
  return bytes <= 256;
}
const artDbField = (v: unknown) => artString(v, 512, 1) && v.split('.').every(k => !!k && safeArtKey(k));
function artDbPath(path: unknown, query = false) {
  if (!artString(path, 512, 1)) return false;
  const parts = path.replace(/^\/+|\/+$/g, '').split('/');
  return parts.length % 2 === (query ? 1 : 0) && parts.every(k => !!k && safeArtKey(k));
}
function artDbReadArgs(method: string, a: unknown) {
  const query = method === 'query' || method === 'watchQuery';
  if (!artShape(a, ...(query ? ['path', 'q'] : ['path'])) || !artDbPath(a.path, query)) return false;
  if (!query || a.q === undefined) return true;
  const q = a.q;
  if (!artShape(q, 'where', 'orderBy', 'limit')) return false;
  return (q.where === undefined || artList(q.where, 16) && q.where.every(w => artList(w, 3) && w.length === 3 &&
      artDbField(w[0]) && typeof w[1] === 'string' && ['==', '!=', '<', '<=', '>', '>=', 'in', 'array-contains'].includes(w[1]) &&
      (w[1] !== 'in' || Array.isArray(w[2])))) &&
    (q.orderBy == null || artList(q.orderBy, 2) && q.orderBy.length === 2 && artDbField(q.orderBy[0]) &&
      (q.orderBy[1] === 'asc' || q.orderBy[1] === 'desc')) &&
    (q.limit == null || typeof q.limit === 'number' && Number.isSafeInteger(q.limit) && q.limit > 0);
}
const artDay = (v: unknown) => typeof v === 'string' && /^\d{4}-\d\d-\d\d$/.test(v);
const artCount = (v: unknown, max: number) => typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= max;
function artArgsShape(cap: string, method: string, a: unknown): a is Record<string, unknown> {
  switch (cap) {
    case 'permissions':
      if (method === 'state') return artShape(a, 'name') && artString(a.name, 64, 1);
      if (method === 'request') return artShape(a, 'names') && artList(a.names, 16) && a.names.every(v => artString(v, 64, 1));
      return method === 'manage' && artShape(a);
    case 'open':
      return method === 'open' && artShape(a, 'view', 'target') && artString(a.view, 8192, 1) &&
        (a.target === undefined || artRecord(a.target));
    case 'sample':
      if (method === 'limits') return artShape(a);
      return method === 'sample' && artShape(a, 'input', 'modelTier', 'model', 'effort', 'cache', 'images', 'tools') &&
        (typeof a.input === 'string' || Array.isArray(a.input)) &&
        [a.modelTier, a.model, a.effort].every(v => v === undefined || artString(v, 256)) &&
        (a.images === undefined || artList(a.images, 16) && a.images.every(v => v instanceof Blob)) &&
        (a.tools === undefined || artList(a.tools, 32) && a.tools.every(v => artShape(v, 'name', 'description', 'inputSchema') &&
          artString(v.name, 128, 1) && artString(v.description, 8192) && (v.inputSchema === undefined || artRecord(v.inputSchema))));
    case 'artifact': {
      if (method !== 'publish' || !artShape(a, 'html', 'files')) return false;
      if (typeof a.html === 'string') return a.files === undefined;
      const files = a.files;
      if (a.html !== undefined || !artRecord(files)) return false;
      let count = 0;
      for (const path in files) if (Object.hasOwn(files, path)) {
        if (++count > 256 || !safeArtKey(path) || !artFilePath(path)) return false;
        const v = files[path];
        if (v !== null && typeof v !== 'string' && !(artShape(v, 'delete', 'text') &&
          (v.delete === undefined || typeof v.delete === 'boolean') &&
          (v.text === undefined || typeof v.text === 'string') && (v.delete === true || typeof v.text === 'string'))) return false;
      }
      return count > 0;
    }
    case 'db':
      if (method === 'set' || method === 'update') return artShape(a, 'path', 'data') && artDbPath(a.path) && artRecord(a.data);
      if (method === 'delete') return artShape(a, 'path') && artDbPath(a.path);
      return ['get', 'watchDoc', 'query', 'watchQuery'].includes(method) && artDbReadArgs(method, a);
    case 'downloads':
      return method === 'save' && artShape(a, 'filename', 'data') && (a.filename === undefined || artString(a.filename, 512));
    case 'user':
      if (method === 'can') return artShape(a, 'level') && artString(a.level, 128);
      if (method === 'search') return artShape(a, 'q') && artString(a.q, 1024);
      if (method === 'profiles') return artShape(a, 'ids') && artList(a.ids, 128) && a.ids.every(v => artString(v, 128, 1));
      return ['id', 'me', 'isOwner', 'canEdit'].includes(method) && artShape(a);
    case 'room':
      if (method === 'emit') return artShape(a, 'type', 'payload') && artString(a.type, 128);
      return ['join', 'presence'].includes(method) && artShape(a);
    case 'brain':
      if (method === 'agenda') return artShape(a, 'from', 'days') && artDay(a.from) && artCount(a.days, 366);
      if (method === 'journal') return artShape(a, 'date', 'to') && artDay(a.date) && (a.to === undefined || artDay(a.to));
      return method === 'due' && artShape(a, 'limit') && (a.limit === undefined || artCount(a.limit, 100));
    default: return false;
  }
}
function artEnvelope(m: Record<string, unknown>): m is Record<string, unknown> & ArtPageMsg {
  switch (m.t) {
    case 'call': return artShape(m, 't', 'id', 'cap', 'method', 'args') && artString(m.id, 128, 1) &&
      artString(m.cap, 32, 1) && artString(m.method, 32, 1);
    case 'cancel': return artShape(m, 't', 'id') && artString(m.id, 128, 1);
    case 'leader': return artShape(m, 't');
    case 'link': return artShape(m, 't', 'href') && artString(m.href, 8192, 1);
    case 'tool_result': return artShape(m, 't', 'id', 'callId', 'result') && artString(m.id, 128, 1) && artString(m.callId, 128, 1) && artString(m.result, 32768);
    case 'tool_error': return artShape(m, 't', 'id', 'callId', 'message') && artString(m.id, 128, 1) && artString(m.callId, 128, 1) && artString(m.message, 32768);
    case 'touch': {
      if (!artShape(m, 't', 'phase', 'touches') || (m.phase !== 'start' && m.phase !== 'move' && m.phase !== 'end') ||
          !artList(m.touches, 16)) return false;
      const ids = new Set<number>();
      return m.touches.every(t => {
        if (!artShape(t, 'id', 'x', 'y') || typeof t.id !== 'number' || !Number.isSafeInteger(t.id) || ids.has(t.id) ||
            typeof t.x !== 'number' || !(Math.abs(t.x) <= 1e6) || typeof t.y !== 'number' || !(Math.abs(t.y) <= 1e6)) return false;
        ids.add(t.id); return true;
      });
    }
    default: return false;
  }
}
function visiblePane({ L, inView }: ArtPane): boolean {
  const f = L.frame as HTMLIFrameElement | null;
  if (!f || document.hidden || !inView() ||
      f.closest('[inert]') || !f.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
  const r = f.getBoundingClientRect();
  return r.width > 0 && r.height > 0 && r.right > 0 && r.bottom > 0 && r.left < innerWidth && r.top < innerHeight;
}
async function hostCall(p: ArtPane, port: MessagePort, raw: unknown) {
  const { n, L } = p, conn = connections.get(port);
  const current = () => S.nodes[n.id] === n && L.port === port && L.el.isConnected && !conn?.life.signal.aborted;
  if (!conn || !current() || !artRecord(raw)) return;
  if (!artEnvelope(raw)) {
    if (raw.t === 'call' && artString(raw.id, 128, 1)) port.postMessage({ t: 'err', id: raw.id, error: { code: 'invalid_request', message: 'Invalid call envelope' } });
    return;
  }
  const m = raw, calls = conn.live;
  if (m.t === 'cancel') { calls.get(m.id)?.cancel({ code: 'cancelled', message: 'Call cancelled' }); return; }
  // This message claims no key or command. It can only give the keyboard
  // back to the host, where the owner chooses what (if anything) to run.
  if (m.t === 'leader') {
    const f = L.frame as HTMLIFrameElement | null;
    if (!LEADER.on && f && p.content && document.hasFocus() && document.activeElement === f &&
        f.contentDocument?.activeElement === p.content && visiblePane(p) && revisionOf(n) === conn.revision) {
      f.dispatchEvent(new Event(ARTIFACT_KEYBOARD_HANDOFF, { bubbles: true }));
      p.content.blur(); f.blur(); leaderOpen(undefined, f);
    }
    return;
  }
  if (m.t === 'link') {
    const permitted = () => current() && revisionOf(n) === conn.revision && visiblePane(p);
    if (permitted()) requestArtifactLink(m.href, { kind: 'Artifact', get name() { return n.name; }, id: n.id }, permitted, (conn.navigationLife ??= new AbortController()).signal);
    return;
  }
  if (m.t === 'touch') {
    if (L === live[n.id]) { if (visiblePane(p)) frameTouch(n, L, port, m); else frameTouchDrop(n.id); }
    return;
  }
  if (m.t === 'tool_result' || m.t === 'tool_error') {
    const call = calls.get(m.id);
    if (!call?.tools) return;
    if (authorized(n, conn.revision, 'sample')) call.tools.get(m.callId)?.(m);
    else call.cancel(PERMISSION_WITHDRAWN);
    return;
  }
  if (m.t !== 'call') return;
  if (revisionOf(n) !== conn.revision) {
    port.postMessage({ t: 'err', id: m.id, error: PERMISSION_WITHDRAWN });
    return;
  }
  const { id: key, method, args: rawArgs } = m, cap = canonicalCap(m.cap);
  const sendError = (error: ArtCallError) => { if (current()) port.postMessage({ t: 'err', id: key, error }); };
  const invalid = (message: string) => sendError({ code: 'invalid_request', message });
  if (calls.has(key)) return invalid('Call id is already active');
  if (!artArgsShape(cap, method, rawArgs)) return invalid('Invalid capability, method or arguments');
  const lane = cap === 'db' && (method === 'watchDoc' || method === 'watchQuery') ? 'watches' : 'calls';
  const pool = lane === 'watches' ? watchPool : callPool;
  if (conn[lane] >= PORT_CALLS || pool.count >= ART_CALLS) return sendError({ code: 'busy', message: 'Too many outstanding artifact ' + lane });
  const size = artArgSize(rawArgs, cap === 'sample' ? 'images' : cap === 'downloads' ? 'data' : cap === 'room' ? 'payload' : undefined);
  if (size < 0 || size > ART_ARG_BYTES) return invalid('Artifact arguments are too large or contain unsupported values');
  if (pool.bytes + size > pool.maxBytes) return sendError({ code: 'busy', message: 'Too many outstanding artifact arguments' });
  if (cap === 'db') {
    const error = dbWriteError(method, rawArgs);
    if (error) return sendError(error);
  }
  const openArgs = cap === 'open' ? rawArgs as { view: string; target?: JsonObject } : undefined;
  if (openArgs) {
    try { validateArtifactViewRequest(openArgs.view, openArgs.target); }
    catch (e) { return invalid(e instanceof Error ? e.message : 'Invalid view request'); }
  }
  const foreground = foregroundCap(cap);
  if (foreground && !visiblePane(p)) return sendError(VISIBLE_ARTIFACT_REQUIRED);
  if (cap !== 'permissions' && !declared(n, cap)) return sendError({ code: 'not_declared', message: `this artifact does not declare ${cap}` });

  const ctl = new AbortController(), { signal } = ctl;
  const requester = { port, revision: conn.revision, current, signal };
  const active = () => !signal.aborted && current();
  const permitted = () => active() && authorized(n, conn.revision, cap) && (!foreground || visiblePane(p));
  const deliver = () => {
    if (!active()) return false;
    if (rec.granted ? authorized(n, conn.revision, cap) : revisionOf(n) === conn.revision) return true;
    rec.cancel(PERMISSION_WITHDRAWN);
    return false;
  };
  const ok = (value: unknown) => { if (deliver()) port.postMessage({ t: 'ok', id: key, value }); };
  const err = (error: ArtCallError) => { if (deliver()) sendError(error); };
  const postEvent = (event: string, data: unknown) => port.postMessage({ t: 'ev', id: key, event, data });
  let stopWatch: (() => void) | undefined, consentTimer: number | undefined;
  const clearConsent = () => {
    if (consentTimer === undefined) return;
    clearTimeout(consentTimer); consentTimer = undefined;
  };
  const release = () => {
    if (calls.get(key) !== rec) return;
    calls.delete(key); conn[lane]--; pool.count--; pool.bytes -= size;
    clearConsent();
    stopWatch?.(); stopWatch = undefined;
    rec.tools?.forEach(reply => reply());
  };
  const rec: ActiveArtCall = {
    cap, cancel(error) {
      if (signal.aborted) return;
      ctl.abort(error);
      release();
      if (error) sendError(error);
    },
  };
  calls.set(key, rec); conn[lane]++; pool.count++; pool.bytes += size;
  const expireConsent = () => rec.cancel(GRANT_TIMEOUT);
  try {
    if (cap === 'permissions') {
      if (method === 'request') consentTimer = setTimeout(expireConsent, GRANT_DEADLINE);
      return ok(await hostPermissions(n, requester, method, rawArgs as unknown as ArtPermArgs));
    }
    const approval = grant(n, requester, cap);
    if (typeof approval !== 'boolean') consentTimer = setTimeout(expireConsent, GRANT_DEADLINE);
    const allowed = typeof approval === 'boolean' ? approval : await approval;
    clearConsent();
    if (!allowed || !permitted()) return err({ code: 'not_granted', message: 'Permission not granted for ' + cap });
    rec.granted = true;
    if (openArgs) {
      const grantKey = decisionKey(n, conn.revision, 'open'), stamp = store.get(grantKey);
      // The reply acknowledges authorized submission, not availability or dispatch.
      ok(null);
      // A new grant in another tab cannot revive a request under a withdrawn decision.
      if (!signal.aborted && stamp !== null) openFromArtifact(p.open, openArgs.view, openArgs.target, n, conn.revision,
        () => permitted() && store.get(grantKey) === stamp, (conn.navigationLife ??= new AbortController()).signal);
      return;
    }
    if (cap === 'user') return ok(({ id: 'local', me: { id: 'local', name: 'you', isOwner: true }, isOwner: true, canEdit: true, can: true, profiles: [], search: [] } as Record<string, unknown>)[m.method]);
    if (cap === 'sample') {
      const sample = await getSample();
      const check = () => { if (!permitted()) throw PERMISSION_WITHDRAWN; };
      check();
      if (method === 'limits') return ok(sample ? await sample.limits({ signal, check }) : null);
      if (!sample) return err({ code: 'sampling_disabled', message: SAMPLE_OFF });
      const a = rawArgs as ArtSampleArgs;
      const pendingTools = a.tools?.length ? rec.tools = new Map<string, (r?: ArtToolReply) => void>() : undefined;
      const tools = a.tools?.map(t => ({ name: t.name, description: t.description, inputSchema: t.inputSchema,
        execute: (input: AgentToolInput) => {
          const pending = pendingTools!;
          if (!permitted() || calls.get(key) !== rec || pending.size >= 32) return Promise.reject(new Error('Tool call is no longer available'));
          const callId = uid('t'), { promise, resolve, reject } = Promise.withResolvers<unknown>();
          pending.set(callId, r => {
            pending.delete(callId);
            if (r?.t === 'tool_result') resolve(r.result); else reject(new Error(r?.message || 'Tool call cancelled'));
          });
          postEvent('tool', { callId, name: t.name, input });
          return promise;
        },
      }));
      activity(n.id);
      return ok(await sample(a.input, { modelTier: a.modelTier, model: a.model, effort: a.effort, images: a.images, tools, signal, check,
        onText: ({ text }) => { if (deliver()) postEvent('text', { text }); } }));
    }
    if (cap === 'artifact') {
      const r = await publishArtifact(n, rawArgs as ArtPublishInput, undefined, signal, {
        call: rec,
        check() {
          if (!active() || revisionOf(n, true) !== conn.revision ||
              !declared(n, cap) || decision(n, conn.revision, cap) !== 'granted') throw PERMISSION_WITHDRAWN;
        },
        acknowledge: value => port.postMessage({ t: 'ok', id: key, value }),
      });
      toast(`${n.name} published version ${r.version.slice(0, 8)}`); updateTitle(n); setTimeout(() => artMount(n, live[n.id]), 50); return;
    }
    if (cap === 'db') {
      if (lane === 'calls') return dbCall(n, m, ok, err);
      const { path, q } = rawArgs as ArtDbArgs;
      const w: ArtDbWatch = { kind: method === 'watchDoc' ? 'doc' : 'query', path: path!.replace(/^\/+|\/+$/g, ''),
        q, authorized: deliver, push: postEvent, fail: () => rec.cancel({ code: 'upstream_error', message: 'Subscription could not be evaluated' }) };
      let watches = DB_WATCH.get(n); if (!watches) DB_WATCH.set(n, watches = new Set()); watches.add(w);
      stopWatch = () => { watches.delete(w); if (!watches.size) DB_WATCH.delete(n); };
      return dbSnapshot(n, w);
    }
    if (cap === 'downloads') {
      if (downloadUrls >= PORT_CALLS) return err({ code: 'busy', message: 'Too many artifact downloads in progress' });
      const { filename, data } = rawArgs as { filename?: string; data?: unknown };
      const blob = data instanceof Blob ? data : new Blob([typeof data === 'string' ? data : JSON.stringify(data)]);
      const bytes = blob.size;
      if (downloadBytes + bytes > ART_HELD_BYTES) return err({ code: 'busy', message: 'Too many artifact downloads in progress' });
      const url = URL.createObjectURL(blob);
      downloadUrls++; downloadBytes += bytes;
      const freeUrl = () => { URL.revokeObjectURL(url); downloadUrls--; downloadBytes -= bytes; };
      try { const a = el('a'); a.href = url; a.download = filename || 'download'; a.click(); }
      catch (e) { freeUrl(); throw e; }
      setTimeout(freeUrl, 5000); return ok({ saved: true });
    }
    if (cap === 'room') {
      if (method === 'emit') {
        const { type, payload } = rawArgs as unknown as ArtRoomArgs;
        for (const r of sources.get(n)!.panes) {
          const other = r.L.port;
          if (other && r.L !== L && r.L.el.isConnected && authorized(n, connections.get(other)?.revision, cap)) {
            other.postMessage({ t: 'ev', id: 'room', event: 'msg', data: { type, payload, from: 'local' } });
          }
        }
        return ok(true);
      }
      return ok(m.method === 'presence' ? [{ id: 'local' }] : true);
    }
    if (cap === 'brain') {
      const { from, days, date, to, limit } = rawArgs as unknown as ArtBrainArgs;
      return ok(await (method === 'agenda' ? brainClient.agenda(from, days, undefined, signal)
        : method === 'journal' ? brainClient.journal(date, to, signal) : brainClient.due(limit, signal)));
    }
  } catch (e) {
    if (stopWatch) release();
    if (deliver()) sendError({ code: e?.code || 'upstream_error', message: e?.message || String(e), ...(e?.text ? { text: e.text } : {}) });
  } finally {
    if (!stopWatch) release();
  }
}
// Each admitted call can wait on at most one grant. Coalesce only for the same node, revision and capability.
interface ArtRequester { port: MessagePort; revision: string; current: () => boolean; signal: AbortSignal }
interface ArtGrantWaiter { caller: ArtRequester; finish: (allow: boolean) => void }
interface ArtGrant { n: ArtifactNode; generation: number; revision: string; cap: string; waiters: Set<ArtGrantWaiter> }
const GRANT_Q: ArtGrant[] = [];
let shownGrant: ArtGrant | undefined;
function cancelGrants(target: MessagePort | ArtifactNode) {
  const first = GRANT_Q[0];
  for (let i = GRANT_Q.length - 1; i >= 0; i--) {
    const g = GRANT_Q[i];
    for (const waiter of g.waiters) if (g.n === target || waiter.caller.port === target) waiter.finish(false);
    if (!g.waiters.size) GRANT_Q.splice(i, 1);
  }
  if (first !== GRANT_Q[0]) showGrant();
}
const grantCurrent = (g: ArtGrant) => sources.get(g.n)?.generation === g.generation && revisionOf(g.n) === g.revision && declared(g.n, g.cap);
const requesterCurrent = (caller: ArtRequester) => !caller.signal.aborted && caller.current();
function grant(n: ArtifactNode, caller: ArtRequester, cap: string): boolean | Promise<boolean> {
  const { revision, signal } = caller;
  if (!requesterCurrent(caller) || revisionOf(n) !== revision || !declared(n, cap)) return false;
  const prior = decision(n, revision, cap);
  if (prior) return prior === 'granted';
  const generation = sources.get(n)!.generation;
  let g = GRANT_Q.find(g => g.n === n && g.generation === generation && g.revision === revision && g.cap === cap);
  if (!g) { g = { n, generation, revision, cap, waiters: new Set() }; GRANT_Q.push(g); }
  const entry = g, { promise, resolve } = Promise.withResolvers<boolean>();
  const abort = () => {
    waiter.finish(false);
    if (!entry.waiters.size) {
      const i = GRANT_Q.indexOf(entry);
      if (i !== -1) GRANT_Q.splice(i, 1);
      if (i === 0) showGrant();
    }
  };
  const waiter = { caller, finish(allow: boolean) {
    entry.waiters.delete(waiter); signal.removeEventListener('abort', abort); resolve(allow);
  } };
  entry.waiters.add(waiter); signal.addEventListener('abort', abort, { once: true });
  if (entry === GRANT_Q[0] && entry !== shownGrant) showGrant();
  return promise;
}
function showGrant(): void {
  let g: ArtGrant | undefined;
  while ((g = GRANT_Q[0])) {
    for (const w of g.waiters) if (!requesterCurrent(w.caller)) w.finish(false);
    const valid = g.waiters.size > 0 && grantCurrent(g), prior = decision(g.n, g.revision, g.cap);
    if (valid && !prior) break;
    GRANT_Q.shift();
    for (const w of g.waiters) w.finish(valid && prior === 'granted');
  }
  if (shownGrant === g) return;
  shownGrant = g;
  const box = document.querySelector<HTMLDialogElement>('#grant')!;
  const review = document.querySelector<HTMLButtonElement>('#grant-review')!;
  box.onclose = box.oncancel = null; box.close();
  review.disabled = !g; review.onclick = null;
  $('#grant-allow')!.onclick = $('#grant-deny')!.onclick = null;
  if (!g) return;
  const front = g;
  const valid = () => {
    if (GRANT_Q[0] !== front || !grantCurrent(front)) return false;
    for (const w of front.waiters) if (requesterCurrent(w.caller)) return true;
    return false;
  };
  const finish = (allow: boolean) => {
    if (GRANT_Q[0] !== front) return;
    const applies = valid(), prior = decision(front.n, front.revision, front.cap);
    GRANT_Q.shift();
    const allowed = applies && (prior ? prior === 'granted' : decide(front.n, front.revision, front.cap, allow) && allow);
    for (const w of front.waiters) w.finish(allowed && requesterCurrent(w.caller));
    showGrant();
  };
  // Only a press in the host toolbar opens consent. New requests never take focus,
  // replace an open question, or automatically open the next one.
  review.onclick = event => {
    if (!event.isTrusted) return;
    if (!valid() || decision(front.n, front.revision, front.cap)) { showGrant(); return; }
    $('#grant-name', box)!.textContent = visibleControls(front.n.name);
    $('#grant-id', box)!.textContent = visibleControls(front.n.id);
    $('#grant-revision', box)!.textContent = visibleControls(front.revision);
    $('#grant-action', box)!.textContent = CAP_TEXT[front.cap];
    box.oncancel = e => { e.preventDefault(); finish(false); };
    box.onclose = () => { if (!box.open) finish(false); };
    $('#grant-allow', box)!.onclick = e => { if (e.isTrusted) finish(true); };
    $('#grant-deny', box)!.onclick = () => finish(false);
    box.showModal();
  };
}
async function hostPermissions(n: ArtifactNode, caller: ArtRequester, method: string, args: ArtPermArgs) {
  if (method === 'state') {
    const cap = canonicalCap(args.name), revision = caller.revision;
    return revisionOf(n) === revision && declared(n, cap) ? decision(n, revision, cap) || 'prompt' : 'denied';
  }
  if (method === 'manage') throw { code: 'host_only', message: 'Manage permissions from the artifact’s host controls' };
  const out: Record<string, 'granted' | 'denied'> = Object.create(null);
  for (const name of args.names!) {
    if (caller.signal.aborted) break;
    out[name] = await grant(n, caller, canonicalCap(name)) ? 'granted' : 'denied';
  }
  return out;
}
export function artifactPermissions(n: ArtifactNode, event: MouseEvent) {
  event.stopPropagation();
  if (!event.isTrusted) return;
  const box = $<HTMLDialogElement>('#artifact-permissions')!;
  if (box.open) return;
  const revision = revisionOf(n);
  if (!revision) return toast('Wait for the artifact revision to finish loading.');
  const source = sources.get(n)!, generation = source.generation, scope = boardScope;
  $('#artifact-permission-name', box)!.textContent = visibleControls(n.name);
  $('#artifact-permission-id', box)!.textContent = visibleControls(n.id);
  $('#artifact-permission-revision', box)!.textContent = visibleControls(revision);
  const list = $('#artifact-permission-list', box)!;
  list.replaceChildren();
  for (const cap of CAPS_ALL) {
    if (cap === 'permissions' || !declared(n, cap)) continue;
    const version = decisionVersion(n, revision, cap), allow = version !== 'granted';
    const status = version === 'unavailable' ? 'Unavailable' : version === 'granted' ? 'Granted' : version ? 'Denied' : 'Not decided';
    const text = el('div');
    text.append(el('strong', null, CAP_TEXT[cap]), el('div', 'muted', status));
    const button = el('button', 'tb', `${allow ? 'Allow' : 'Revoke'} ${cap}`);
    button.type = 'button'; button.disabled = version === 'unavailable';
    button.onclick = e => {
      if (!e.isTrusted || !box.matches(':modal')) return;
      box.close();
      // The control represents a particular action as displayed, never a toggle
      // that could reverse a decision made in another tab while this was open.
      if (sources.get(n) !== source || source.generation !== generation || revisionOf(n) !== revision || !declared(n, cap) ||
          boardScope !== scope || decisionVersion(n, revision, cap) !== version) {
        return toast('The artifact or its permission decision changed. Reopen Permissions to review it.');
      }
      if (!decide(n, revision, cap, allow, version)) return toast('Could not save this device’s permission decision');
      showGrant(); toast(`Artifact ${visibleControls(n.id)}: ${cap} ${allow ? 'granted' : 'revoked'}`);
    };
    const row = el('li');
    row.append(text, button); list.append(row);
  }
  $('#artifact-permission-empty', box)!.hidden = !!list.childElementCount;
  box.onclose = () => { if (!box.open) list.replaceChildren(); };
  (event.currentTarget as HTMLButtonElement).focus({ preventScroll: true });
  box.showModal();
}
// db: slash paths; even segments are documents. The host evaluates queries and pushes snapshots to watchers
// after each write. wb-web persists the documents in its per-artifact store.
// A query of the page's db: filters, an order and a limit.
interface ArtDbQuery {
  where?: [string, string, any][];   // any: a value the page compares fields with (==, <, in ...)
  orderBy?: [string, string] | null; limit?: number | null;
}
// A live watch of one document or one query.
interface ArtDbWatch {
  kind: 'doc' | 'query'; path: string; q: ArtDbQuery | undefined;
  authorized: () => boolean; push: (event: string, data: unknown) => void; fail: () => void;
}
const DB_WATCH = new WeakMap<ArtifactNode, Set<ArtDbWatch>>();
interface ArtDbOwner { board: Board; scope: string; store: ArtifactNode['db'] }
interface ArtDbEdit extends ArtDbOwner { pending: boolean; writing: boolean }
// A local edit makes even an empty store authoritative. Only the same node and
// store on the same board may resume work after a remount.
const DB_EDITS = new WeakMap<ArtifactNode, ArtDbEdit>();
const dbOwns = (n: ArtifactNode, d: ArtDbOwner) => S === d.board && boardScope === d.scope && n.db === d.store;
const dbMounted = (n: ArtifactNode, s = sources.get(n)) => !!s && S?.nodes[n.id] === n && live[n.id] === s.card;
function dbSuspend(n: ArtifactNode) {
  clearTimeout(n._dbT); n._dbT = undefined; SAVE.dbQueue.delete(n);
}
function dbEdit(n: ArtifactNode) {
  const d = DB_EDITS.get(n);
  if (!d || dbOwns(n, d)) return d;
  dbSuspend(n); n._dbErr = 0; DB_EDITS.delete(n);
}
function dbSchedule(n: ArtifactNode, d: ArtDbEdit, delay = 400) {
  clearTimeout(n._dbT);
  n._dbT = setTimeout(() => { n._dbT = undefined; void dbPut(n, d); }, delay);
}
function dbResume(n: ArtifactNode) {
  const d = dbEdit(n);
  if (!d) dbLoad(n);
  else if (d.pending) dbSchedule(n, d);
}
function dbSave(n: ArtifactNode) {
  dirty();
  let d = dbEdit(n);
  if (!d) {
    sources.get(n)?.dbRead?.abort();
    d = { board: S, scope: boardScope, store: n.db, pending: false, writing: false };
    DB_EDITS.set(n, d);
  }
  d.pending = true; dbSchedule(n, d);
}
async function dbPut(n: ArtifactNode, d: ArtDbEdit) {
  const current = () => dbOwns(n, d) && DB_EDITS.get(n) === d && dbMounted(n);
  if (!d.pending || d.writing || !current()) return;
  if (SAVE.paused) { SAVE.dbQueue.add(n); return; }
  dbSuspend(n); d.pending = false; d.writing = true;
  try {
    const r = await artifactFetch(n, 'db', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(d.store) });
    if (r.status === 401) {
      d.pending = true;
      if (current()) { SAVE.dbQueue.add(n); netSet('signed_out'); }
    } else {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      if (current()) { n._dbErr = 0; if (!SAVE.err) barClear('save'); }
    }
  } catch (e) {
    d.pending = true;
    if (current()) {
      bar('save', 'Data for ' + n.name + ' not saved: ' + e.message + '. Retrying…');
      dbSchedule(n, d, backoff(n._dbErr = (n._dbErr || 0) + 1)); netKick();
    }
  } finally {
    d.writing = false;
    // A newer edit may have become due while the previous snapshot was in flight.
    if (d.pending && current() && n._dbT === undefined && !SAVE.dbQueue.has(n)) dbSchedule(n, d);
  }
}
// The db wb-web holds, for a node whose board copy has none (a board saved before it, or restored from a backup).
export function dbLoad(n: ArtifactNode) {
  const s = sources.get(n);
  if (!s || !dbMounted(n, s) || dbEdit(n) || Object.keys(n.db.docs).length) return;
  const owner = { board: S, scope: boardScope, store: n.db };
  s.dbRead?.abort();
  const read = s.dbRead = new AbortController();
  artifactFetch(n, 'db', { cache: 'no-store', signal: read.signal }).then(r => r.ok ? r.json() : null).then(j => {
    if (read.signal.aborted || sources.get(n) !== s || !dbOwns(n, owner) || !dbMounted(n, s) || !j?.docs) return;
    const paths = Object.keys(j.docs);
    if (!paths.length) return;
    n.db = { docs: j.docs }; dirty(); for (const p of paths) dbNotify(n, p);
  }).catch(() => {}).finally(() => { if (s.dbRead === read) s.dbRead = undefined; });
}
export function dbFlush() {
  if (SAVE.paused) return;
  for (const n of SAVE.dbQueue) {
    SAVE.dbQueue.delete(n);
    const d = dbEdit(n); if (d) void dbPut(n, d);
  }
}
const dbOwn = (d: unknown, k: string): unknown => d != null && Object.hasOwn(d as object, k) ? (d as Record<string, unknown>)[k] : undefined;
const dbGetField = (d: unknown, f: string): any => f.split('.').reduce(dbOwn, d);   // any: a field of a document the page wrote, compared with < and >
function dbQuery(n: ArtifactNode, path: string, q: ArtDbQuery | undefined) {
  const prefix = path.replace(/\/+$/, '') + '/';
  let rows = Object.entries(n.db.docs).filter(([p]) => p.startsWith(prefix) && !p.slice(prefix.length).includes('/')).map(([p, data]) => ({ path: p, data }));
  for (const [f, op, v] of q?.where || []) rows = rows.filter(r => { const x = dbGetField(r.data, f); return op === '==' ? x === v : op === '!=' ? x !== v : op === '<' ? x < v : op === '<=' ? x <= v : op === '>' ? x > v : op === '>=' ? x >= v : op === 'in' ? (v || []).includes(x) : op === 'array-contains' ? Array.isArray(x) && x.includes(v) : true; });
  if (q?.orderBy) { const [f, dir] = q.orderBy; rows.sort((a, b) => { const x = dbGetField(a.data, f), y = dbGetField(b.data, f); return (x < y ? -1 : x > y ? 1 : 0) * (dir === 'desc' ? -1 : 1); }); }
  if (q?.limit) rows = rows.slice(0, q.limit);
  return rows;
}
function dbSnapshot(n: ArtifactNode, w: ArtDbWatch) {
  if (!w.authorized()) return;
  try {
    if (w.kind === 'doc') w.push('doc', { path: w.path, data: dbOwn(n.db.docs, w.path) ?? null });
    else w.push('query', { docs: dbQuery(n, w.path, w.q) });
  } catch { w.fail(); }
}
function dbNotify(n: ArtifactNode, path: string) {
  for (const w of DB_WATCH.get(n) || []) {
    if (w.kind === 'doc' ? w.path === path : path.startsWith(w.path + '/')) dbSnapshot(n, w);
  }
}
// The arguments of a db call.
interface ArtDbArgs { path?: string; data?: unknown; q?: ArtDbQuery }
const DB_PATH_ERROR: ArtCallError = { code: 'invalid_path', message: 'A document path needs an even number of nonempty segments within the path limit' };
const DB_DATA_ERROR: ArtCallError = { code: 'invalid_request', message: 'A document must be a plain JSON object within its size and nesting limits' };

// Check the stateless bounds before the request can wait for permission.
function dbWriteError(method: string, args: unknown): ArtCallError | undefined {
  if (method !== 'set' && method !== 'update' && method !== 'delete') return;
  const a = args as ArtDbArgs | null;
  if (dbWritePath(a?.path) === null) return DB_PATH_ERROR;
  if (method !== 'delete' && (!dbDocument(a?.data) || dbJsonSize(a.data) < 0)) return DB_DATA_ERROR;
}
function dbCall(n: ArtifactNode, m: Extract<ArtPageMsg, { t: 'call' }>, ok: (value: unknown) => void, err: (error: ArtCallError) => void) {
  const a = (m.args || {}) as ArtDbArgs, docs = n.db.docs;
  if (m.method === 'set' || m.method === 'update' || m.method === 'delete') {
    const path = dbWritePath(a.path);
    if (path === null) return err(DB_PATH_ERROR);
    if (m.method === 'delete') delete docs[path];
    else {
      const { data } = a;
      if (!dbDocument(data)) return err(DB_DATA_ERROR);
      let prior: Record<string, unknown> | undefined;
      if (m.method === 'update') {
        if (!Object.hasOwn(docs, path)) return err({ code: 'not_found', message: 'no document at ' + path });
        const old = docs[path];
        if (!dbDocument(old)) return err(DB_DATA_ERROR);
        prior = old;
      }
      const size = prior ? dbJsonSize(prior, data) : dbJsonSize(data);
      if (size < 0) return err(DB_DATA_ERROR);
      if (!dbFits(docs, path, size)) return err({ code: 'invalid_request', message: 'The artifact database is full' });
      // The port already cloned data into the host. A merge replaces the old value only after every check.
      docs[path] = prior ? { ...prior, ...data } : data;
    }
    dbSave(n); dbNotify(n, path); return ok(null);
  }
  const path = String(a.path || '').replace(/^\/+|\/+$/g, '');
  if (m.method === 'get') return ok(dbOwn(docs, path) ?? null);
  if (m.method === 'query') return ok(dbQuery(n, path, a.q));
  err({ code: 'invalid_request', message: 'unknown db method ' + m.method });
}
const ART_TEMPLATE = `<title>Hello Workbench</title>
<style>
:root{--bg:#fff;--fg:#000;--accent:#0031a9}
@media (prefers-color-scheme:dark){:root:not([data-theme="light"]){--bg:#000;--fg:#fff;--accent:#2fafff}}
:root[data-theme="dark"]{--bg:#000;--fg:#fff;--accent:#2fafff}
body{background:var(--bg);color:var(--fg);font-family:system-ui;padding:16px}
button{font:inherit;padding:6px 10px}
#out{white-space:pre-wrap;margin-top:12px}
</style>
<h1>Hello from an artifact</h1>
<p>This page runs in a sandboxed frame. It can only reach the outside through <code>wb.use()</code>.</p>
<button id="ask">Ask the model for a haiku</button> <button id="count">Count (db)</button>
<div id="out"></div>
<script>
const out = document.getElementById('out');
document.getElementById('ask').onclick = async () => {
  const sample = await wb.use('sample');
  if (!sample) { out.textContent = 'sample is not served here'; return; }
  out.textContent = '…';
  try { await sample('Write a haiku about a workbench.', { modelTier: 'quick', onText: ({ text }) => { out.textContent = text; } }); }
  catch (e) { out.textContent = 'failed: ' + e.code; }
};
document.getElementById('count').onclick = async () => {
  const db = await wb.use('db'); if (!db) { out.textContent = 'db is not served here'; return; }
  const ref = db.doc('data/counter'); const snap = await ref.get(); const n = (snap.data()?.n || 0) + 1;
  await ref.set({ n }); out.textContent = 'count = ' + n + ' (kept in this workspace)';
};
<\/script>`;
export async function newArtifact(name: string, html?: string, capabilities?: Record<string, object>): Promise<ArtifactNode> {
  if (VIEW !== 'canvas') setView('canvas');
  const c = viewCenterWorld(), w = 640, h = 480;
  const n = addNode({ kind: 'artifact', name: clean(name || 'artifact'), ...freeSpot(c.x - w / 2, c.y - h / 2, w, h), w, h, html: html ?? ART_TEMPLATE, capabilities: capabilities || { ...DEFAULT_CAPS }, db: { docs: {} } }) as ArtifactNode;
  const s = sources.get(n)!; let pending;
  do { pending = s.ready; await pending; } while (pending !== s.ready);
  checkNode(n);
  if (!n.head) toast('Publish failed: ' + live[n.id].notice!.textContent);
  jumpNode(n); return n;
}
export function artifactSourcePage(n: ArtifactNode) {
  const name = n.name + '.html';
  let p = findPage(name);
  artSource(n).then(async src => {
    const refused = () => toast(`${p!.name} takes no edit now, so the artifact's HTML was not written into it`);
    if (!p) { p = openPage(name, n, true) as PageNode; p.artifactOf = n.id; if (!(await pageSetText(p, src))) return refused(); }
    else {
      let t: string; try { t = await pageTextFull(p); } catch (e) { return toast(`${p.name}: ${(e as Error).message}`); }   // a closed replica's snapshot is not the page
      if (t === '' && !(await pageSetText(p, src))) return refused();
    }
    p.artifactOf = n.id; if (!S.edges.some(e => e.from === n.id && e.to === p!.id)) { S.edges.push({ id: uid('e'), from: n.id, to: p.id, type: 'ref' }); renderLinks(); }
    jumpNode(p); dirty(); toast('Edit the HTML here, then run "Artifact: publish from this page".');
  });
}
async function publishFromPage(p: PageNode) {
  const linked = p.artifactOf && S.nodes[p.artifactOf];
  const n = linked && linked.kind === 'artifact' ? linked
    : nodeList().find((node): node is ArtifactNode => node.kind === 'artifact' && node.name + '.html' === p.name);
  if (!n || n.block) return toast('This page is not the source of a publishable artifact.');
  const source = sources.get(n);
  if (!source) return toast('The artifact is not mounted.');
  const board = S, scope = boardScope, head = n.head, generation = source.generation;
  const { name, id } = n, { name: pageName, artifactOf } = p;
  const online = () => {
    if (NET.state !== 'up') throw new Error('Workbench is not online. Retry publication when connected.');
  };
  const ctl = new AbortController();
  try {
    // A loopback-only browser can report offline while its Workbench server is reachable.
    if (!navigator.onLine || NET.state !== 'up') await netKick();
    online();
    const text = await pageTextFull(p);
    // Capture the source buffer actually read. An initial page migration can finish
    // during the connectivity probe; the destination still has to match its original head.
    const file = p.buf, buf = file ? frBufOf(p) : null, version = buf?.ver;
    const check = () => {
      online();
      if (S !== board || boardScope !== scope || S.nodes[p.id] !== p || p.name !== pageName || p.buf !== file ||
          p.artifactOf !== artifactOf || sources.get(n) !== source || source.generation !== generation || source.publishing ||
          S.nodes[id] !== n || n.name !== name || n.head !== head ||
          (file ? !buf || frBufOf(p) !== buf || buf.ver !== version || buf.text !== text : (p.text || '') !== text)) {
        throw new Error('The source page or artifact changed. Run “Artifact: publish from this page” again.');
      }
    };
    check();
    const base = head ? await readArtVersion(n, head, ctl.signal) : undefined;
    check();
    const approved = await approveArtifactPins(text, base?.files, base?.dependencies, name, id, check, ctl.signal);
    if (!approved) return;
    check();
    const { html, dependencies } = approved;
    const input = base?.files ? { files: { 'index.html': html } } : { html };
    const r = await writeArtifact(n, input, head, dependencies, undefined, ctl.signal);
    toast(`${n.name}: version ${r.version.slice(0, 8)} published`);
    updateTitle(n);
    await artMount(n, live[id]);
  } catch (e) { toast('Publish failed: ' + (e?.message || e)); }
  finally { ctl.abort(); }
}
export async function artifactVersions(n: ArtifactNode) {
  const list = (n.versions || []).slice().reverse();
  if (!list.length) return toast('No versions yet.');
  openPicker(`${n.name}: versions (head ${String(n.head).slice(0, 8)})`, list.map(v => ({
    l: `${v.sha === n.head ? '● ' : '○ '}${v.sha.slice(0, 8)} · ${v.at.replace('T', ' ')}`,
    run: async () => {
      const head = n.head, source = sources.get(n), generation = source?.generation;
      if (!head || v.sha === head) return;
      const ctl = new AbortController();
      try {
        const old = await readArtVersion(n, v.sha, ctl.signal);
        const dependencies = await admitArtifactPublication(inspectArtifactHtml(old.html, old.files),
          ctl.signal, { stored: old.dependencies, allowFetch: old.dependencies === undefined });
        let input: ArtPublishInput = { html: old.html };
        if (old.files) {
          const current = await readArtVersion(n, head, ctl.signal);
          const files: NonNullable<ArtPublishInput['files']> = Object.create(null);
          if (current.files) for (const path of Object.keys(current.files)) if (!Object.hasOwn(old.files, path)) files[path] = null;
          if (!current.files && !Object.hasOwn(old.files, 'index.html')) files['index.html'] = null;
          for (const [path, { text }] of Object.entries(old.files)) files[path] = text;
          input = { files };
        }
        checkNode(n, ctl.signal);
        if (!source || sources.get(n) !== source || source.generation !== generation || source.publishing || n.head !== head) throw new Error(ARTIFACT_CONFLICT);
        await writeArtifact(n, input, head, dependencies, undefined, ctl.signal);
        artMount(n, live[n.id]); toast(`Rolled ${n.name} to ${v.sha.slice(0, 8)} (as a new version)`);
      } catch (error) { toast('Publish failed: ' + (error?.message || error)); }
      finally { ctl.abort(); }
    },
  })));
}

// ------------------------------------------------------------------ block cards: ```html fences in a page as live cards
// A fenced html block in a page can be torn out onto the canvas. The card is an artifact node bound to the block by
// {page, id}: it keeps no source of its own, shows the block in an opaque-origin srcdoc frame and reloads when the block
// changes. The info string carries the attributes, as Pandoc reads them: ```html {#chart card=520x430}. Step H0 of the
// hypernotes plan (docs/HYPERNOTES.md); nothing in a block runs outside its frame.
/* The attributes of an html fence's info string: ```html {#id card=WxH}. */
interface HtmlBlockAttrs { id?: string; card?: string; [k: string]: string | undefined }
/* An html fence of a page (htmlBlocks). */
export interface HtmlBlock { id: string | null; attrs: HtmlBlockAttrs; from: number; head: number; to: number; code: string }
function blockAttrs(s: string | null | undefined): HtmlBlockAttrs {
  const a: HtmlBlockAttrs = {};
  for (const t of String(s || '').trim().split(/\s+/)) { if (t[0] === '#') a.id = t.slice(1); else { const i = t.indexOf('='); if (i > 0) a[t.slice(0, i)] = t.slice(i + 1); } }
  return a;
}
// The html fences of TEXT: {id, attrs, from (fence line start), head (fence line end), to (block end), code}.
export function htmlBlocks(text: string): HtmlBlock[] {
  const out: HtmlBlock[] = [];
  if (!/^ {0,3}(`{3,}|~{3,})[ \t]*html\b/mi.test(text)) return out;
  let pos = 0, open: { fence: string; lang: string; attrs: string | undefined; from: number; head: number } | null = null;
  const done = (to: number, code: string) => { if (open!.lang === 'html') { const attrs = blockAttrs(open!.attrs); out.push({ id: attrs.id || null, attrs, from: open!.from, head: open!.head, to, code }); } open = null; };
  for (const line of text.split('\n')) {
    const end = pos + line.length;
    if (!open) {
      const m = line.match(/^ {0,3}(`{3,}|~{3,})[ \t]*([^\s{`~]*)[ \t]*(?:\{([^}\n]*)\})?/);
      if (m) open = { fence: m[1], lang: m[2].toLowerCase(), attrs: m[3], from: pos, head: end };
    } else {
      const c = line.match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/);
      if (c && c[1][0] === open.fence[0] && c[1].length >= open.fence.length) done(end, text.slice(open.head + 1, pos).replace(/\n$/, ''));
    }
    pos = end + 1;
  }
  if (open) done(text.length, text.slice(open.head + 1));   // an unclosed fence runs to the end, as in CommonMark
  return out;
}
function blockOf(n: ArtifactNode): HtmlBlock | null {
  const p = S.nodes[n.block?.page!];
  return p?.kind === 'buffer' ? htmlBlocks(pageText(p)).find(b => b.id === n.block!.id) || null : null;
}
function blockMissing(n: ArtifactNode): string {
  const p = S.nodes[n.block!.page];
  return p ? `${p.name} has no html block #${n.block!.id} now. Put it back, or close this card.` : 'The page this card came from is gone.';
}
export function jumpBlock(n: ArtifactNode) {
  const p = S.nodes[n.block?.page!] as PageNode | undefined, b = p && blockOf(n);
  if (!b) return toast(blockMissing(n));
  jumpBuffer(p!, Math.min(b.head + 1, b.to));
}
// Tear the html block at POS of page P out as a card. A block without an id gets one in its info string first, so
// the card's address survives edits around it.
export function tearOutBlock(p: PageNode, pos: number): ArtifactNode | null {
  const st = pageState(p); if (!st) { toast('Open the page first.'); return null; }   // the replica's text, or a read-only page's
  const text = st.doc.toString(), blocks = htmlBlocks(text), b = blocks.find(b => pos >= b.from && pos <= b.to);
  if (!b) { toast('Put the cursor in a ```html block first.'); return null; }
  let id = b.id;
  if (!id) {
    const ids = new Set(blocks.map(x => x.id)); let k = 1; while (ids.has('block' + k)) k++; id = 'block' + k;
    const br = text.slice(b.from, b.head).indexOf('{');
    const at = br >= 0 ? b.from + br + 1 : b.head;
    if (!pageEdit(p, at, at, br >= 0 ? '#' + id + ' ' : ' {#' + id + '}')) { toast('The page cannot be edited now.'); return null; }
  }
  return newBlockCard(p, id, b.attrs.card);
}
function newBlockCard(p: PageNode, id: string, size?: string): ArtifactNode {
  if (VIEW !== 'canvas') setView('canvas');
  const m = /^(\d+)x(\d+)$/.exec(size || ''), w = clamp(m ? +m[1] : 480, 200, 1600), h = clamp(m ? +m[2] : 360, 120, 1200);
  const k = nodeList().filter(x => (x as ArtifactNode).block?.page === p.id).length;
  const n = addNode({ kind: 'artifact', name: clean(p.name + '-' + id), ...freeSpot(p.x + p.w + 60, p.y + k * 40, w, h), w, h, block: { page: p.id, id }, capabilities: { sample: { images: true }, db: {} }, db: { docs: {} } }) as ArtifactNode;
  S.edges.push({ id: uid('e'), from: p.id, to: n.id, type: 'ref' }); renderLinks(); dirty();
  jumpNode(n); return n;
}
// Every block card (of page PID, or of any page) whose block changed or vanished reloads.
export function refreshBlockCards(pid?: string) {
  for (const [n, s] of sources) {
    if (n.block && (!pid || n.block.page === pid) && (s.load?.signal.aborted || blockOf(n)?.code !== s.card.blockCode)) artMount(n, s.card);
  }
}
// An edit withdraws authority immediately; only the expensive presentation refresh waits.
const BLOCK_T = new Map<string, ReturnType<typeof setTimeout>>();
export function blockCardsChanged(p: BoardNode) {
  let refresh = false;
  for (const [n, s] of sources) if (n.block?.page === p.id) {
    if (!s.load?.signal.aborted && blockOf(n)?.code !== s.card.blockCode) invalidateSource(n, s);
    if (s.load?.signal.aborted) refresh = true;
  }
  if (!refresh) return;
  clearTimeout(BLOCK_T.get(p.id));
  BLOCK_T.set(p.id, setTimeout(() => { BLOCK_T.delete(p.id); refreshBlockCards(p.id); }, 400));
}

export function registerArtifact(): void {
  window.addEventListener('storage', decisionsChanged);
  // The host side of the bridge: one listener; the frame introduces itself with a port.
  window.addEventListener('message', ev => {
    if (ev.data?.wb !== 'hello' || !ev.ports[0]) return;
    const p = HOSTS.get(ev.source), port = ev.ports[0];
    if (ev.origin !== 'null' || !p?.revision || p.L.port || p.content?.contentWindow !== ev.source || S.nodes[p.n.id] !== p.n) { port.close(); return; }
    const { n, L } = p; L.port = port; L.hello = true; L.notice!.hidden = true; clearTimeout(L.helloT);
    connections.set(port, { live: new Map(), life: new AbortController(), revision: p.revision, calls: 0, watches: 0 });
    const served = [...new Set([...CAPS_ALL.filter(c => declared(n, c)), 'permissions'])];
    if (served.includes('artifact')) served.push('self');
    port.onmessage = e => hostCall(p, port, e.data);
    port.postMessage({ t: 'hello', contract: '0.2.75', served, keys: { leader: leaderKeyName() }, canvasTouch: L === live[n.id] });
    activity(n.id);
  });
  AGENT_TOOLS.push(
    { name: 'publish_artifact', description: 'Publish an HTML fragment with a title to an artifact. Identify an update by id, or by a unique name. New content requires new permission decisions. Set asView to show the result full-size.',
      inputSchema: { type: 'object', properties: { id: { type: 'string' }, name: { type: 'string' }, html: { type: 'string' }, capabilities: { type: 'object', description: 'e.g. {"sample":{"images":true},"db":{}}; <meta name="wb-capabilities" content="sample db"> in the HTML takes precedence' }, asView: { type: 'boolean' } }, required: ['html'] },
      run: async ({ id, name, html, capabilities, asView }: { id?: string; name?: string; html: string; capabilities?: Record<string, object>; asView?: boolean }) => {
        let ex: ArtifactNode | undefined;
        if (id !== undefined) {
          const n = Object.hasOwn(S.nodes, id) && S.nodes[id];
          if (!n || n.kind !== 'artifact') throw new Error('Unknown artifact id');
          ex = n;
        } else {
          if (!name?.trim()) throw new Error('Publish needs an artifact id or name');
          const key = name.toLowerCase();
          for (const n of nodeList()) if (n.kind === 'artifact' && n.name.toLowerCase() === key) {
            if (ex) throw new Error('Ambiguous artifact name; publish by id');
            ex = n;
          }
        }
        if (ex?.block) throw new Error(`${pathOf(ex.id)} shows a block of a page; edit the block with write_page instead`);
        const n = ex || await newArtifact(str(name), str(html), capabilities);
        if (ex) { await artPublish(n, { html: str(html) }, capabilities); artMount(n, live[n.id]); pulse(n.id); }
        if (!n.head) throw new Error(live[n.id].notice!.textContent || 'Publish failed');
        if (asView === true) await openView('artifact', { kind: 'artifact', id: n.id });
        return (ex ? `${pathOf(n.id)} now at version ${n.head.slice(0, 8)}` : `created artifact ${pathOf(n.id)}`) + (asView === true ? ' (opened as view)' : '');
      } },
    { name: 'read_artifact', description: 'Read the HTML source of an artifact node by path.',
      inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
      run: async ({ path }: { path: string }) => { const n = findNode(path); if (!n || n.kind !== 'artifact') throw new Error('no artifact at ' + path); return (await artSource(n)).slice(0, 60000); } },
  );
  viewCommands.register('wb-artifact-new', 'New artifact (hello page)', async () => {
    await newArtifact('artifact' + (nodeList().filter(n => n.kind === 'artifact').length + 1));
  });
  viewCommands.register('wb-artifact-new-from-file', 'New artifact from a file… (any agent writes the HTML, the node reloads)',
    () => askName('HTML file path', INFO?.notes ? INFO.notes + '/' : '~/', f => newArtifactFromFile(f)));
  viewCommands.register('wb-artifact-new-from-html', 'New artifact from HTML…', () => askName('Artifact name', '', async name => {
    const n = await newArtifact(name, '<title>' + name + '</title>\n<h1>' + name + '</h1>');
    artifactSourcePage(n);
  }));
  viewCommands.register('wb-artifact-paste', 'Artifact: paste HTML from the clipboard as a new artifact', async () => {
    if (clipboardHeld()) return;
    try {
      const t = await navigator.clipboard.readText();
      if (clipboardHeld()) return;
      if (!t.trim()) return toast('Clipboard is empty.');
      askName('Artifact name', 'pasted', name => newArtifact(name, t));
    } catch { toast('Clipboard read is not allowed here. Use "New artifact from HTML…" and paste into the page.'); }
  });
  const arg = { optional: 'string' } as const;
  const register = (name: `wb-artifact-${string}`, title: string, act: (n: ArtifactNode) => void | Promise<void>, when = (_n: ArtifactNode) => true) =>
    viewCommands.register(name, title, (id?: string) => {
      const n = S.nodes[(id ?? activeId)!];
      if (n?.kind === 'artifact' && when(n)) return act(n);
    }, arg, () => { const n = S.nodes[activeId!]; return n?.kind === 'artifact' && when(n); });
  register('wb-artifact-reload', 'Artifact: reload', n => artMount(n, live[n.id]));
  register('wb-artifact-open', 'Artifact: open as a view', async n => { await openView('artifact', { kind: 'artifact', id: n.id }); });
  register('wb-artifact-edit-source', 'Artifact: edit the source page', artifactSourcePage, n => !n.block);
  register('wb-artifact-versions', 'Artifact: versions…', artifactVersions, n => !n.block);
  register('wb-artifact-jump-block', 'Artifact: jump to its html block', jumpBlock, n => !!n.block);
  viewCommands.register('wb-artifact-publish', 'Artifact: publish from this page', (id?: string) => {
    const n = S.nodes[(id ?? activeId)!];
    if (n?.kind === 'buffer' && /\.html$/.test(n.name)) return publishFromPage(n);
  }, arg, () => { const n = S.nodes[activeId!]; return n?.kind === 'buffer' && /\.html$/.test(n.name); });
  AGENT_TOOLS.push(
    { name: 'tear_out_block', description: 'Put a ```html block of a page on the canvas as a live card. The card shows the block in a sandboxed frame (window.wb.use offers sample and db) and reloads whenever the block changes, so edit the block with write_page to change the card. block is the id from the info string (```html {#chart}) or the 1-based position among the page\'s html blocks; a block without an id gets one.',
      inputSchema: { type: 'object', properties: { page: { type: 'string', description: 'page path' }, block: { type: 'string' } }, required: ['page'] },
      run: async ({ page, block }: { page: string; block?: string }) => {
        const p = findNode(str(page)); if (!p || p.kind !== 'buffer') throw new Error('no page at ' + page);
        const blocks = htmlBlocks(pageText(p)), want = str(block || '1');
        const b = blocks.find(x => x.id === want) || (/^\d+$/.test(want) ? blocks[+want - 1] : null);
        if (!b) throw new Error(`${pathOf(p.id)} has no html block ${want} (it has ${blocks.length})`);
        const n = tearOutBlock(p, b.from); if (!n) throw new Error('could not tear out the block');
        return `created ${pathOf(n.id)}, showing ${pathOf(p.id)}#${n.block!.id}`;
      } },
  );
  viewCommands.register('wb-page-tear-out', 'Page: tear out the html block at the cursor as a card', (descriptor?: string) => {
    if (descriptor === undefined) {
      const n = S.nodes[activeId!];
      if (n?.kind === 'buffer') tearOutBlock(n, pagePoint(n));
      return;
    }
    if (descriptor.length > 4096) throw new Error('Invalid page and block offset');
    const pair: unknown = JSON.parse(descriptor);
    if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string' ||
        typeof pair[1] !== 'number' || !Number.isSafeInteger(pair[1]) || pair[1] < 0) {
      throw new Error('Expected [page ID, block offset]');
    }
    const n = S.nodes[pair[0]];
    if (n?.kind === 'buffer') tearOutBlock(n, pair[1]);
  }, arg, () => { const n = S.nodes[activeId!]; return n?.kind === 'buffer' && !!pageState(n); });
}
