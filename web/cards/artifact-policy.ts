import { appPath } from '../core/urls';

// There is deliberately no CDN, data: or blob: source for script or style in the frame.
export const ARTIFACT_CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'none'; base-uri 'none'; form-action 'none'; img-src data: blob:; media-src data: blob:; font-src data: blob:";
export const ARTIFACT_PIN_LIMIT = 8;
const ASSET_BYTES = 1 << 20, INLINE_CHARS = 16 << 20, CACHE_ENTRIES = 32, HELD_ENTRIES = 16, FETCHES = 16;
const HTML_NS = 'http://www.w3.org/1999/xhtml';
const exactVersion = '(?:0|[1-9][0-9]*)';
const cdnPath = new RegExp(`^https://cdn\\.jsdelivr\\.net/npm/(?:@[a-z0-9][a-z0-9._-]*/)?[a-z0-9][a-z0-9._-]*@${exactVersion}\\.${exactVersion}\\.${exactVersion}(?:/[A-Za-z0-9_-][A-Za-z0-9._~+@-]*)+$`);
export const artifactCdnUrl = (url: string): boolean => url.length <= 2048 && url === url.trim() && cdnPath.test(url);
// One canonical SRI token, no options or weaker or alternate digests.
export const artifactIntegrity = (s: string): boolean =>
  s === s.trim() && /^(?:sha256-[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=|sha384-[A-Za-z0-9+/]{64}|sha512-[A-Za-z0-9+/]{85}[AQgw]==)$/.test(s);

function checkPin(url: string, integrity: string): void {
  if (!artifactCdnUrl(url)) throw new Error(`Artifact dependency not on the CDN allow-list: ${url || '(empty URL)'}.`);
  if (!artifactIntegrity(integrity)) throw new Error(`Artifact dependency needs exact SHA-256, SHA-384 or SHA-512 integrity: ${url}.`);
}

// HTML fragment parsing in an inert *template contents owner document*, not a DOMParser
// document (which can load resources). None of these nodes is ever adopted into the host.
export function readArtifactHtml(source: string): HTMLHtmlElement {
  const doc = document.createElement('template').content.ownerDocument;
  const root = doc.createElement('html');
  root.innerHTML = source;
  // The fragment parser discards the outer html tag. Preserve conventional document
  // attributes (lang, class, etc.) separately without any live parsing or URL resolution.
  const prelude = /[\t\n\f\r \uFEFF]+|<!--[\s\S]*?-->|<!doctype[^>]*>/iy;
  let start = 0;
  while (prelude.test(source)) start = prelude.lastIndex;
  const tag = /<html(?=[\t\n\f\r />])((?:[^"'<>]|"[^"]*"|'[^']*')*)>/iy;
  tag.lastIndex = start;
  const match = tag.exec(source);
  if (match) {
    const holder = doc.createElement('template');
    holder.innerHTML = `<i${match[1]}></i>`;
    for (const attr of Array.from(holder.content.firstElementChild!.attributes)) root.setAttributeNode(attr.cloneNode() as Attr);
  }
  return root;
}

export function artifactExternalSource(el: Element): { kind: 'script' | 'style'; attr: 'src' | 'href'; url: string } | undefined {
  if (el.namespaceURI !== HTML_NS || el.closest('noscript')) return;
  if (el.localName === 'script' && el.hasAttribute('src')) return { kind: 'script', attr: 'src', url: el.getAttribute('src')! };
  if (el.localName === 'link' && /(?:^|[\t\n\f\r ])stylesheet(?:$|[\t\n\f\r ])/i.test(el.getAttribute('rel') || '') && el.hasAttribute('href')) {
    return { kind: 'style', attr: 'href', url: el.getAttribute('href')! };
  }
}

type Bytes = Uint8Array<ArrayBuffer>;
type CachedPin = { key: string; bytes: Bytes; at: number };
const storedPin = (url: string, integrity: string) => `${url} ${integrity}`;
const cache = new Map<string, Bytes>(), retained = new Map<string, number>();
const loading = new Map<string, Promise<Bytes>>(), fetching = new Map<string, Promise<Bytes>>();
const proposeBytes = new WeakMap<ArtifactPinProposal, Bytes>();
let cacheDb: Promise<IDBDatabase | undefined> | undefined;

function pinDb(): Promise<IDBDatabase | undefined> {
  if (cacheDb) return cacheDb;
  const { promise, resolve } = Promise.withResolvers<IDBDatabase | undefined>();
  cacheDb = promise;
  // Storage can be disabled. A tab can still use its verified byte cache.
  try {
    const open = indexedDB.open('wb-artifact-pins:' + appPath('/'), 1);
    open.onupgradeneeded = () => open.result.createObjectStore('pins', { keyPath: 'key' }).createIndex('at', 'at');
    open.onsuccess = () => { const db = open.result; db.onversionchange = () => { db.close(); cacheDb = undefined; }; resolve(db); };
    open.onerror = () => resolve(undefined);
  } catch { resolve(undefined); }
  return promise;
}

async function diskRead(key: string): Promise<Bytes | undefined> {
  const db = await pinDb();
  if (!db) return;
  const { promise, resolve } = Promise.withResolvers<Bytes | undefined>();
  try {
    const read = db.transaction('pins').objectStore('pins').get(key);
    read.onsuccess = () => {
      const bytes: unknown = (read.result as CachedPin | undefined)?.bytes;
      resolve(bytes instanceof Uint8Array && bytes.byteLength <= ASSET_BYTES ? bytes as Bytes : undefined);
    };
    read.onerror = () => resolve(undefined);
  } catch { resolve(undefined); }
  return promise;
}

async function diskWrite(entries: ReadonlyMap<string, Bytes>): Promise<void> {
  const db = await pinDb();
  if (!db) return;
  const { promise, resolve } = Promise.withResolvers<void>();
  try {
    const tx = db.transaction('pins', 'readwrite'), store = tx.objectStore('pins');
    tx.oncomplete = tx.onabort = () => resolve();
    const at = Date.now();
    for (const [key, bytes] of entries) store.put({ key, bytes, at } satisfies CachedPin);
    // Bound cross-tab writes in the same transaction. Old entries first, never evict
    // the entries in this write even when concurrent pins have the same timestamp.
    const keys = store.index('at').getAllKeys();
    keys.onsuccess = () => {
      let excess = keys.result.length - CACHE_ENTRIES;
      for (const key of keys.result) if (excess > 0 && !entries.has(key as string)) { store.delete(key); excess--; }
    };
  } catch { resolve(); }
  await promise;
}

function remember(key: string, bytes: Bytes): void {
  cache.delete(key); cache.set(key, bytes);
  for (const old of cache.keys()) {
    if (cache.size <= CACHE_ENTRIES) break;
    if (!retained.has(old)) cache.delete(old);
  }
}

function withSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  const { promise: result, resolve, reject } = Promise.withResolvers<T>();
  const abort = () => reject(signal.reason);
  if (signal.aborted) abort(); else signal.addEventListener('abort', abort, { once: true });
  void promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  return result;
}

function secureCrypto(url: string): SubtleCrypto {
  if (!globalThis.isSecureContext || !crypto.subtle) throw new Error(`A secure context is required to verify ${url}.`);
  return crypto.subtle;
}

async function fingerprint(url: string, bytes: Bytes, algorithm: '256' | '384' | '512'): Promise<string> {
  const digest = new Uint8Array(await secureCrypto(url).digest('SHA-' + algorithm, bytes));
  return `sha${algorithm}-` + btoa(String.fromCharCode(...digest));
}

function fetchAsset(url: string): Promise<Bytes> {
  const existing = fetching.get(url);
  if (existing) return existing;
  if (fetching.size >= FETCHES) throw new Error(`Too many artifact dependencies are loading: ${url}.`);
  const flight = (async () => {
    const signal = AbortSignal.timeout(8000);
    try {
      const r = await fetch(url, { signal, mode: 'cors', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', cache: 'no-store' });
      if (!r.ok || !r.body || r.url !== url) {
        void r.body?.cancel().catch(() => {});
        throw new Error(`HTTP ${r.status}`);
      }
      if (Number(r.headers.get('Content-Length')) > ASSET_BYTES) {
        void r.body.cancel().catch(() => {});
        throw new Error('response exceeds 1 MiB');
      }
      const reader = r.body.getReader(), chunks: Uint8Array[] = [];
      let size = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > ASSET_BYTES) {
          void reader.cancel().catch(() => {});
          throw new Error('response exceeds 1 MiB');
        }
        chunks.push(value);
      }
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
      return bytes;
    } catch (e) {
      throw new Error(`Could not fetch artifact dependency ${url} (${e instanceof Error ? e.message : String(e)}).`);
    }
  })().finally(() => fetching.delete(url));
  fetching.set(url, flight);
  return flight;
}

export interface ArtifactPinProposal { readonly url: string; readonly integrity: string }
export async function artifactPin(url: string, signal?: AbortSignal): Promise<ArtifactPinProposal> {
  if (!artifactCdnUrl(url)) throw new Error(`Artifact dependency not on the CDN allow-list: ${url}.`);
  secureCrypto(url); signal?.throwIfAborted();
  const bytes = await withSignal(fetchAsset(url), signal);
  const integrity = await fingerprint(url, bytes, '384');
  signal?.throwIfAborted();
  const proposal = Object.freeze({ url, integrity });
  proposeBytes.set(proposal, bytes);
  return proposal;
}

export async function artifactRememberPins(proposals: readonly ArtifactPinProposal[], retain: AbortSignal): Promise<void> {
  retain.throwIfAborted();
  const entries = new Map<string, Bytes>();
  for (const p of proposals) {
    const bytes = proposeBytes.get(p);
    if (!bytes) throw new Error(`No prepared artifact dependency: ${p.url}.`);
    entries.set(storedPin(p.url, p.integrity), bytes);
  }
  if (retained.size + Array.from(entries.keys()).filter(key => !retained.has(key)).length > HELD_ENTRIES) {
    throw new Error(`Too many artifact dependencies awaiting publish: ${proposals[0].url}.`);
  }
  for (const [key, bytes] of entries) {
    retained.set(key, (retained.get(key) || 0) + 1);
    remember(key, bytes);
  }
  retain.addEventListener('abort', () => {
    for (const key of entries.keys()) { const left = retained.get(key)! - 1; if (left) retained.set(key, left); else retained.delete(key); }
  }, { once: true });
  await diskWrite(entries);
}

export async function artifactPinnedText(url: string, integrity: string, signal?: AbortSignal): Promise<string> {
  checkPin(url, integrity);
  secureCrypto(url); signal?.throwIfAborted();
  const key = storedPin(url, integrity);
  let bytes = cache.get(key);
  if (bytes) remember(key, bytes);
  else {
    let load = loading.get(key);
    if (!load) {
      if (loading.size >= FETCHES) throw new Error(`Too many artifact dependencies are loading: ${url}.`);
      load = (async () => {
        const algorithm = integrity.slice(3, 6) as '256' | '384' | '512';
        const recorded = await diskRead(key);
        if (recorded && await fingerprint(url, recorded, algorithm) === integrity) { remember(key, recorded); return recorded; }
        const approved = cache.get(key);
        if (approved) return approved;
        const downloaded = await fetchAsset(url);
        if (await fingerprint(url, downloaded, algorithm) !== integrity) throw new Error(`Artifact dependency integrity mismatch: ${url}.`);
        remember(key, downloaded);
        await diskWrite(new Map([[key, downloaded]]));
        return downloaded;
      })().finally(() => loading.delete(key));
      loading.set(key, load);
    }
    bytes = await withSignal(load, signal);
  }
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { throw new Error(`Artifact dependency is not UTF-8: ${url}.`); }
}

export type ArtifactFiles = Record<string, { text: string }>;
const assetMime: Record<string, string> = { svg: 'image/svg+xml', json: 'application/json', html: 'text/html', txt: 'text/plain' };
function packageFile(files: ArtifactFiles | undefined, url: string): { path: string; text: string } | undefined {
  if (!files) return;
  const path = url.replace(/^\.\//, '');
  if (path !== 'index.html' && Object.hasOwn(files, path)) return { path, text: files[path].text };
}

// Diagnostic only. CSS is not a network authority: CSP also denies imports, even
// if the stylesheet is written by a running script and never seen by this scanner.
const cssEscape = String.raw`\\(?:[a-f0-9]{1,6}(?:\r\n|[\t\n\f\r ])?|[^\n\f\r])`;
const cssTokens = new RegExp(String.raw`\/\*[\s\S]*?(?:\*\/|$)|"(?:[^"\\\r\n\f]|\\(?:\r\n|[\s\S]))*(?:"|(?=[\r\n\f]|$))|'(?:[^'\\\r\n\f]|\\(?:\r\n|[\s\S]))*(?:'|(?=[\r\n\f]|$))|@((?:[a-z0-9_\u0080-\uFFFF-]|${cssEscape})+)|${cssEscape}|[(){\[\]}]`, 'gi');
const cssUnescape = new RegExp(cssEscape, 'gi');
function checkStyleImports(text: string, where: string): void {
  let depth = 0;
  for (const token of text.matchAll(cssTokens)) {
    if (token[1] && depth === 0) {
      const name = token[1].replace(cssUnescape, s => {
        const hex = /^[a-f0-9]{1,6}/i.exec(s.slice(1));
        if (!hex) return s.slice(1);
        const code = parseInt(hex[0], 16);
        return code && code <= 0x10ffff ? String.fromCodePoint(code) : '\ufffd';
      });
      if (name.toLowerCase() === 'import') {
        const start = token.index + token[0].length;
        throw new Error(`CSS @import is not allowed in ${where}: ${text.slice(start, start + 512).trim()}`);
      }
    } else if (token[0].length === 1) {
      if ('([{'.includes(token[0])) depth++;
      else if (')]}'.includes(token[0]) && depth) depth--;
    }
  }
}

function inlineAsset(el: Element, kind: 'script' | 'style', text: string): void {
  const doc = el.ownerDocument;
  const inline = doc.createElement(kind);
  for (const attr of el.attributes) {
    if (!['href', 'src', 'rel', 'integrity', 'crossorigin', 'referrerpolicy', 'fetchpriority'].includes(attr.name)) inline.setAttributeNode(attr.cloneNode() as Attr);
  }
  if (kind === 'script' ? !/<!--|<\/script|[\r\0]/i.test(text) : !/<\/style|[\r\0]/i.test(text)) {
    inline.textContent = text;
    el.replaceWith(inline);
    return;
  }
  // Some verified text cannot survive the HTML raw-text tokenizer unchanged. Install it
  // with DOM text instead; the string literal in the inline loader cannot end its tag.
  const loader = doc.createElement('script');
  const args = [kind, Array.from(inline.attributes, a => [a.name, a.value]), text]
    .map(v => JSON.stringify(v).replaceAll('<', '\\x3c'));
  loader.textContent = `((tag, attrs, body) => {const node = document.createElement(tag); for (const [name,value] of attrs) node.setAttribute(name,value); node.textContent = body; document.currentScript.replaceWith(node);})(${args.join(',')});`;
  el.replaceWith(loader);
}

/** Inspect the entire document before contacting even a qualified CDN. */
export async function prepareArtifactHtml(html: string, files: ArtifactFiles | undefined, signal: AbortSignal): Promise<HTMLHtmlElement> {
  const root = readArtifactHtml(html);
  const dependencies = new Map<string, { url: string; integrity: string; elements: { el: Element; kind: 'script' | 'style' }[] }>();
  let chars = 0;
  const debit = (text: string, url: string) => {
    chars += text.length;
    if (chars > INLINE_CHARS) throw new Error(`Artifact inline resource limit exceeded at ${url}.`);
  };
  for (const el of root.querySelectorAll('script, link, style')) {
    if (el.localName === 'style' && !el.closest('noscript')) checkStyleImports(el.textContent ?? '', 'an inline stylesheet');
    const external = artifactExternalSource(el);
    if (!external) {
      if (el.localName === 'script' && el.namespaceURI !== HTML_NS && !el.closest('noscript')) {
        const url = el.getAttribute('href') ?? el.getAttributeNS('http://www.w3.org/1999/xlink', 'href');
        if (url !== null) throw new Error(`External SVG script is not supported: ${url}.`);
      }
      continue;
    }
    const { url, kind } = external, integrity = el.getAttribute('integrity') ?? '';
    const local = packageFile(files, url);
    if (local) {
      if (kind === 'style') checkStyleImports(local.text, url);
      debit(local.text, url);
      inlineAsset(el, kind, local.text);
      continue;
    }
    checkPin(url, integrity);
    const key = storedPin(url, integrity), dependency = dependencies.get(key);
    if (dependency) dependency.elements.push({ el, kind });
    else {
      if (dependencies.size >= ARTIFACT_PIN_LIMIT) throw new Error(`Too many artifact dependencies: ${url}.`);
      dependencies.set(key, { url, integrity, elements: [{ el, kind }] });
    }
  }
  await Promise.all(Array.from(dependencies.values(), async ({ url, integrity, elements }) => {
    const text = await artifactPinnedText(url, integrity, signal);
    if (elements.some(e => e.kind === 'style')) checkStyleImports(text, url);
    for (const { el, kind } of elements) {
      debit(text, url);
      inlineAsset(el, kind, text);
    }
  }));
  if (files) {
    const urls = new Map<string, string>();
    for (const el of root.querySelectorAll('[src],[href]')) for (const attr of ['src', 'href']) {
      const url = el.getAttribute(attr);
      const local = url && packageFile(files, url);
      if (!local) continue;
      let data = urls.get(local.path);
      if (!data) {
        const u = new TextEncoder().encode(local.text);
        let s = ''; for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000));
        const ext = local.path.split('.').pop()!.toLowerCase();
        urls.set(local.path, data = `data:${Object.hasOwn(assetMime, ext) ? assetMime[ext] : 'text/plain'};base64,${btoa(s)}`);
      }
      debit(data, url);
      el.setAttribute(attr, data);
    }
  }
  return root;
}
