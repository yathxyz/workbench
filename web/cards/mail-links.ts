import { copyText } from '../board/connection';
import { el, isolatedText, visibleControls } from '../core/dom';
import { chooseLink, openableLink, type LinkSource } from './artifact-link';
import type { MailTarget } from './mail';

// ------------------------------------------------------------------ the Links list of an HTML mail
// The mail frame's anchors have no targets: the host lists the removed targets beside it. Every
// string here comes from hostile mail and is shown as text only, bounded, with controls visible.
// Choosing a row is the first action; only a trusted click on the review dialog's Open opens an
// http(s) address. A mailto: row only copies its address. Every other target is listed, inert.

export const LINK_TEXT_LIMIT = 200;    // characters of visible text shown per row
export const LINK_ROW_LIMIT = 500;     // rows rendered; the rest are counted
const TEXT_SCANNED = 4096;             // code units of link text, white space collapsed, searched for addresses
const LABEL_NODES = 2000;              // nodes visited to read one link's text
const LABEL_WORK = 3_000_000;          // what reading one mail's link text may cost: a character is 1,
const NODE_WORK = 8, HOST_WORK = 64;   // a node or a piece of a word 8, a host name 64 and its length
const ADDRESS_REVIEWED = 8192;         // code units of a target parsed for its hosts
const RECIPIENTS = 16;                 // mailto: recipients read and shown
const LABEL_HOSTS = 16;                // hosts looked for in one link's text
const DIRECTION = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/, OVERRIDE = /[\u202d\u202e]/;

export interface MailLink {
  readonly text: string;               // the text the reader sees, whitespace collapsed, clipped
  readonly incomplete: boolean;        // the text was longer or deeper than was read, or not to be known without its layout
  readonly href: string;               // the target as the mail wrote it
  readonly hosts: readonly string[];   // the target's hosts in ASCII (punycode)
  readonly textHosts: readonly string[];   // hosts the text names, in ASCII
  readonly mismatch: boolean;          // the text names a host the target does not go to, or hides its direction
  readonly warnings: readonly string[];
  readonly action: 'open' | 'copy' | 'none';
  readonly address?: string;           // a mailto: row's address, to copy
  readonly note: string;               // why the row is inert, or a warning about the address
}

export const clip = (text: string, limit: number): string => {
  const chars = Array.from(text.slice(0, limit * 2 + 2));
  return chars.length > limit ? chars.slice(0, limit).join('') + '…' : text;
};

/** What reading the link text of one mail may still cost: characters, nodes and host names. Spent, every further row is incomplete. */
export class LabelWork {
  private left = LABEL_WORK;
  private readonly judged = new Map<string, string | undefined>();
  private readonly hosts = new Map<Element, boolean>();
  get spent(): boolean { return this.left <= 0; }
  spend(cost: number): boolean { this.left -= cost; return !this.spent; }
  /** asciiHost, once for each distinct name. */
  host(name: string): string | undefined {
    if (!this.judged.has(name)) {
      if (!this.spend(HOST_WORK + name.length)) return;
      this.judged.set(name, asciiHost(name));
    }
    return this.judged.get(name);
  }
  /** Whether a declared shadow tree decides where the element's children stand, looked up once for each. */
  shadowed(e: Element): boolean {
    if (e instanceof HTMLFormElement) return false;   // can have none
    let is = this.hosts.get(e);
    if (is === undefined) this.hosts.set(e, is = Array.from(e.children).some(c => c.localName === 'template' && c.hasAttribute('shadowrootmode')));
    return is;
  }
}

// Elements that stand on lines or in cells of their own, so their text does not touch its neighbours'.
const APART = new Set(('address article aside blockquote br button caption center dd details dialog dir div dl dt fieldset figcaption figure footer form ' +
  'h1 h2 h3 h4 h5 h6 header hr legend li listing main menu nav ol optgroup option p plaintext pre search section select summary table tbody td text textarea tfoot th thead tr ul xmp').split(' '));
// Elements that show nothing unless a style sheet says so, and the values of display that say how text joins.
const UNSHOWN = new Set('annotation annotation-xml datalist desc metadata noembed noframes rp script style title'.split(' '));
const DISPLAY = /^(?:none|inline|block|flow-root|list-item|table|table-(?:caption|cell|row|(?:row|header|footer)-group)|inline-(?:block|table)|(?:inline-)?(?:flex|grid))$/;
const PLAIN_BIDI = /^(?:normal|embed|isolate|plaintext)?$/;   // values of unicode-bidi that override nothing
const FIELD = /^(?:text|search|tel|url|email|number|password|button|submit|reset)$/;   // inputs that show their value
const STYLE_LENGTH = 100;         // declarations in one style attribute; `all` alone counts for more
const BLANKS = /[^\S\ufeff]+/g;   // U+FEFF counts as white space in a pattern, but shows as nothing

