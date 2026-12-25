import { appPath } from '../core/urls';

// There is deliberately no CDN, data: or blob: source for script or style in the frame.
export const ARTIFACT_CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'none'; webrtc 'block'; base-uri 'none'; form-action 'none'; img-src data: blob:; media-src data: blob:; font-src data: blob:";
const PIN_LIMIT = 8, ASSET_BYTES = 1 << 20, INLINE_CHARS = 16 << 20, CACHE_ENTRIES = 32, FETCHES = 16;
const ROOT_ATTRIBUTES = 256;   // of the html tag that are kept
const HTML_NS = 'http://www.w3.org/1999/xhtml';
const cdnPath = /^https:\/\/cdn\.jsdelivr\.net\/npm\/(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*@([0-9A-Za-z.+-]+)(?:\/[A-Za-z0-9_-][A-Za-z0-9._~+@-]*)+$/;
const exactVersion = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
function artifactCdnUrl(url: string): boolean {
  if (url.length > 2048 || url !== url.trim()) return false;
  const version = cdnPath.exec(url)?.[1];
  if (!version || version.length > 256) return false;
  const match = exactVersion.exec(version);
  return !!match && match.slice(1, 4).every(n => Number.isSafeInteger(Number(n))) &&
    !match[4]?.split('.').some(id => /^0[0-9]+$/.test(id));
}

// One canonical SRI token, no options or weaker or alternate digests.
function requireIntegrity(url: string, integrity: string): void {
  if (integrity !== integrity.trim() || !/^(?:sha256-[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=|sha384-[A-Za-z0-9+/]{64}|sha512-[A-Za-z0-9+/]{85}[AQgw]==)$/.test(integrity)) {
    throw new Error(`Artifact dependency needs exact SHA-256, SHA-384 or SHA-512 integrity: ${url}.`);
  }
}

// The outer document of an artifact or mail frame. The parent must constrain the opaque child's navigations. A policy inside
// the child alone ceases to apply when another document replaces it.
export const EMBEDDING_DOC = `<!doctype html><meta http-equiv="Content-Security-Policy" content="frame-src 'none'">
<style>html,body { height:100%; margin:0 } iframe { position:absolute; inset:0; width:100%; height:100%; border:0 }</style><body></body>`;
export const artifactIsStandalone = (html: string): boolean => /^\s*<!doctype\b/i.test(html);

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
    // Each one is compared with all before it, so a tag with very many would stop the page.
    const { attributes } = holder.content.firstElementChild!;
    for (let i = 0; i < Math.min(attributes.length, ROOT_ATTRIBUTES); i++) root.setAttributeNode(attributes[i].cloneNode() as Attr);
  }
  return root;
}

/** The capabilities a page declares in <meta name="wb-capabilities" content="db brain">, or undefined without one. */
export function artifactCapabilities(html: string): string[] | undefined {
  return readArtifactHtml(html).querySelector('meta[name="wb-capabilities"]')?.getAttribute('content')?.split(/\s+/).filter(Boolean);
}

type Kind = 'script' | 'style';
function artifactExternalSource(el: Element): { kind: Kind; attr: 'src' | 'href'; url: string } | undefined {
  if (el.namespaceURI !== HTML_NS) return;
  if (el.localName === 'script' && el.hasAttribute('src')) return { kind: 'script', attr: 'src', url: el.getAttribute('src')! };
  if (el.localName === 'link' && /(?:^|[\t\n\f\r ])stylesheet(?:$|[\t\n\f\r ])/i.test(el.getAttribute('rel') || '') && el.hasAttribute('href')) {
    return { kind: 'style', attr: 'href', url: el.getAttribute('href')! };
  }
}

