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
const TEXT_SCANNED = 4096;             // code units of link text searched for addresses
const LABEL_NODES = 2000;              // nodes visited to read one link's text
const ADDRESS_REVIEWED = 8192;         // code units of a target parsed for its hosts
const RECIPIENTS = 16;                 // mailto: recipients read and shown
const DIRECTION = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/;

export interface MailLink {
  readonly text: string;               // visible text or image alt, whitespace collapsed, clipped
  readonly incomplete: boolean;        // the text was longer or deeper than was read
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
const collapse = (text: string) => text.slice(0, TEXT_SCANNED).replace(/\s+/g, ' ').trim();

// The link's text as its descendants give it, skipping hidden ones, or the first image's alt.
// Bounded by nodes visited and characters read; a label cut short is incomplete. CSS can still hide
// text that is read here, which is why every row shows the real address.
function visibleText(e: Element): { text: string; complete: boolean } {
  if (e.localName === 'area') return { text: collapse(e.getAttribute('alt') ?? ''), complete: true };
  let text = '', alt: string | undefined, visits = 0, complete = true;
  let node: Node | null = e.firstChild;
  while (node) {
    if (++visits > LABEL_NODES || text.length >= TEXT_SCANNED) { complete = false; break; }
    let descend = false;
    if (node.nodeType === Node.TEXT_NODE || node.nodeType === Node.CDATA_SECTION_NODE) text += (node as CharacterData).data.slice(0, TEXT_SCANNED - text.length);
    else if (node.nodeType === Node.ELEMENT_NODE && !(node as Element).hasAttribute('hidden')) {
      if (alt === undefined && (node as Element).localName === 'img') alt = (node as Element).getAttribute('alt') ?? undefined;
      descend = true;
    }
    if (descend && node.firstChild) { node = node.firstChild; continue; }
    while (node && node !== e && !node.nextSibling) node = node.parentNode;
    node = !node || node === e ? null : node.nextSibling;
  }
  return { text: collapse(text) || (complete ? collapse(alt ?? '') : ''), complete };
}

// A host name in ASCII, as the URL parser gives it (IDNA to punycode, lower case), without a final dot.
// Both sides of the comparison go through this, so they are canonical in the same way.
function asciiHost(name: string): string | undefined {
  if (!name || /[/?#@\\\s]/.test(name)) return;
  try { return new URL('http://' + name + '/').hostname.replace(/\.$/, '') || undefined; } catch { return; }
}
// A bare token is a host when the URL parser accepts it and it looks like one: an IP address, or a
// dotted name whose last label is letters or punycode (so "3.14" and "e.g" are prose).
function bareHost(candidate: string): string | undefined {
  const ascii = asciiHost(candidate);
  if (!ascii) return;
  if (ascii.startsWith('[') || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(candidate.replace(/\.$/, ''))) return ascii;
  return /^[^.]+(?:\.[^.]+)+$/.test(ascii) && /\.(?:[a-z]{2,63}|xn--[a-z\d-]{1,59})$/.test(ascii) ? ascii : undefined;
}

/** The hosts that link text names: URLs with a scheme, addresses (user@host) and dotted domain names. */
export function textHosts(text: string): string[] {
  // Read the text as a person sees it: compatibility forms folded (fullwidth letters, ideographic
  // full stops), invisible format characters dropped, control characters as spaces.
  const seen = text.slice(0, TEXT_SCANNED).normalize('NFKC').replace(/[。．｡]/g, '.')
    .replace(/\p{Cc}/gu, ' ').replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, '');
  const hosts = new Set<string>();
  // Bracketed IPv6 addresses first; elsewhere brackets are punctuation.
  for (const [v6] of seen.matchAll(/\[[\da-f:.]+\]/gi)) {
    const ascii = asciiHost(v6);
    if (ascii && hosts.size < 16) hosts.add(ascii);
  }
  for (const raw of seen.split(/[\s<>()[\]{}"'`,;|\u00ab\u00bb\u2018-\u201f\u2039\u203a\u300c-\u300f]+/)) {
    const token = raw.replace(/^[.:!?*]+|[.,:;!?*]+$/g, '');
    if (!token) continue;
    let ascii: string | undefined;
    if (/^(?:[a-z][a-z\d+.-]*:)?\/\//i.test(token)) {
      // A URL, or a scheme-relative //host: the parser isolates the authority.
      try { ascii = asciiHost(new URL(token.startsWith('//') ? 'http:' + token : token).hostname); } catch {}
    } else {
      // The authority ends at the first / ? or #; only an @ inside it names a user.
      const authority = token.split(/[/?#]/)[0], at = authority.lastIndexOf('@');
      const host = authority.slice(at + 1).replace(/:\d{1,5}$/, '');
      ascii = at > 0 ? asciiHost(host) : at < 0 ? bareHost(host) : undefined;
    }
    if (ascii) hosts.add(ascii);
    if (hosts.size >= 16) break;
  }
  return [...hosts];
}

const bare = (host: string) => host.replace(/^www\./, '');
const names = (list: readonly string[], host: string) => list.some(h => bare(h) === bare(host));

/** One Links row for a removed target. */
export function mailLink({ element, href }: MailTarget): MailLink {
  const label = visibleText(element), text = clip(label.text, LINK_TEXT_LIMIT), named = textHosts(label.text);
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
    const recipients = path.split(',', RECIPIENTS + 1);
    hosts = [...new Set(recipients.slice(0, RECIPIENTS).map(a => asciiHost(a.slice(a.lastIndexOf('@') + 1).trim()) ?? '').filter(Boolean))];
    if (recipients.length > RECIPIENTS) note = `More than ${RECIPIENTS} recipients; the address is not reviewed or copied.`;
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
  if (named.length && DIRECTION.test(label.text)) warnings.push('The link text contains direction controls, which can reorder what it shows.');
  return { text, incomplete: !label.complete, href, hosts, textHosts: named, mismatch: warnings.length > 0, warnings, action, address, note };
}

export function mismatchWarning(link: MailLink): string { return link.warnings.join(' '); }

export interface LinksContext { source: () => LinkSource; permitted: () => boolean; life: () => AbortSignal }

/** Render the Links list for removed targets into a list element. */
export function renderMailLinks(heading: HTMLElement, list: HTMLElement, targets: readonly MailTarget[], ctx: LinksContext): void {
  heading.textContent = targets.length === 1 ? '1 link' : `${targets.length} links`;
  const rows: HTMLElement[] = [];
  for (const target of targets.slice(0, LINK_ROW_LIMIT)) {
    const link = mailLink(target), row = el('li', 'mail-link');
    const text = el('div', 'mail-link-text');
    text.append(link.text ? isolatedText(link.text) : el('em', null, 'No link text'));
    if (link.incomplete) { row.dataset.incomplete = 'true'; text.append(el('em', null, ' (link text incomplete: only its start was read)')); }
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