// Text with its white space collapsed while it is gathered, so that blanks do not use up a limit.
class Gathered {
  private readonly parts: string[] = [];
  private blank = true;
  length = 0;
  add(piece: string): void {
    const text = this.blank && piece.startsWith(' ') ? piece.slice(1) : piece;
    if (!text) return;
    this.parts.push(text); this.length += text.length; this.blank = text.endsWith(' ');
  }
  gap(): void { if (!this.blank) { this.parts.push(' '); this.length++; this.blank = true; } }
  toString(): string { return this.parts.join('').slice(0, TEXT_SCANNED).trim(); }
}

// The text an element draws by itself. A control's properties, not its attributes, hold what it shows:
// a text field drops line breaks. Remote images never load, so the reader sees their alt or title.
function drawn(e: Element, work: LabelWork): string {
  if (e instanceof HTMLInputElement) {
    if (e.type === 'image') return e.alt || e.title || e.value;
    if (!FIELD.test(e.type)) return '';
    return e.value || (work.spend(e.placeholder.length) ? e.placeholder.replace(/[\r\n]+/g, '') : '');
  }
  if (e instanceof HTMLTextAreaElement) return e.firstChild ? '' : e.placeholder;
  if (e instanceof HTMLOptionElement || e instanceof HTMLOptGroupElement) return e.getAttribute('label') ?? '';
  if (e.localName !== 'img' && e.localName !== 'area') return '';
  return e.getAttribute('alt') ?? e.getAttribute('title') ?? '';
}

// The names of its fields hide a form's own properties; these are read past them.
const past = <T>(type: { prototype: object }, key: string) => { const get = Object.getOwnPropertyDescriptor(type.prototype, key)!.get!; return (node: Node): T => get.call(node); };
const firstChild = past<Node | null>(Node, 'firstChild'), parentElement = past<Element | null>(Node, 'parentElement'), styleOf = past<CSSStyleDeclaration>(HTMLElement, 'style');

// An element's own style. Looking a property up costs as much as there are declarations.
function ownStyle(e: Element, work: LabelWork): CSSStyleDeclaration | undefined {
  const style = e instanceof HTMLFormElement ? styleOf(e) : e.hasAttribute('style') ? (e as HTMLElement).style as CSSStyleDeclaration | undefined : undefined;
  if (style) work.spend(style.length);
  return style;
}