type Bytes = Uint8Array<ArrayBuffer>;
type Asset = { bytes: Bytes; mime: string };
export type ArtifactDependencies = Record<string, { mime: string; data: string }>;
type CachedPin = Asset & { key: string; at: number };
const storedPin = (url: string, integrity: string) => `${url} ${integrity}`;
const cache = new Map<string, Asset>();
const loading = new Map<string, Promise<Asset>>(), fetching = new Map<string, Promise<Asset>>();
const jsMime = {
  'application/ecmascript': true, 'application/javascript': true, 'application/x-ecmascript': true, 'application/x-javascript': true,
  'text/ecmascript': true, 'text/javascript': true, 'text/javascript1.0': true, 'text/javascript1.1': true, 'text/javascript1.2': true,
  'text/javascript1.3': true, 'text/javascript1.4': true, 'text/javascript1.5': true, 'text/jscript': true, 'text/livescript': true,
  'text/x-ecmascript': true, 'text/x-javascript': true,
};
const mimeEssence = (type: string) => type.split(';', 1)[0].trim().toLowerCase();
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

async function diskRead(key: string): Promise<Asset | undefined> {
  const db = await pinDb();
  if (!db) return;
  const { promise, resolve } = Promise.withResolvers<Asset | undefined>();
  try {
    const read = db.transaction('pins').objectStore('pins').get(key);
    read.onsuccess = () => {
      const { mime, bytes } = (read.result as Partial<CachedPin> | undefined) ?? {};
      resolve(typeof mime === 'string' && (mime === 'text/css' || Object.hasOwn(jsMime, mime)) &&
        bytes instanceof Uint8Array && bytes.byteLength <= ASSET_BYTES ? { mime, bytes } : undefined);
    };
    read.onerror = () => resolve(undefined);
  } catch { resolve(undefined); }
  return promise;
}

async function diskWrite(key: string, asset: Asset): Promise<void> {
  const db = await pinDb();
  if (!db) return;
  const { promise, resolve } = Promise.withResolvers<void>();
  try {
    const tx = db.transaction('pins', 'readwrite'), store = tx.objectStore('pins');
    tx.oncomplete = tx.onabort = () => resolve();
    store.put({ key, ...asset, at: Date.now() } satisfies CachedPin);
    // Bound cross-tab writes and never evict the entry in this transaction.
    const keys = store.index('at').getAllKeys();
    keys.onsuccess = () => {
      let excess = keys.result.length - CACHE_ENTRIES;
      for (const old of keys.result) if (excess > 0 && old !== key) { store.delete(old); excess--; }
    };
  } catch { resolve(); }
  await promise;
}

