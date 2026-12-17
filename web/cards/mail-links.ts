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
const ADDRESS_SHOWN = 300;             // characters of an address shown in a row; the dialog shows all of it
const TEXT_SCANNED = 4096;             // code units of link text searched for addresses

export interface MailLink {
  readonly text: string;               // visible text or image alt, whitespace collapsed, clipped
  readonly href: string;               // the target as the mail wrote it
  readonly hosts: readonly string[];   // the target's hosts in ASCII (punycode)
  readonly textHosts: readonly string[];   // hosts the text names, in ASCII
  readonly mismatch: boolean;          // the text names a host the target does not go to
  readonly action: 'open' | 'copy' | 'none';
  readonly address?: string;           // a mailto: row's address, to copy
  readonly note: string;               // why the row is inert, or a warning about the address
}

export const clip = (text: string, limit: number): string => {
  const chars = Array.from(text.slice(0, limit * 2 + 2));
  return chars.length > limit ? chars.slice(0, limit).join('') + '…' : text;
};
const collapse = (text: string) => text.slice(0, TEXT_SCANNED).replace(/\s+/g, ' ').trim();

function visibleText(e: Element): string {
  if (e.localName === 'area') return collapse(e.getAttribute('alt') ?? '');
  return collapse(e.textContent ?? '') || collapse(e.querySelector('img[alt]')?.getAttribute('alt') ?? '');
}

// A host name in ASCII, as the URL parser gives it (IDNA to punycode, lower case), without a final dot.
function asciiHost(name: string): string | undefined {
  try { return new URL('http://' + name + '/').hostname.replace(/\.$/, '') || undefined; } catch { return; }
}
const DOMAIN = /^(?:[\p{L}\p{N}](?:[\p{L}\p{N}-]{0,62}[\p{L}\p{N}])?\.)+\p{L}{2,63}\.?$/u;

/** The hosts that link text names: URLs with a scheme, addresses (user@host) and dotted domain names. */
export function textHosts(text: string): string[] {
  // Read the text as a person sees it: compatibility forms folded (fullwidth letters, ideographic
  // full stops), invisible format characters dropped, control characters as spaces.
  const seen = text.slice(0, TEXT_SCANNED).normalize('NFKC').replace(/[。．｡]/g, '.')
    .replace(/\p{Cc}/gu, ' ').replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, '');
  const hosts = new Set<string>();
  for (const raw of seen.split(/[\s<>()[\]{}"'`,;|]+/)) {
    const token = raw.replace(/^[.:!?*]+|[.,:;!?*]+$/g, '');
    if (!token) continue;
    let name: string | undefined;
    if (/^[a-z][a-z\d+.-]*:\/\//i.test(token)) {
      try { name = new URL(token).hostname || undefined; } catch {}
    } else {
      const candidate = (token.includes('@') ? token.slice(token.lastIndexOf('@') + 1) : token).split(/[/?#]/)[0].replace(/:\d{1,5}$/, '');
      if (DOMAIN.test(candidate)) name = candidate;
    }
    const ascii = name && asciiHost(name);
    if (ascii) hosts.add(ascii);
    if (hosts.size >= 16) break;
  }
  return [...hosts];
}

const bare = (host: string) => host.replace(/^www\./, '');

/** One Links row for a removed target. */
export function mailLink({ element, href }: MailTarget): MailLink {
  const full = visibleText(element), text = clip(full, LINK_TEXT_LIMIT), named = textHosts(full);
  let url: URL | undefined;
  try { url = new URL(href); } catch {}
  let hosts: string[] = [], action: MailLink['action'] = 'none', address: string | undefined, note = '';
  if (!url) note = 'Not an absolute address; it is never opened.';
  else if (url.protocol === 'http:' || url.protocol === 'https:') {
    hosts = [url.hostname];
    if (openableLink(href)) action = 'open';
    else if (url.username || url.password) note = 'The address carries a user name or password; it is not opened.';
    else note = 'The address is too long to open.';
  } else if (url.protocol === 'mailto:') {
    let path = url.pathname;
    try { path = decodeURIComponent(path); } catch {}
    hosts = path.split(',').map(a => asciiHost(a.slice(a.lastIndexOf('@') + 1).trim()) ?? '').filter(Boolean);
    if (/^[^\s\p{C}"<>\\]{1,1024}$/u.test(path)) { action = 'copy'; address = path; }
    else note = 'The address has spaces or control characters; it is not copied.';
  } else {
    if (url.hostname) hosts = [url.hostname];
    note = `A ${clip(url.protocol, 40)} link; only http, https and mailto links can be used.`;
  }
  const mismatch = named.some(h => !hosts.some(t => bare(t) === bare(h)));
  return { text, href, hosts, textHosts: named, mismatch, action, address, note };
}

export function mismatchWarning(link: MailLink): string {
  if (!link.mismatch) return '';
  const named = link.textHosts.filter(h => !link.hosts.some(t => bare(t) === bare(h))).join(', ');
  return `The link text names ${named}, but the link goes to ${link.hosts.join(', ') || 'no host'}.`;
}

export interface LinksContext { source: () => LinkSource; permitted: () => boolean; life: () => AbortSignal }

/** Render the Links list for removed targets into a list element. */
export function renderMailLinks(heading: HTMLElement, list: HTMLElement, targets: readonly MailTarget[], ctx: LinksContext): void {
  heading.textContent = targets.length === 1 ? '1 link' : `${targets.length} links`;
  const rows: HTMLElement[] = [];
  for (const target of targets.slice(0, LINK_ROW_LIMIT)) {
    const link = mailLink(target), row = el('li', 'mail-link');
    const text = el('div', 'mail-link-text');
    text.append(link.text ? isolatedText(link.text) : el('em', null, 'No link text'));
    const address = el('div', 'mail-link-address');
    address.append(isolatedText(clip(link.href, ADDRESS_SHOWN), 'ltr'));
    if (link.href.length > ADDRESS_SHOWN) address.append(` (${link.href.length} characters)`);
    const host = el('div', 'mail-link-host', 'Host: ' + (link.hosts.map(h => visibleControls(h)).join(', ') || 'none'));
    row.append(text, address, host);
    const warning = mismatchWarning(link);
    if (warning) {
      row.dataset.mismatch = 'true';
      row.append(el('p', 'mail-link-warning', 'Different host: ' + visibleControls(warning)));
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