// The link's text as the reader sees it: `shown` without the parts that `hidden` or their own style
// hides, `all` with them, because a style sheet can show them. Bounded by nodes and characters; a
// label cut short is incomplete. So is one that only its layout could tell: with a hidden part, a slot
// or a declared shadow tree, a display that depends on something else, or an override of its direction.
// `turned` tells of a direction of its own, which can only reorder an address. A style sheet can still
// hide, move or add text, which is why every row shows the real address.
function linkText(link: Element, work: LabelWork): { shown: string; all: string; complete: boolean; turned: boolean } {
  const shown = new Gathered(), all = new Gathered(), { ELEMENT_NODE, TEXT_NODE, CDATA_SECTION_NODE } = Node;
  let nodes = 0, room = true, whole = true, turned = false;
  const put = (data: string, hidden: boolean) => {
    for (let at = 0; room && at < data.length; at += TEXT_SCANNED) {
      const piece = data.slice(at, at + TEXT_SCANNED), text = piece.replace(BLANKS, ' ');
      all.add(text); if (!hidden) shown.add(text);
      room = work.spend(piece.length) && all.length <= TEXT_SCANNED;
    }
  };
  const gap = (hidden: boolean) => { all.gap(); if (!hidden) shown.gap(); };
  const read = (node: Node, hidden: boolean) => {
    room &&= ++nodes <= LABEL_NODES && work.spend(NODE_WORK);
    if (!room) return;
    const type = node.nodeType;
    if (type === TEXT_NODE || type === CDATA_SECTION_NODE) return put((node as CharacterData).data, hidden);
    if (node instanceof HTMLFormElement) {
      whole = false; gap(hidden);
      for (let child = firstChild(node); child && room; child = child.nextSibling) read(child, hidden);
      return gap(hidden);
    }
    if (type !== ELEMENT_NODE) return;
    const e = node as HTMLElement, name = e.localName;
    let inside: Node = e, apart = APART.has(name), own = '', unseen = UNSHOWN.has(name) || name === 'dialog' && !e.hasAttribute('open');
    if (name === 'slot' || name === 'bdo') whole = false;
    if (e.hasAttributes()) {
      const style = ownStyle(e, work), display = style?.display;
      if (style && (style.length > STYLE_LENGTH || !PLAIN_BIDI.test(style.unicodeBidi) || display && e !== link && !DISPLAY.test(display))) whole = false;
      if (style?.direction) turned = true;
      unseen = display ? display === 'none' : unseen || e.hasAttribute('hidden') || e.hasAttribute('popover');
      if (display && !unseen && name !== 'br') apart = display !== 'inline' && display !== 'contents';
      own = drawn(e, work);
    }
    if (name === 'template' && e instanceof HTMLTemplateElement) {
      if (!e.hasAttribute('shadowrootmode')) return;   // never shown
      whole = false; inside = e.content;
    }
    apart ||= !!own || inside !== e;
    if (unseen && e !== link) { hidden = true; if (apart || e.firstChild) whole = false; }
    if (apart) gap(hidden);
    put(own, hidden);
    for (let child = inside.firstChild; child && room; child = child.nextSibling) read(child, hidden);
    if (apart) gap(hidden);
  };
  read(link, false);
  // An override that stands around the link turns its text too, and a shadow tree around it can hold one.
  for (let e = parentElement(link); e && room && whole && work.spend(1); e = parentElement(e))
    if (e.localName === 'bdo' || work.shadowed(e) || !PLAIN_BIDI.test(ownStyle(e, work)?.unicodeBidi ?? '')) whole = false;
  return { shown: shown.toString(), all: all.toString(), complete: room && whole, turned };
}