function remember(key: string, asset: Asset): void {
  cache.delete(key); cache.set(key, asset);
  if (cache.size > CACHE_ENTRIES) cache.delete(cache.keys().next().value!);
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

function fetchAsset(url: string): Promise<Asset> {
  const existing = fetching.get(url);
  if (existing) return existing;
  if (fetching.size >= FETCHES) throw new Error(`Too many artifact dependencies are loading: ${url}.`);
  const flight = (async () => {
    const signal = AbortSignal.timeout(8000);
    try {
      const r = await fetch(url, { signal, mode: 'cors', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', cache: 'no-store' });
      if (r.status !== 200 || !r.body || r.url !== url) {
        void r.body?.cancel().catch(() => {});
        throw new Error(`HTTP ${r.status}`);
      }
      const mime = mimeEssence(r.headers.get('Content-Type') || '');
      if (mime !== 'text/css' && !Object.hasOwn(jsMime, mime)) {
        void r.body.cancel().catch(() => {});
        throw new Error(`unsupported MIME type ${mime || '(missing)'}`);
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
      return { bytes, mime };
    } catch (e) {
      throw new Error(`Could not fetch artifact dependency ${url} (${e instanceof Error ? e.message : String(e)}).`);
    }
  })().finally(() => fetching.delete(url));
  fetching.set(url, flight);
  return flight;
}

export interface ArtifactPinProposal { readonly url: string; readonly integrity: string; readonly asset: Asset }
export async function artifactPin(url: string, signal: AbortSignal): Promise<ArtifactPinProposal> {
  secureCrypto(url); signal.throwIfAborted();
  const asset = await withSignal(fetchAsset(url), signal);
  const integrity = await fingerprint(url, asset.bytes, '384');
  signal.throwIfAborted();
  return { url, integrity, asset };
}

const digestAlgorithm = (integrity: string) => integrity.slice(3, 6) as '256' | '384' | '512';
async function verifyDigest(url: string, integrity: string, bytes: Bytes): Promise<void> {
  if (await fingerprint(url, bytes, digestAlgorithm(integrity)) !== integrity) {
    throw new Error(`Artifact dependency integrity mismatch: ${url}.`);
  }
}

async function legacyAsset(url: string, integrity: string, signal?: AbortSignal, staged?: Asset): Promise<Asset> {
  secureCrypto(url); signal?.throwIfAborted();
  const key = storedPin(url, integrity), existing = cache.get(key);
  if (existing) { remember(key, existing); return existing; }
  // Preserve a previously verified hand-written pin even if the response
  // just fetched for another reference to this URL has changed.
  if (staged) {
    const recorded = await withSignal(diskRead(key), signal);
    if (recorded && await fingerprint(url, recorded.bytes, digestAlgorithm(integrity)) === integrity) return recorded;
    await verifyDigest(url, integrity, staged.bytes);
    return staged;
  }
  let load = loading.get(key);
  if (!load) {
    if (loading.size >= FETCHES) throw new Error(`Too many artifact dependencies are loading: ${url}.`);
    load = (async () => {
      const recorded = await diskRead(key);
      if (recorded && await fingerprint(url, recorded.bytes, digestAlgorithm(integrity)) === integrity) {
        remember(key, recorded); return recorded;
      }
      const downloaded = await fetchAsset(url);
      await verifyDigest(url, integrity, downloaded.bytes);
      remember(key, downloaded);
      await diskWrite(key, downloaded);
      return downloaded;
    })().finally(() => loading.delete(key));
    loading.set(key, load);
  }
  return withSignal(load, signal);
}

async function revisionAsset(url: string, integrity: string, record: ArtifactDependencies[string]): Promise<Asset> {
  const { data, mime } = record ?? {};
  let bytes: Bytes;
  try {
    if (typeof data !== 'string' || data.length > Math.ceil(ASSET_BYTES / 3) * 4 || /[\t\n\f\r ]/.test(data)) throw new Error();
    bytes = Uint8Array.fromBase64(data, { lastChunkHandling: 'strict' });
    if (bytes.byteLength > ASSET_BYTES) throw new Error();
  } catch { throw new Error(`Invalid stored artifact dependency bytes: ${url}.`); }
  await verifyDigest(url, integrity, bytes);
  return { bytes, mime };
}

function dependencyText(url: string, { bytes, mime }: Asset, elements: AssetUse[]): string {
  if (elements.some(({ kind }) => kind === 'script' ? !Object.hasOwn(jsMime, mime) : mime !== 'text/css')) {
    throw new Error(`Unexpected artifact dependency MIME type ${mime || '(missing)'}: ${url}.`);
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

function inlineAsset(el: Element, kind: Kind, text: string, loaderNeeded: boolean): void {
  const doc = el.ownerDocument;
  const inline = doc.createElement(kind);
  for (const attr of el.attributes) {
    if (!['href', 'src', 'rel', 'integrity', 'crossorigin', 'referrerpolicy', 'fetchpriority'].includes(attr.name)) inline.setAttributeNode(attr.cloneNode() as Attr);
  }
  if (!loaderNeeded) {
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

type AssetUse = { el: Element; kind: Kind; module: boolean; template: boolean };
type Pin = { url: string; integrity: string | null; elements: AssetUse[] };
type Admission = {
  root: HTMLHtmlElement;
  pins: Map<string, Pin>;
  locals: Map<string, { url: string; text: string; integrity: string | null; elements: AssetUse[] }>;
  urls: { el: Element; attr: string; path: string; text: string }[];
};

/** Inert parsing and declaration checks precede any network access. */
export function inspectArtifactHtml(html: string, files: ArtifactFiles | undefined, offerPins = false): Admission {
  if (!html.isWellFormed()) throw new Error('Artifact HTML is not well-formed Unicode.');
  if (files) for (const [path, { text }] of Object.entries(files)) {
    if (!text.isWellFormed()) throw new Error(`Artifact file is not well-formed Unicode: ${path}.`);
  }
  const root = readArtifactHtml(html);
  const pins: Admission['pins'] = new Map(), locals: Admission['locals'] = new Map();
  const urls: Admission['urls'] = [];
  const selector = 'script, link, style, template' + (files ? ', [src], [href]' : '');
  const stack = [root.querySelectorAll(selector).values()];
  while (stack.length) {
    const { value: el, done } = stack.at(-1)!.next();
    if (done) { stack.pop(); continue; }
    if (el.closest('noscript')) continue;
    if (el.localName === 'template' && el.namespaceURI === HTML_NS) {
      if (el.hasAttribute('shadowrootmode')) throw new Error('Declarative shadow templates are not supported in artifacts.');
      stack.push((el as HTMLTemplateElement).content.querySelectorAll(selector).values());
    }
    if (el.localName === 'style') checkStyleImports(el.textContent ?? '', 'an inline stylesheet');
    if (el.localName === 'script' && el.namespaceURI !== HTML_NS) {
      const url = el.getAttribute('href') ?? el.getAttributeNS('http://www.w3.org/1999/xlink', 'href');
      if (url !== null) throw new Error(`External SVG script is not supported: ${url}.`);
    }
    const external = artifactExternalSource(el);
    if (!external) {
      if (files) for (const attr of ['src', 'href']) {
        const url = el.getAttribute(attr);
        const local = url && packageFile(files, url);
        if (local) urls.push({ el, attr, ...local });
      }
      continue;
    }
    const { url, kind } = external, integrity = el.getAttribute('integrity');
    const type = el.getAttribute('type')?.trim().toLowerCase() ||
      (kind === 'script' && !el.hasAttribute('type') && el.getAttribute('language') ? 'text/' + el.getAttribute('language')!.toLowerCase() : '');
    const module = kind === 'script' && type === 'module';
    if (kind === 'script') {
      for (const attr of ['async', 'defer', 'nomodule']) if (el.hasAttribute(attr)) {
        throw new Error(`Artifact external scripts do not support ${attr}: ${url}.`);
      }
      if (type && !module && !Object.hasOwn(jsMime, type)) throw new Error(`Unsupported artifact script type ${type}: ${url}.`);
    } else if ((type && type !== 'text/css') || /(?:^|[\t\n\f\r ])alternate(?:$|[\t\n\f\r ])/i.test(el.getAttribute('rel') || '') || el.hasAttribute('disabled')) {
      throw new Error(`Unsupported artifact stylesheet declaration: ${url}.`);
    }
    if (integrity !== null) requireIntegrity(url, integrity);
    const use = { el, kind, module, template: stack.length > 1 };
    const local = packageFile(files, url);
    if (local) {
      const key = storedPin(local.path, integrity ?? '');
      const existing = locals.get(key);
      if (existing) existing.elements.push(use);
      else locals.set(key, { url, text: local.text, integrity, elements: [use] });
      continue;
    }
    if (!artifactCdnUrl(url)) throw new Error(`Artifact dependency not on the CDN allow-list: ${url || '(empty URL)'}.`);
    if (integrity === null && !offerPins) requireIntegrity(url, '');
    const key = storedPin(url, integrity ?? ''), existing = pins.get(key);
    if (existing) existing.elements.push(use);
    else {
      if (pins.size >= PIN_LIMIT) throw new Error(`Too many artifact dependencies: ${url}.`);
      pins.set(key, { url, integrity, elements: [use] });
    }
  }
  return { root, pins, locals, urls };
}

type ResolvePins = { stored?: ArtifactDependencies; allowFetch: boolean; proposals?: readonly ArtifactPinProposal[] };
async function admit(scan: Admission, signal: AbortSignal | undefined, { stored, allowFetch, proposals }: ResolvePins, dependencies?: ArtifactDependencies) {
  signal?.throwIfAborted();
  let chars = 0;
  const debit = (length: number, url: string) => {
    chars += length;
    if (chars > INLINE_CHARS) throw new Error(`Artifact inline resource limit exceeded at ${url}.`);
  };
  const useAsset = (url: string, text: string, elements: AssetUse[]) => {
    if (elements.some(e => e.kind === 'style')) checkStyleImports(text, url);
    for (const { el, kind, template, module } of elements) {
      const loaderNeeded = (kind === 'script' ? /<!--|<\/script|[\r\0]/i : /<\/style|[\r\0]/i).test(text);
      if (loaderNeeded && (template || module)) throw new Error(`Artifact dependency cannot be inlined in a template or module: ${url}.`);
      debit(text.length, url);
      if (!dependencies) inlineAsset(el, kind, text, loaderNeeded);
    }
  };
  for (const { url, text, integrity, elements } of scan.locals.values()) {
    signal?.throwIfAborted();
    if (integrity !== null) await verifyDigest(url, integrity, new TextEncoder().encode(text));
    useAsset(url, text, elements);
  }
  if (scan.urls.length) {
    const urls = new Map<string, string | number>();
    for (const { el, attr, path, text } of scan.urls) {
      let data = urls.get(path);
      if (data === undefined) {
        const ext = path.split('.').pop()!.toLowerCase();
        const prefix = `data:${Object.hasOwn(assetMime, ext) ? assetMime[ext] : 'text/plain'};base64,`;
        const bytes = new TextEncoder().encode(text);
        urls.set(path, data = dependencies ? prefix.length + Math.ceil(bytes.length / 3) * 4 : prefix + bytes.toBase64());
      }
      debit(typeof data === 'string' ? data.length : data, path);
      if (typeof data === 'string') el.setAttribute(attr, data);
    }
  }
  if (!scan.pins.size) return;
  const staged = proposals && new Map(proposals.map(pin => [pin.url, pin]));
  const persisted = new Map<string, Promise<Asset>>();
  await Promise.all(Array.from(scan.pins.values(), async ({ url, integrity, elements }) => {
    if (integrity === null) throw new Error(`Artifact dependency needs integrity: ${url}.`);
    const proposal = staged?.get(url);
    let asset: Asset, record: ArtifactDependencies[string] | undefined;
    if (stored && Object.hasOwn(stored, integrity)) {
      record = stored[integrity];
      let verified = persisted.get(integrity);
      if (!verified) persisted.set(integrity, verified = revisionAsset(url, integrity, record));
      asset = await verified;
    } else if (proposal?.integrity === integrity) asset = proposal.asset;
    else {
      if (!allowFetch) throw new Error(`No stored bytes for artifact dependency: ${url}.`);
      asset = await legacyAsset(url, integrity, signal, proposal?.asset);
    }
    signal?.throwIfAborted();
    useAsset(url, dependencyText(url, asset, elements), elements);
    if (dependencies) {
      const prior = dependencies[integrity];
      if (prior) {
        if (prior.mime !== asset.mime) throw new Error(`Conflicting MIME types for artifact dependency: ${url}.`);
      } else dependencies[integrity] = record ?? { mime: asset.mime, data: asset.bytes.toBase64() };
    }
  }));
}

export async function prepareArtifactHtml(html: string, files: ArtifactFiles | undefined, stored: ArtifactDependencies | undefined, signal: AbortSignal): Promise<HTMLHtmlElement> {
  const scan = inspectArtifactHtml(html, files);
  await admit(scan, signal, { stored, allowFetch: stored === undefined });
  return scan.root;
}

export async function admitArtifactPublication(scan: Admission, signal: AbortSignal | undefined, pins: ResolvePins): Promise<ArtifactDependencies> {
  const dependencies: ArtifactDependencies = {};
  await admit(scan, signal, pins, dependencies);
  return dependencies;
}
