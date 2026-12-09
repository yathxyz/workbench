import { backoff, bar, barClear, netKick, netSet } from '../board/connection';
import { dirty, SAVE, syncBuffers } from '../board/persistence';
import { INFO, SAMPLE_OFF } from '../board/rpc';
import { AGENT_TOOLS, findNode, getSample, pulse, str } from '../board/tools';
import { activity } from '../canvas/camera';
import { updateTitle } from '../canvas/cards';
import { renderLinks } from '../canvas/edges';
import { frameTouch, frameTouchDrop } from '../canvas/input';
import { addNode, jumpBuffer, jumpNode, viewCenterWorld } from '../canvas/nodes';
import { artFromFile, artWatch, newArtifactFromFile } from './pdf';
import { $, clamp, el, uid } from '../core/dom';
import { activeId, clean, FR, live, nodeList, pathOf, S } from '../core/state';
import { frBufOf, frUnlessDown, frWhenBuf } from '../pages/edwin';
import { findPage, freeSpot, openPage } from '../pages/links';
import { pageEdit, pagePoint, pageSetText, pageState, pageTextFull } from '../pages/text-doc';
import { LEADER, leaderKeyName, leaderOpen } from '../shell/actions';
import { toast } from '../shell/chrome';
import { askName, cmd, openPicker } from '../shell/palette';
import type { BoardView, ViewContext } from '../views/registry';
import { openFromArtifact, openView, pageText, resolveViewRequest, setView, VIEW } from '../views/switch';