// A host name in ASCII, as the URL parser gives it (IDNA to punycode, lower case), without a final dot.
// Both sides of the comparison go through this, so they are canonical in the same way.
function asciiHost(name: string): string | undefined {
  if (!name || /[/?#@\\\s]/.test(name)) return;
  try { return new URL('http://' + name + '/').hostname.replace(/\.$/, '') || undefined; } catch { return; }
}
// A bare name is a host when the URL parser accepts it and it looks like one: an IPv4 address, or a
// dotted name whose last label is letters or punycode (so "3.14" and "e.g" are prose).
function bareHost(name: string, work: LabelWork): string | undefined {
  const ascii = name.includes('.') ? work.host(name) : undefined;
  if (!ascii || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(name.replace(/\.$/, ''))) return ascii;
  return /^[^.]+(?:\.[^.]+)+$/.test(ascii) && /\.(?:[a-z]{2,63}|xn--[a-z\d-]{1,59})$/.test(ascii) ? ascii : undefined;
}

// The hosts one word names. A URL names the host of its authority; a user name before it can look
// like one. Any other word is read piece by piece: a colon or slash may stand before a host as well as
// after it, and only what follows a host and a slash is its path. user@host is an address.
function wordHosts(word: string, work: LabelWork): string[] {
  const authority = /^(?:[a-z][a-z\d+.-]*:)?\/\/([^/?#\\]*)/i.exec(word)?.[1];
  if (authority) {
    const at = authority.lastIndexOf('@'), host = work.host(authority.slice(at + 1).replace(/:\d*$/, ''));
    if (host) return [host, ...authority.slice(0, Math.max(0, at)).split(/[:@]/).map(name => bareHost(name, work)).filter(h => h !== undefined)];
  }
  const found: string[] = [];
  for (let rest = word; rest && work.spend(NODE_WORK);) {
    const piece = /^[^:/?#\\]*/.exec(rest)![0], after = rest.slice(piece.length), at = piece.lastIndexOf('@');
    const names = at > 0 ? [work.host(piece.slice(at + 1))] : at < 0 ? piece.split(/[&=+$!*~%^]+/).map(name => bareHost(name, work)) : [];
    const hosts = names.filter(h => h !== undefined);
    found.push(...hosts);
    if (hosts.length && /^(?::\d{1,5})?(?:[/?#\\]|$)/.test(after)) break;
    rest = after.slice(1);
  }
  return found;
}

/** The hosts that link text names: URLs with a scheme, addresses (user@host) and dotted domain names. `cut` is called when there are more than are read. */
export function textHosts(text: string, work = new LabelWork(), cut = () => {}): string[] {
  // Read the text as a person sees it: compatibility forms folded (fullwidth letters, ideographic
  // full stops), invisible format characters dropped, control and blank characters as spaces.
  const seen = text.slice(0, TEXT_SCANNED).normalize('NFKC').replace(/[。．｡]/g, '.')
    .replace(/[\p{Cc}\u115f\u1160\u2800]/gu, ' ').replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, '');
  const hosts = new Set<string>();
  if (!work.spend(seen.length)) return [];
  // Bracketed IPv6 addresses first; elsewhere brackets are punctuation.
  for (const [v6] of seen.matchAll(/\[[\da-f:.]+\]/gi)) {
    const ascii = work.host(v6);
    if (!ascii) continue;
    if (hosts.size >= LABEL_HOSTS) { cut(); break; }
    hosts.add(ascii);
  }
  // A comma, semicolon or bar separates words, but in the path of a URL only before another address.
  const words = seen.split(/[\s<>()[\]{}"'`\u00ab\u00bb\u2012-\u2022\u2039\u203a\u300c-\u300f]+|\.{2,}/).flatMap(chunk =>
    chunk.split(/^(?:(?:[a-z][a-z\d+.-]*:)?\/\/|www\.)[^/?#\\,;|]+[/?#\\](?![,;|])/i.test(chunk) ? /[,;|](?=[a-z][a-z\d+.-]*:|\/\/|www\.)/i : /[,;|]+/));
  for (const raw of words) {
    if (!/[.@/]/.test(raw)) continue;   // names no host
    if (work.spent) break;
    const word = raw.replace(/^[.:!?*]+|(?<![.,:;!?*])[.,:;!?*]+$/g, '');
    for (const host of wordHosts(word, work)) if (!hosts.has(host)) { if (hosts.size >= LABEL_HOSTS) { cut(); return [...hosts]; } hosts.add(host); }
  }
  return [...hosts];
}

// The host of a mail address as the URL parser reads it, and whether it is written that way: any capitals
// and letters outside ASCII, but no port, final dot or other number base.
function mailHost(address: string): { host?: string; plain: boolean } {
  const raw = address.slice(address.lastIndexOf('@') + 1).trim(), host = asciiHost(raw);
  return { host, plain: !raw.endsWith('.') && (/^[\x21-\x7e]+$/.test(raw) ? raw.toLowerCase() === host : raw === raw.normalize('NFKC') && /^[\p{L}\p{M}\p{N}.-]+$/u.test(raw)) };
}

const bare = (host: string) => host.replace(/^www\./, '');
const names = (list: readonly string[], host: string) => list.some(h => bare(h) === bare(host));

/** One Links row for a removed target. The rows of one mail share its work. */
export function mailLink({ element, href }: MailTarget, work = new LabelWork()): MailLink {
  const label = linkText(element, work), text = clip(label.shown || label.all, LINK_TEXT_LIMIT);
  // A site counts whether or not a hidden part is read with it.
  let cut = false;
  const named = [...new Set([label.shown, label.all].flatMap((read, i, both) => i && read === both[0] ? [] : textHosts(read, work, () => { cut = true; })))];
  let url: URL | undefined;
  // A target is parsed for its hosts only up to a bound; past it the row is listed, not reviewed.
  if (href.length <= ADDRESS_REVIEWED) try { url = new URL(href); } catch {}
  let hosts: string[] = [], action: MailLink['action'] = 'none', address: string | undefined, note = '';
  if (href.length > ADDRESS_REVIEWED) note = `The address is over ${ADDRESS_REVIEWED} characters; it is not reviewed, opened or copied.`;
  else if (!url) note = 'Not an absolute address; it is never opened.';
  else if (url.protocol === 'http:' || url.protocol === 'https:') {
    hosts = [asciiHost(url.hostname) ?? url.hostname];
    if (openableLink(href)) action = 'open';
    else if (url.username || url.password) note = 'The address carries a user name or password; it is not opened.';
    else note = 'The address is too long to open.';
  } else if (url.protocol === 'mailto:') {
    let path = url.pathname;
    try { path = decodeURIComponent(path); } catch {}
    // Mail programs separate recipients with a comma or a semicolon.
    const recipients = path.split(/[,;]/, RECIPIENTS + 1), read = recipients.slice(0, RECIPIENTS).filter(a => a.trim());
    hosts = [...new Set(read.map(a => mailHost(a).host).filter(h => h !== undefined))];
    if (recipients.length > RECIPIENTS) note = `More than ${RECIPIENTS} recipients; the address is not reviewed or copied.`;
    else if (!read.length) note = 'The address names no recipient before its options; it is not copied.';
    else if (!read.every(a => /^[^@]+@[^@]+$/.test(a) && mailHost(a).host && mailHost(a).plain)) note = 'Not every recipient is one mail address; the address is not copied.';
    else if (/^[^\s\p{C}"<>\\]{1,1024}$/u.test(path)) { action = 'copy'; address = path; }
    else note = 'The address has spaces or control characters; it is not copied.';
  } else {
    if (url.hostname) hosts = [asciiHost(url.hostname) ?? url.hostname];
    note = `A ${clip(url.protocol, 40)} link; only http, https and mailto links can be used.`;
  }
  const warnings: string[] = [];
  const unnamed = named.filter(h => !names(hosts, h));
  if (unnamed.length) warnings.push(`The link text names ${unnamed.join(', ')}, but the link goes to ${hosts.join(', ') || 'no host'}.`);
  // A mailto: label that names recipients must name every recipient's host.
  const extra = url?.protocol === 'mailto:' && named.length ? hosts.filter(h => !names(named, h)) : [];
  if (extra.length) warnings.push(`The address also goes to ${extra.join(', ')}, which the link text does not name.`);
  const override = OVERRIDE.test(label.all), dotted = named.length > 0 || (override || label.turned) && /[.\u3002]|\/\//.test(label.all.normalize('NFKC'));
  // An override can write a site backwards, so any dot or `//` will do.
  if (DIRECTION.test(label.all) && (named.length || override && dotted)) warnings.push('The link text contains direction controls, which can reorder what it shows.');
  return { text, incomplete: !label.complete || override || label.turned && dotted || cut || work.spent, href, hosts, textHosts: named, mismatch: warnings.length > 0, warnings, action, address, note };
}

export function mismatchWarning(link: MailLink): string { return link.warnings.join(' '); }

export interface LinksContext { source: () => LinkSource; permitted: () => boolean; life: () => AbortSignal }

/** Render the Links list for removed targets into a list element. */
export function renderMailLinks(heading: HTMLElement, list: HTMLElement, targets: readonly MailTarget[], ctx: LinksContext): void {
  heading.textContent = targets.length === 1 ? '1 link' : `${targets.length} links`;
  const rows: HTMLElement[] = [], work = new LabelWork();
  for (const target of targets.slice(0, LINK_ROW_LIMIT)) {
    const link = mailLink(target, work), row = el('li', 'mail-link');
    const text = el('div', 'mail-link-text');
    text.append(link.text ? isolatedText(link.text) : el('em', null, 'No link text'));
    if (link.incomplete) { row.dataset.incomplete = 'true'; text.append(el('em', null, ' (link text incomplete: the mail can show more or other text)')); }
    // The full target, in a bounded scrolling box: the mail's 2 MiB cap bounds it.
    const address = el('div', 'mail-link-address');
    address.append(isolatedText(link.href, 'ltr'));
    if (link.href.length > 300) address.append(` (${link.href.length} characters)`);
    const host = el('div', 'mail-link-host', 'Host: ' + (link.hosts.map(h => visibleControls(h)).join(', ') || 'none'));
    row.append(text, address, host);
    const warning = mismatchWarning(link);
    if (warning) {
      row.dataset.mismatch = 'true';
      row.append(el('p', 'mail-link-warning', 'Check this link: ' + visibleControls(warning)));
    }
    if (link.note) row.append(el('p', 'mail-link-note', link.note));
    if (link.action === 'open') {
      const open = el('button', 'tb', 'Open…'); open.type = 'button';
      open.onclick = event => chooseLink(event, link.href, ctx.source(), ctx.permitted, ctx.life(), warning);
      row.append(open);
    } else if (link.action === 'copy') {
      const copy = el('button', 'tb', 'Copy address'); copy.type = 'button';
      copy.onclick = event => { if (event.isTrusted && ctx.permitted()) copyText(link.address!); };
      row.append(copy);
    }
    rows.push(row);
  }
  list.replaceChildren(...rows);
  if (targets.length > LINK_ROW_LIMIT) list.append(el('li', 'mail-link-more', `${targets.length - LINK_ROW_LIMIT} more links are not listed.`));
}