// ------------------------------------------------------------------ artifacts: sandboxed HTML pages as nodes
// Artifact pages run in opaque sandboxed frames. The bridge exposes only the capabilities the user grants,
// routing model requests to the daemon.
const CAPS_ALL = ['sample', 'artifact', 'db', 'permissions', 'downloads', 'user', 'room', 'open'];
const CAP_TEXT: Record<string, string> = { sample: 'ask the language model', artifact: 'publish new versions of itself', db: 'keep a document store in this workspace', downloads: 'hand you files to save', user: 'know who is viewing', room: 'talk to other open copies of itself', open: 'open Workbench views on data' };
export const DEFAULT_CAPS: Record<string, object> = { sample: { images: true }, artifact: {}, db: {} };
let BRIDGE_SRC: string | null = null;
async function bridgeSrc(): Promise<string> {
  if (BRIDGE_SRC) return BRIDGE_SRC;
  try { BRIDGE_SRC = await (await fetch('bridge.js')).text(); } catch { BRIDGE_SRC = ''; }
  return BRIDGE_SRC;
}
const ART_SKELETON = '<style>:root{color-scheme:light;box-sizing:border-box}body{margin:0;padding:0;font:14px -apple-system,BlinkMacSystemFont,sans-serif;background:#fff;color:#000}img{max-width:100%}[hidden]:not([hidden=until-found i]){display:none!important}</style>';
function wrapFragment(fragment: string, bridge: string, theme?: string): string {
  const b = `<script>${bridge.replace(/<\/script/g, '<\\/script')}<\/script>`;
  // Standalone HTML files may omit <head>. Inject before their scripts in either form.
  const prelude = fragment.match(/^\s*<!doctype\b[^>]*>(?:\s*<html\b[^>]*>)?(?:\s*<head\b[^>]*>)?/i);
  if (prelude) return prelude[0] + b + fragment.slice(prelude[0].length);
  return `<!doctype html><html${theme ? ` data-theme="${theme}"` : ''}><head><meta charset=utf8><meta name=viewport content="width=device-width,initial-scale=1">${ART_SKELETON}${b}</head><body>\n${fragment}\n</body></html>`;
}
const artTheme = () => (S.theme === 'light' || S.theme === 'dark') ? S.theme : (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
interface ArtPane { n: ArtifactNode; L: LiveEntry; open: ViewContext['open']; window?: Window; revision?: string }
// One read of the source per node; each presentation gets its own opaque document and port.
interface ArtSource { card: LiveEntry; panes: Set<ArtPane>; stamp: string; doc: string | null; revision?: string; publishing: number; notice: string; load?: AbortController; ready?: Promise<void> }
const sources = new Map<ArtifactNode, ArtSource>();
export const HOSTS = new Map<MessageEventSource | null, ArtPane>();
const sourceStamp = (n: ArtifactNode) => JSON.stringify([n.head, n.file, n.fileMtime, n.block, n.capabilities]);
const declared = (n: ArtifactNode, cap: string) => CAPS_ALL.includes(cap) && Object.hasOwn(n.capabilities || {}, cap);
function setCaps(n: ArtifactNode, caps: ArtifactNode['capabilities']) {
  for (const cap of Object.keys(n.grants)) if (!declared(n, cap) || !Object.hasOwn(caps, cap)) delete n.grants[cap];
  n.capabilities = caps;
}
function checkNode(n: ArtifactNode, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (S.nodes[n.id] !== n) throw new Error('Artifact no longer exists');
}
function revisionOf(n: ArtifactNode): string | undefined {
  const s = sources.get(n);
  if (!s?.revision || s.publishing || S.nodes[n.id] !== n) return;
  return (n.block ? blockOf(n)?.code === s.card.blockCode : n.head === s.revision) ? s.revision : undefined;
}
function decision(n: ArtifactNode, revision: string | undefined, cap: string) {
  return revision && revision === n.grantRevision ? n.grants[cap] : undefined;
}
function authorized(n: ArtifactNode, revision: string | undefined, cap: string) {
  return !!revision && revision === revisionOf(n) && declared(n, cap) && decision(n, revision, cap) === 'granted';
}
function revokeCalls(n: ArtifactNode) {
  for (const p of sources.get(n)?.panes || []) {
    const port = p.L.port, conn = port && connections.get(port);
    if (!port || !conn) continue;
    for (const [id, call] of conn.live) if (!authorized(n, conn.revision, call.cap)) {
      conn.live.delete(id); call.cancel();
      port.postMessage({ t: 'err', id, error: { code: 'not_granted', message: 'Permission withdrawn' } });
    }
  }
}
function adoptRevision(n: ArtifactNode, revision: string | undefined) {
  if (revision && n.grantRevision === revision) return;
  if (!n.grantRevision && !Object.keys(n.grants).length) return;   // rendering alone is not a board edit
  n.grants = {}; delete n.grantRevision; dirty();
}
function decide(n: ArtifactNode, revision: string, cap: string, allow: boolean) {
  if (n.grantRevision !== revision) { n.grants = {}; n.grantRevision = revision; }
  n.grants[cap] = allow ? 'granted' : 'denied';
  if (!allow) revokeCalls(n);
  dirty();
}

// What a publish carries: a page, or files (index.html is the page; null or {delete} removes one).
interface ArtPublishInput { html?: string; files?: Record<string, string | { text?: string; delete?: boolean } | null> }
// What artPublish answers the page.
interface ArtPublished { version: string; changed: boolean; shas: Record<string, string> }
export async function artPublish(n: ArtifactNode, { html, files }: ArtPublishInput = {}, capabilities?: Record<string, object>, signal?: AbortSignal): Promise<ArtPublished> {
  checkNode(n, signal);
  const source = sources.get(n)!;
  source.publishing++;
  for (const { L } of source.panes) if (L.port) cancelGrants(L.port);
  try { return await putArtifact(n, { html, files }, capabilities, signal); }
  finally { source.publishing--; }
}
async function putArtifact(n: ArtifactNode, { html, files }: ArtPublishInput, capabilities?: Record<string, object>, signal?: AbortSignal): Promise<ArtPublished> {
  const r = await fetch(`/api/artifact/${n.id}`, { method: 'PUT', signal, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ html, files, capabilities, ifMatch: n.head ?? null }) });
  const j = await r.json();
  checkNode(n, signal);
  if (!r.ok) throw { code: j.error?.code || 'upstream_error', message: j.error?.code === 'conflict' ? 'another tab published a newer version; reload the card first' : j.error?.message || j.error || 'publish failed', head: j.error?.head };
  n.head = j.version; n.versions = j.meta.versions.slice(-30); n.url = j.url;
  adoptRevision(n, j.version);
  if (capabilities) setCaps(n, capabilities);
  delete n.html; dirty(); return { version: j.version, changed: true, shas: {} };
}
async function artSource(n: ArtifactNode, sha?: string): Promise<string> {
  if (n.block) return blockOf(n)?.code || '';
  const r = await fetch(`/api/artifact/${n.id}${sha ? '?v=' + sha : ''}`); const j = await r.json();
  const c = j.content; if (!c) return n.html || '';
  return c.kind === 'page' ? c.html : (c.files['index.html']?.text || '');   // the source, as the page wrote it
}
// The head the server holds, and its versions into the node: another tab or a `wb` publish may have moved it.
// null while the server holds none. A node's own head that the server never had is dropped, so its next publish
// (ifMatch null) is not refused.
export async function artHead(n: ArtifactNode, signal?: AbortSignal): Promise<string | null> {
  return (await readHead(n, signal))?.html ?? null;
}
type ArtContent = { html: string; revision: string };
async function readHead(n: ArtifactNode, signal?: AbortSignal): Promise<ArtContent | null> {
  const r = await fetch(`/api/artifact/${n.id}`, { cache: 'no-store', signal }); const j = await r.json();
  checkNode(n, signal);
  if (!r.ok) throw new Error(j.error || 'HTTP ' + r.status);
  const head = j.meta?.head ?? null;
  if (head !== (n.head ?? null)) { if (head) { n.head = head; n.versions = (j.meta.versions || []).slice(-30); } else delete n.head; dirty(); }
  adoptRevision(n, head ?? undefined);
  const caps = j.meta?.capabilities;   // a publish elsewhere may declare others; an empty map is a publish that named none
  if (head && caps && JSON.stringify(caps) !== JSON.stringify(n.capabilities)) { setCaps(n, caps); dirty(); }
  const c = j.content; if (!c || !head) return null;
  return { html: c.kind === 'page' ? c.html : artInline(c.files), revision: head };
}
// A files artifact in one srcdoc document: there is no origin to serve its other files from, so a quoted src or href
// naming one of them (relative, `./` allowed) becomes a data: URL of that file.
const ART_MIME: Record<string, string> = { js: 'text/javascript', mjs: 'text/javascript', css: 'text/css', svg: 'image/svg+xml', json: 'application/json', html: 'text/html', txt: 'text/plain' };
function artInline(files: Record<string, { text: string }>): string {
  const b64 = (t: string) => { const u = new TextEncoder().encode(t); let s = ''; for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000)); return btoa(s); };
  return (files['index.html']?.text ?? '').replace(/\b(src|href)=(["'])([^"']+)\2/gi, (m, attr: string, q: string, url: string) => {
    const p = url.replace(/^\.\//, ''), f = p !== 'index.html' && files[p]; if (!f) return m;
    return `${attr}=${q}data:${ART_MIME[p.split('.').pop()!.toLowerCase()] || 'text/plain'};base64,${b64(f.text)}${q}`;
  });
}
function closePane(p: ArtPane) {
  const { n, L } = p;
  clearTimeout(L.helloT);
  if (p.window) { HOSTS.delete(p.window); delete p.window; }
  if (L.port) {
    const port = L.port; L.port = null; port.onmessage = null; port.close();
    const calls = connections.get(port);
    if (calls) { calls.life.abort(); for (const c of calls.live.values()) c.cancel(); connections.delete(port); }
    cancelGrants(port);
    if (sources.get(n)?.card === L) frameTouchDrop(n.id);
  }
  (L.frame as HTMLIFrameElement | null)?.remove(); L.frame = null; L.hello = false;
}
function resetPane(p: ArtPane) {
  closePane(p);
  const { n, L } = p;
  const f = el('iframe', 'art-frame'); f.title = n.name; f.referrerPolicy = 'no-referrer';
  f.setAttribute('sandbox', 'allow-scripts allow-forms allow-pointer-lock allow-popups allow-modals');
  if (!L.notice) { L.notice = el('div', 'art-notice'); L.body!.append(L.notice); }
  L.notice.hidden = true; L.notice.textContent = '';
  L.frame = f; L.notice.before(f);
}
function fillPane(p: ArtPane, source: ArtSource) {
  const { L } = p, f = L.frame as HTMLIFrameElement;
  if (source.doc === null) { L.notice!.textContent = source.notice; L.notice!.hidden = !source.notice; return; }
  p.revision = source.revision;
  f.srcdoc = source.doc;
  p.window = f.contentWindow!; HOSTS.set(p.window, p);
  L.helloT = setTimeout(() => { L.notice!.hidden = false; L.notice!.textContent = 'The page did not answer the bridge within 6 s. It still runs, but window.wb.use() resolves null for it.'; }, 6000);
}
async function loadSource(n: ArtifactNode, L: LiveEntry, signal: AbortSignal): Promise<ArtContent> {
  if (n.block) {
    let b = blockOf(n), down = false;
    const p = S.nodes[n.block.page] as PageNode | undefined;
    if (!b && FR.on && p?.buf && !frBufOf(p)) {
      const w = frWhenBuf(p); down = !(await frUnlessDown(w).catch(() => null)); checkNode(n, signal); b = blockOf(n);
      if (down) w.then(() => { if (!signal.aborted) artMount(n, L); }, () => {});
    }
    L.blockCode = b?.code;
    if (!b) throw new Error(down ? `${p?.name || 'The page'} shows its blocks once edwind is connected again` : blockMissing(n));
    // On non-secure origins there is no SubtleCrypto: ask again on reload
    // rather than persist a grant under a non-cryptographic fingerprint.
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
    const html = n.html, published = await artPublish(n, { html }, n.capabilities, signal);
    content = { html, revision: published.version };
  }
  if (!content) throw new Error('Empty artifact. Publish a page from the assistant or the palette.');
  return content;
}
export function artMount(n: ArtifactNode, L: LiveEntry) {
  const s = sources.get(n); if (!s || s.card !== L || S.nodes[n.id] !== n) return;
  return s.ready = reloadArtifact(n, s);
}
async function reloadArtifact(n: ArtifactNode, s: ArtSource) {
  s.load?.abort(); const ctl = s.load = new AbortController();
  s.stamp = sourceStamp(n); s.doc = null; s.revision = undefined; s.notice = '';
  for (const p of s.panes) resetPane(p);
  try {
    const { html, revision } = await loadSource(n, s.card, ctl.signal), bridge = await bridgeSrc();
    checkNode(n, ctl.signal);
    if (!n.block && n.head !== revision) return;
    adoptRevision(n, revision); s.revision = revision;
    s.doc = wrapFragment(html, bridge, artTheme());
  } catch (e) {
    if (ctl.signal.aborted || S.nodes[n.id] !== n) return;
    s.notice = e?.message || String(e);
  }
  s.stamp = sourceStamp(n);
  for (const p of s.panes) fillPane(p, s);
}
export function mountArtifact(n: ArtifactNode, L: LiveEntry) {
  n.capabilities ||= { ...DEFAULT_CAPS }; n.grants ||= {}; n.db ||= { docs: {} };
  const s: ArtSource = { card: L, panes: new Set([{ n, L, open: openView }]), publishing: 0, stamp: '', doc: null, notice: '' };
  sources.set(n, s); dbLoad(n); artMount(n, L);
  if (n.file) artWatch(n);
}
export function makeArtifactView(n: ArtifactNode): { view: BoardView; element: HTMLElement } {
  const element = el('section', 'view artifact-view'); element.hidden = true; element.dataset.artifact = n.id;
  let context: ViewContext, pane: ArtPane | undefined;
  const view: BoardView = {
    id: `artifact:${n.id}`, get title() { return n.name; },
    mount(_, ctx) { context = ctx; element.setAttribute('aria-label', n.name); },
    show() {
      checkNode(n); element.hidden = false;
      if (!pane) {
        const s = sources.get(n)!;
        pane = { n, L: { el: element, body: element }, open: context.open }; s.panes.add(pane);
        resetPane(pane); fillPane(pane, s);
      }
    },
    hide() { element.hidden = true; },
    dispose() { if (pane) { closePane(pane); sources.get(n)?.panes.delete(pane); pane = undefined; } element.remove(); },
  };
  return { view, element };
}
export function syncArtifactPresentations() {
  for (const [n, s] of sources) {
    if (S.nodes[n.id] !== n || live[n.id] !== s.card) {
      s.load?.abort(); for (const p of s.panes) closePane(p);
      clearInterval(n._poll); clearTimeout(n._dbT); SAVE.dbQueue.delete(n); sources.delete(n);
    } else if (s.stamp !== sourceStamp(n)) { if (n.file) artWatch(n); artMount(n, s.card); }
    else revokeCalls(n);
  }
  const g = GRANT_Q[0]; if (g && decision(g.n, g.revision, g.cap)) showGrant();
}
// A tool call's answer from the page.
type ArtToolReply = Extract<ArtPageMsg, { t: 'tool_result' | 'tool_error' }>;
type ArtCalls = Map<string, { cap: string; cancel: () => void; tools?: Map<string, (r: ArtToolReply) => void> }>;
// Bridge ids start at c1 in *each* document. Cancellation and tool replies never cross ports.
const connections = new WeakMap<MessagePort, { live: ArtCalls; life: AbortController; revision: string }>();
// The arguments of the page's calls, by capability (the bridge sends one object).
interface ArtSampleArgs { input?: unknown; modelTier?: string; model?: string; effort?: string; images?: Blob[]; tools?: { name: string; description: string; inputSchema: JsonObject }[] }
interface ArtPermArgs { name: string; names?: string[] }
interface ArtRoomArgs { type: string; payload: unknown }
// What the host answers a failed call with.
interface ArtCallError { code: string; message: string; text?: string }
function visiblePane({ n, L }: ArtPane): boolean {
  const f = L.frame as HTMLIFrameElement | null;
  if (!f || document.hidden || VIEW !== (L === live[n.id] ? 'canvas' : `artifact:${n.id}`) ||
      f.closest('[inert]') || !f.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
  const r = f.getBoundingClientRect();
  return r.width > 0 && r.height > 0 && r.right > 0 && r.bottom > 0 && r.left < innerWidth && r.top < innerHeight;
}
async function hostCall(p: ArtPane, port: MessagePort, m: ArtPageMsg & { id?: string }) {
  const { n, L } = p, conn = connections.get(port);
  const current = () => S.nodes[n.id] === n && L.port === port && L.el.isConnected;
  if (!m || typeof m !== 'object' || !conn || !current()) return;
  const calls = conn.live, key = m.id!;
  if (m.t === 'cancel') { calls.get(key)?.cancel(); calls.delete(key); return; }
  if (m.t === 'leader') {
    const f = L.frame as HTMLIFrameElement | null;
    if (!LEADER.on && f && document.activeElement === f && visiblePane(p)) { f.blur(); leaderOpen(); }
    return;
  }
  if (m.t === 'touch') {
    if (L === live[n.id]) { if (visiblePane(p)) frameTouch(n, L, port, m); else frameTouchDrop(n.id); }
    return;
  }
  if (m.t === 'tool_result' || m.t === 'tool_error') { if (authorized(n, conn.revision, 'sample')) calls.get(key)?.tools?.get(m.callId)?.(m); return; }
  if (m.t !== 'call') return;
  const ok = (value: unknown) => port.postMessage({ t: 'ok', id: m.id, value });
  const err = (error: ArtCallError) => port.postMessage({ t: 'err', id: m.id, error });
  const cap = m.cap === 'self' ? 'artifact' : m.cap;
  const foreground = cap === 'open' || cap === 'downloads';
  const permitted = () => current() && authorized(n, conn.revision, cap) && (!foreground || visiblePane(p));
  const ev = (event: string, data: unknown) => { if (permitted()) port.postMessage({ t: 'ev', id: m.id, event, data }); };
  try {
    if (typeof m.id !== 'string' || calls.has(key)) return err({ code: 'invalid_request', message: 'invalid or active call id' });
    if (foreground && !visiblePane(p)) return err({ code: 'not_granted', message: 'A visible artifact is required' });
    if (cap !== 'permissions' && !declared(n, cap)) return err({ code: 'not_declared', message: `this artifact does not declare ${cap}` });
    if (cap === 'permissions') return ok(await hostPermissions(n, port, m.method, m.args as unknown as ArtPermArgs));
    if (!(await grant(n, port, cap)) || !permitted()) return err({ code: 'not_granted', message: 'Permission not granted for ' + cap });
    if (cap === 'open') {
      const args = m.args as { view?: string; target?: JsonObject } | null;
      if (m.method !== 'open' || !args || typeof args.view !== 'string') return err({ code: 'invalid_request', message: 'open takes a view id and optional target' });
      await openFromArtifact(p.open, args.view, args.target, `${n.name} (${n.id})`, permitted, conn.life.signal); return ok(null);
    }
    if (cap === 'user') return ok(({ id: 'local', me: { id: 'local', name: 'you', isOwner: true }, isOwner: true, canEdit: true, can: true, profiles: [], search: [] } as Record<string, unknown>)[m.method]);
    if (cap === 'sample') {
      const sample = await getSample();
      if (!permitted()) return err({ code: 'not_granted', message: 'Permission withdrawn' });
      if (m.method === 'limits') return ok(sample ? await sample.limits?.() : null);
      if (!sample) return err({ code: 'sampling_disabled', message: SAMPLE_OFF });
      if (calls.has(key)) return err({ code: 'invalid_request', message: 'active call id' });
      const ctl = new AbortController(); const rec = { cap, cancel: () => ctl.abort(), tools: new Map<string, (r: ArtToolReply) => void>() }; calls.set(key, rec);
      const a = (m.args || {}) as ArtSampleArgs;
      const tools = a.tools?.map(t => ({ name: t.name, description: t.description, inputSchema: t.inputSchema, execute: (input: AgentToolInput, ctx: { signal?: AbortSignal }) => new Promise((res, rej) => {
        const callId = uid('t'); rec.tools.set(callId, r => { rec.tools.delete(callId); r.t === 'tool_result' ? res(r.result) : rej(new Error(r.message)); });
        ev('tool', { callId, name: t.name, input }); ctx.signal?.addEventListener('abort', () => { rec.tools.delete(callId); rej(new Error('cancelled')); });
      }) }));
      activity(n.id);
      try { const r = await sample(a.input, { modelTier: a.modelTier, model: a.model, effort: a.effort, images: a.images, tools, signal: ctl.signal, onText: ({ text }: { text: string }) => ev('text', { text }) }); if (permitted()) ok(r); }
      catch (e) { err({ code: e?.code || 'upstream_error', message: e?.message || String(e), ...(e?.text ? { text: e.text } : {}) }); }
      finally { if (calls.get(key) === rec) calls.delete(key); }
      return;
    }
    if (cap === 'artifact') {
      if (m.method !== 'publish') return err({ code: 'invalid_request', message: 'unknown method' });
      const r = await artPublish(n, (m.args || {}) as ArtPublishInput, undefined, conn.life.signal); ok(r); toast(`${n.name} published version ${r.version.slice(0, 8)}`); updateTitle(n); setTimeout(() => artMount(n, live[n.id]), 50); return;
    }
    if (cap === 'db') return dbCall(n, calls, m, ok, err, ev);
    if (cap === 'downloads') {
      const { filename, data } = (m.args || {}) as { filename?: string; data?: unknown }; const blob = data instanceof Blob ? data : new Blob([typeof data === 'string' ? data : JSON.stringify(data)]);
      const a = el('a'); a.href = URL.createObjectURL(blob); a.download = filename || 'download'; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 5000); return ok({ saved: true });
    }
    if (cap === 'room') {
      if (m.method === 'emit') { for (const r of HOSTS.values()) if (r.n === n && r.L.port && r.L !== L && authorized(n, connections.get(r.L.port)?.revision, cap)) r.L.port.postMessage({ t: 'ev', id: 'room', event: 'msg', data: { type: (m.args as unknown as ArtRoomArgs).type, payload: (m.args as unknown as ArtRoomArgs).payload, from: 'local' } }); return ok(true); }
      return ok(m.method === 'presence' ? [{ id: 'local' }] : true);
    }
    err({ code: 'capability_disabled', message: cap + ' is not served here' });
  } catch (e) { err({ code: e?.code || 'upstream_error', message: e?.message || String(e) }); }
}
// grants: asked once per capability per artifact, in the Workbench (never inside the frame)
const GRANT_Q: { n: ArtifactNode; port: MessagePort; revision: string; cap: string; res: (v: boolean) => void }[] = [];
function cancelGrants(port: MessagePort) {
  const first = GRANT_Q[0];
  for (let i = GRANT_Q.length - 1; i >= 0; i--) if (GRANT_Q[i].port === port) GRANT_Q.splice(i, 1)[0].res(false);
  if (first !== GRANT_Q[0]) showGrant();
}
function grant(n: ArtifactNode, port: MessagePort, cap: string): Promise<boolean> {
  const revision = revisionOf(n);
  if (!revision || connections.get(port)?.revision !== revision || !declared(n, cap)) return Promise.resolve(false);
  const prior = decision(n, revision, cap);
  if (prior) return Promise.resolve(prior === 'granted');
  const { promise, resolve } = Promise.withResolvers<boolean>();
  GRANT_Q.push({ n, port, revision, cap, res: resolve }); if (GRANT_Q.length === 1) showGrant();
  return promise;
}
function showGrant(): void {
  const box = document.querySelector<HTMLDialogElement>('#grant')!;
  const review = document.querySelector<HTMLButtonElement>('#grant-review')!;
  box.onclose = box.oncancel = null; box.close();
  const g = GRANT_Q[0];
  review.disabled = !g; review.onclick = null;
  $('#grant-allow')!.onclick = $('#grant-deny')!.onclick = null;
  if (!g) return;
  const valid = () => revisionOf(g.n) === g.revision && connections.get(g.port)?.revision === g.revision && declared(g.n, g.cap);
  const prior = decision(g.n, g.revision, g.cap);
  if (!valid() || prior) {
    GRANT_Q.shift(); g.res(valid() && prior === 'granted'); return showGrant();
  }
  const finish = (v: boolean) => {
    if (g !== GRANT_Q[0]) return;
    const applies = valid();
    if (applies) decide(g.n, g.revision, g.cap, v);
    GRANT_Q.shift(); g.res(applies && v); showGrant();
  };
  // Only a press in the host toolbar opens consent. New requests never take focus,
  // replace an open question, or automatically open the next one.
  review.onclick = event => {
    if (!event.isTrusted || g !== GRANT_Q[0] || !valid()) return;
    $('#grant-text', box)!.textContent = `Artifact "${g.n.name}" (${g.n.id}, revision ${g.revision}) wants to ${CAP_TEXT[g.cap] || 'use ' + g.cap}.`;
    box.oncancel = e => { e.preventDefault(); finish(false); };
    box.onclose = () => { if (!box.open) finish(false); };
    $('#grant-allow', box)!.onclick = e => { if (e.isTrusted) finish(true); };
    $('#grant-deny', box)!.onclick = () => finish(false);
    box.showModal();
  };
}
async function hostPermissions(n: ArtifactNode, port: MessagePort, method: string, args: ArtPermArgs) {
  if (method === 'state') {
    const cap = args.name === 'self' ? 'artifact' : args.name, revision = revisionOf(n);
    return revision && revision === connections.get(port)?.revision && declared(n, cap) ? decision(n, revision, cap) || 'prompt' : 'denied';
  }
  if (method === 'request') { const out: Record<string, 'granted' | 'denied'> = Object.create(null); for (const name of args.names || []) out[name] = (await grant(n, port, name === 'self' ? 'artifact' : name)) ? 'granted' : 'denied'; return out; }
  if (method === 'manage') throw { code: 'host_only', message: 'Manage permissions from the artifact’s host controls' };
  return null;
}
export function artifactPermissions(n: ArtifactNode) {
  const revision = revisionOf(n);
  if (!revision) return toast('Wait for the artifact revision to finish loading.');
  const items = CAPS_ALL.filter(c => c !== 'permissions' && declared(n, c)).map(c => {
    const state = decision(n, revision, c);
    return { l: `${state === 'granted' ? '✓' : state === 'denied' ? '✕' : '·'} ${c}: ${CAP_TEXT[c] || c}`, run: () => {
      if (revisionOf(n) !== revision || !declared(n, c)) return;
      decide(n, revision, c, decision(n, revision, c) !== 'granted'); toast(`${n.name}: ${c} ${n.grants[c]}`);
    } };
  });
  openPicker(`Permissions for ${n.name} (${n.id}, revision ${revision}): card and view`, items);
}
// db: slash paths; even segments are documents. The host evaluates queries and pushes snapshots to watchers
// after each write. wb-web persists the documents in its per-artifact store.
// A query of the page's db: filters, an order and a limit.
interface ArtDbQuery {
  where?: [string, string, any][];   // any: a value the page compares fields with (==, <, in ...)
  orderBy?: [string, string] | null; limit?: number | null;
}
// A live watch of one document or one query.
interface ArtDbWatch { kind: 'doc' | 'query'; path: string; q: ArtDbQuery | undefined; push: (event: string, data: unknown) => void }
const DB_WATCH = new WeakMap<ArtifactNode, Set<ArtDbWatch>>();
function dbSave(n: ArtifactNode) { dirty(); clearTimeout(n._dbT as number); n._dbT = setTimeout(() => dbPut(n), 400); }
function dbPut(n: ArtifactNode) {   // deferred while saving is paused (signed out, conflict); errors show and retry
  if (S.nodes[n.id] !== n) return;
  if (SAVE.paused) return void SAVE.dbQueue.add(n);
  fetch(`/api/db/${n.id}`, { method: 'PUT', redirect: 'manual', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(n.db) })
    .then(r => {
      if (S.nodes[n.id] !== n) return;
      if (r.type === 'opaqueredirect' || r.status === 401) { SAVE.dbQueue.add(n); return netSet('signed_out'); }
      if (!r.ok) throw new Error('HTTP ' + r.status);
      n._dbErr = 0; if (!SAVE.err) barClear('save');
    })
    .catch(e => { if (S.nodes[n.id] !== n) return; bar('save', 'Data for ' + n.name + ' not saved: ' + e.message + '. Retrying…'); clearTimeout(n._dbT as number); n._dbT = setTimeout(() => dbPut(n), backoff(n._dbErr = (n._dbErr as number || 0) + 1)); netKick(); });
}
// The db wb-web holds, for a node whose board copy has none (a board saved before it, or restored from a backup).
export function dbLoad(n: ArtifactNode) {
  if (Object.keys(n.db.docs).length) return;
  fetch(`/api/db/${n.id}`, { cache: 'no-store' }).then(r => r.ok ? r.json() : null).then(j => {
    if (S.nodes[n.id] !== n || !j?.docs || Object.keys(n.db.docs).length || !Object.keys(j.docs).length) return;
    n.db = { docs: j.docs }; dirty(); for (const p of Object.keys(j.docs)) dbNotify(n, p);
  }).catch(() => {});
}
export function dbFlush() { const q = [...SAVE.dbQueue]; SAVE.dbQueue.clear(); q.forEach(dbPut); }
const dbGetField = (d: unknown, f: string): any => f.split('.').reduce((o: any, k) => (o == null ? undefined : o[k]), d);   // any: a field of a document the page wrote, compared with < and >
function dbQuery(n: ArtifactNode, path: string, q: ArtDbQuery | undefined) {
  const prefix = path.replace(/\/+$/, '') + '/';
  let rows = Object.entries(n.db.docs).filter(([p]) => p.startsWith(prefix) && !p.slice(prefix.length).includes('/')).map(([p, data]) => ({ path: p, data }));
  for (const [f, op, v] of q?.where || []) rows = rows.filter(r => { const x = dbGetField(r.data, f); return op === '==' ? x === v : op === '!=' ? x !== v : op === '<' ? x < v : op === '<=' ? x <= v : op === '>' ? x > v : op === '>=' ? x >= v : op === 'in' ? (v || []).includes(x) : op === 'array-contains' ? Array.isArray(x) && x.includes(v) : true; });
  if (q?.orderBy) { const [f, dir] = q.orderBy; rows.sort((a, b) => { const x = dbGetField(a.data, f), y = dbGetField(b.data, f); return (x < y ? -1 : x > y ? 1 : 0) * (dir === 'desc' ? -1 : 1); }); }
  if (q?.limit) rows = rows.slice(0, q.limit);
  return rows;
}
function dbNotify(n: ArtifactNode, path: string) {
  for (const w of DB_WATCH.get(n) || []) {
    if (w.kind === 'doc' && w.path === path) w.push('doc', { path, data: n.db.docs[path] ?? null });
    if (w.kind === 'query' && path.startsWith(w.path.replace(/\/+$/, '') + '/')) w.push('query', { docs: dbQuery(n, w.path, w.q) });
  }
}
// The arguments of a db call.
interface ArtDbArgs { path?: string; data?: object; q?: ArtDbQuery }
function dbCall(n: ArtifactNode, calls: ArtCalls, m: Extract<ArtPageMsg, { t: 'call' }>, ok: (value: unknown) => void, err: (error: ArtCallError) => void, ev: (event: string, data: unknown) => void) {
  const a = (m.args || {}) as ArtDbArgs; const path = String(a.path || '').replace(/^\/+|\/+$/g, '');
  const segs = path.split('/').filter(Boolean);
  if (m.method === 'get') return ok(n.db.docs[path] ?? null);
  if (['set', 'update', 'delete'].includes(m.method)) {
    if (segs.length % 2) return err({ code: 'invalid_path', message: 'a document path has an even number of segments' });
    if (m.method === 'set') n.db.docs[path] = structuredClone(a.data || {});
    else if (m.method === 'update') { if (!(path in n.db.docs)) return err({ code: 'not_found', message: 'no document at ' + path }); Object.assign(n.db.docs[path] as object, structuredClone(a.data || {})); }
    else delete n.db.docs[path];
    dbSave(n); dbNotify(n, path); return ok(null);
  }
  if (m.method === 'query') return ok(dbQuery(n, path, a.q));
  if (m.method === 'watchDoc' || m.method === 'watchQuery') {
    const w: ArtDbWatch = { kind: m.method === 'watchDoc' ? 'doc' : 'query', path, q: a.q, push: ev };
    let watches = DB_WATCH.get(n); if (!watches) DB_WATCH.set(n, watches = new Set()); watches.add(w);
    calls.set(m.id, { cap: 'db', cancel: () => watches.delete(w) });
    return w.kind === 'doc' ? ev('doc', { path, data: n.db.docs[path] ?? null }) : ev('query', { docs: dbQuery(n, path, a.q) });
  }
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
  const n = addNode({ kind: 'artifact', name: clean(name || 'artifact'), ...freeSpot(c.x - w / 2, c.y - h / 2, w, h), w, h, html: html ?? ART_TEMPLATE, capabilities: capabilities || { ...DEFAULT_CAPS }, grants: {}, db: { docs: {} } }) as ArtifactNode;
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
  const n = S.nodes[p.artifactOf!] as ArtifactNode | undefined || nodeList().find(x => x.kind === 'artifact' && x.name + '.html' === p.name) as ArtifactNode | undefined; if (!n) return toast('This page is not the source of an artifact.');
  syncBuffers();
  try { const r = await artPublish(n, { html: await pageTextFull(p) }); toast(`${n.name}: version ${r.version.slice(0, 8)} published`); updateTitle(n); artMount(n, live[n.id]); }
  catch (e) { toast('Publish failed: ' + (e.message || e)); }
}
export async function artifactVersions(n: ArtifactNode) {
  const list = (n.versions || []).slice().reverse();
  if (!list.length) return toast('No versions yet.');
  openPicker(`${n.name}: versions (head ${String(n.head).slice(0, 8)})`, list.map(v => ({ l: `${v.sha === n.head ? '● ' : '○ '}${v.sha.slice(0, 8)} · ${v.at.replace('T', ' ')}`, run: async () => { if (v.sha === n.head) return; const src = await artSource(n, v.sha); await artPublish(n, { html: src }); artMount(n, live[n.id]); toast(`Rolled ${n.name} to ${v.sha.slice(0, 8)} (as a new version)`); } })));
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
  const p = S.nodes[n.block?.page!] as PageNode | undefined;
  return p ? htmlBlocks(pageText(p)).find(b => b.id === n.block!.id) || null : null;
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
  const n = addNode({ kind: 'artifact', name: clean(p.name + '-' + id), ...freeSpot(p.x + p.w + 60, p.y + k * 40, w, h), w, h, block: { page: p.id, id }, capabilities: { sample: { images: true }, db: {} }, grants: {}, db: { docs: {} } }) as ArtifactNode;
  S.edges.push({ id: uid('e'), from: p.id, to: n.id, type: 'ref' }); renderLinks(); dirty();
  jumpNode(n); return n;
}
// Every block card (of page PID, or of any page) whose block changed or vanished reloads.
export function refreshBlockCards(pid?: string) {
  for (const n of nodeList()) if (n.kind === 'artifact' && n.block && (!pid || n.block.page === pid) && live[n.id]?.frame && blockOf(n)?.code !== live[n.id].blockCode) artMount(n, live[n.id]);
}
// After an edit to page P settles, its block cards follow.
const BLOCK_T = new Map<string, ReturnType<typeof setTimeout>>();
export function blockCardsChanged(p: BoardNode) {
  clearTimeout(BLOCK_T.get(p.id));
  BLOCK_T.set(p.id, setTimeout(() => { BLOCK_T.delete(p.id); refreshBlockCards(p.id); }, 400));
}

export function registerArtifact(): void {
  // The host side of the bridge: one listener; the frame introduces itself with a port.
  window.addEventListener('message', ev => {
    if (ev.data?.wb !== 'hello' || !ev.ports[0]) return;
    const p = HOSTS.get(ev.source), port = ev.ports[0];
    if (ev.origin !== 'null' || !p?.revision || p.L.port || p.L.frame?.contentWindow !== ev.source || S.nodes[p.n.id] !== p.n) { port.close(); return; }
    const { n, L } = p; L.port = port; L.hello = true; L.notice!.hidden = true; clearTimeout(L.helloT);
    connections.set(port, { live: new Map(), life: new AbortController(), revision: p.revision });
    const served = [...new Set([...Object.keys(n.capabilities || {}).filter(c => CAPS_ALL.includes(c)), 'permissions'])];
    if (served.includes('artifact')) served.push('self');
    port.onmessage = e => hostCall(p, port, e.data);
    port.postMessage({ t: 'hello', contract: '0.2.75', served, keys: { leader: leaderKeyName() }, canvasTouch: L === live[n.id] });
    activity(n.id);
  });
  AGENT_TOOLS.push(
    { name: 'publish_artifact', description: 'Publish an HTML fragment with a title to an artifact. Identify an update by id, or by a unique name. New content requires new permission decisions. Set asView to show the result full-size.',
      inputSchema: { type: 'object', properties: { id: { type: 'string' }, name: { type: 'string' }, html: { type: 'string' }, capabilities: { type: 'object', description: 'e.g. {"sample":{"images":true},"db":{}}' }, asView: { type: 'boolean' } }, required: ['html'] },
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
  cmd('New artifact (hello page)', () => newArtifact('artifact' + (nodeList().filter(n => n.kind === 'artifact').length + 1)));
  cmd('New artifact from a file… (any agent writes the HTML, the node reloads)', () => askName('HTML file path', INFO?.notes ? INFO.notes + '/' : '~/', f => newArtifactFromFile(f)));
  cmd('New artifact from HTML…', () => askName('Artifact name', '', name => { const n = newArtifact(name, '<title>' + name + '</title>\n<h1>' + name + '</h1>'); setTimeout(() => n.then?.(a => artifactSourcePage(a)), 300); }));
  cmd('Artifact: edit the source page', () => artifactSourcePage(S.nodes[activeId!] as ArtifactNode), '', () => S.nodes[activeId!]?.kind === 'artifact' && !(S.nodes[activeId!] as ArtifactNode).block);
  cmd('Artifact: publish from this page', () => publishFromPage(S.nodes[activeId!] as PageNode), '', () => S.nodes[activeId!]?.kind === 'buffer' && /\.html$/.test(S.nodes[activeId!].name));
  cmd('Artifact: reload', () => artMount(S.nodes[activeId!] as ArtifactNode, live[activeId!]), '', () => S.nodes[activeId!]?.kind === 'artifact');
  cmd('Artifact: versions…', () => artifactVersions(S.nodes[activeId!] as ArtifactNode), '', () => S.nodes[activeId!]?.kind === 'artifact' && !(S.nodes[activeId!] as ArtifactNode).block);
  cmd('Artifact: permissions…', () => artifactPermissions(S.nodes[activeId!] as ArtifactNode), '', () => S.nodes[activeId!]?.kind === 'artifact');
  cmd('Artifact: paste HTML from the clipboard as a new artifact', async () => { try { const t = await navigator.clipboard.readText(); if (!t.trim()) return toast('Clipboard is empty.'); askName('Artifact name', 'pasted', name => newArtifact(name, t)); } catch { toast('Clipboard read is not allowed here. Use "New artifact from HTML…" and paste into the page.'); } });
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
  cmd('Page: tear out the html block at the cursor as a card', () => { const n = S.nodes[activeId!] as PageNode; tearOutBlock(n, pagePoint(n)); }, '', () => S.nodes[activeId!]?.kind === 'buffer' && !!pageState(S.nodes[activeId!]));
  cmd('Artifact: jump to its html block', () => jumpBlock(S.nodes[activeId!] as ArtifactNode), '', () => !!(S.nodes[activeId!] as ArtifactNode | undefined)?.block);
}
