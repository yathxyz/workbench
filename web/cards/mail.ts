import { el } from '../core/dom';
import { EMBEDDING_DOC, readArtifactHtml } from './artifact-policy';

// ------------------------------------------------------------------ mail: an HTML mail part as a page
// Mail HTML is hostile. It is parsed only in an inert template document, stripped there, and
// shown in a frame with an empty sandbox (no scripts, forms, popups, modals, top navigation or
// same origin) under a policy that allows no network at all. Never assign it to host DOM.
export const MAIL_CSP = "default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; media-src 'none'; connect-src 'none'; frame-src 'none'; child-src 'none'; worker-src 'none'; form-action 'none'; base-uri 'none'; webrtc 'block'";
export const MAIL_HTML_LIMIT = 2_097_152;   // UTF-16 code units
const MAIL_ATTRIBUTES = 256;                // of one element; every look-up goes through them all
const HTML_NS = 'http://www.w3.org/1999/xhtml', XLINK_NS = 'http://www.w3.org/1999/xlink';

/** A link target removed from an `a` or `area` (HTML or SVG), in document order. */
export interface MailTarget { readonly element: Element; readonly href: string }

// The names of its fields hide a form's own methods, so an element of the mail is asked with these.
const native = Element.prototype;

// Visit the elements matching selector in document order, including the contents of every
// template: the inert parse leaves `<template shadowrootmode>` a template, but the frame
// attaches its contents as a rendered shadow tree.
function visit(root: Element, selector: string, f: (el: Element) => void): void {
  const stack = [root.querySelectorAll(`${selector}, template`).values()];
  while (stack.length) {
    const { value: e, done } = stack.at(-1)!.next();
    if (done) { stack.pop(); continue; }
    if (native.matches.call(e, selector)) f(e);
    if (e.localName === 'template' && e.namespaceURI === HTML_NS) stack.push((e as HTMLTemplateElement).content.querySelectorAll(`${selector}, template`).values());
  }
}

/** Remove what could navigate, load or nest a document outside the policy. Returns the removed link targets and how many changes were made. */
export function stripMailHtml(root: HTMLHtmlElement): { targets: MailTarget[]; changes: number } {
  let changes = 0;
  // Every link target in document order, href before xlink:href, before any subtree is removed.
  // A link or base address loads or resolves rather than links, and is not listed.
  const targets: MailTarget[] = [];
  visit(root, '*', e => {
    if (e.localName === 'link' || e.localName === 'base') return;
    const href = native.getAttribute.call(e, 'href'), xlink = native.getAttributeNS.call(e, XLINK_NS, 'href');
    if (href !== null) targets.push({ element: e, href });
    if (xlink !== null) targets.push({ element: e, href: xlink });
  });
  // Nested frames would render markup this strip never parses (srcdoc) or load it (src, data).
  visit(root, 'link, meta[http-equiv], base, iframe, frame, frameset, object, embed, portal, fencedframe', e => { native.remove.call(e); changes++; });
  // SVG animation could put a removed link target back.
  visit(root, 'set, animate', e => {
    if (!/^\s*(?:xlink:)?href\s*$/.test(native.getAttribute.call(e, 'attributeName') ?? '')) return;
    native.remove.call(e); changes++;
  });
  // Link targets on every element in every namespace (HTML, SVG, MathML), and form targets.
  visit(root, '*', e => {
    for (const [ns, name] of [[null, 'href'], [XLINK_NS, 'href'], [null, 'action'], [null, 'formaction']] as const) {
      if (native.hasAttributeNS.call(e, ns, name)) { native.removeAttributeNS.call(e, ns, name); changes++; }
    }
  });
  return { targets, changes };
}

// Two things a parse does not give back although every element stays the same: a carriage return from
// a character reference is read as a line feed the next time, and a line feed that begins a pre,
// textarea or listing is dropped. Write both so that the next parse gives this tree.
function settleLines(root: HTMLHtmlElement): void {
  const roots: Node[] = [root], lines = (text: string) => text.replace(/\r\n?/g, '\n');
  for (let top; (top = roots.pop());) {
    const walk = root.ownerDocument.createTreeWalker(top, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
    for (let node: Node | null = top; node; node = walk.nextNode()) {
      if (node instanceof Text) { if (node.data.includes('\r')) node.data = lines(node.data); continue; }
      if (!(node instanceof Element)) continue;
      const names = native.getAttributeNames.call(node);
      if (names.length > MAIL_ATTRIBUTES) throw new Error(`An element of the HTML part has over ${MAIL_ATTRIBUTES} attributes; it is not shown.`);
      for (const name of names) { const value = native.getAttribute.call(node, name)!; if (value.includes('\r')) native.getAttributeNode.call(node, name)!.value = lines(value); }
      if (node instanceof HTMLTemplateElement) roots.push(node.content);
      const first = node.firstChild;
      if (node.namespaceURI === HTML_NS && /^(?:pre|textarea|listing)$/.test(node.localName) && first instanceof Text && /^[\r\n]/.test(first.data)) first.data = '\n' + first.data;
    }
  }
}

const POLICY_HEAD = `<meta charset="utf-8"><meta http-equiv="x-dns-prefetch-control" content="off"><meta http-equiv="Content-Security-Policy" content="${MAIL_CSP}">`;
// The two http-equiv metas of POLICY_HEAD, which a strip of the finished document removes.
const POLICY_CHANGES = 2;

/** Mail ready for the frame: produced only by prepareMailHtml. */
export interface PreparedMail { readonly doc: string; readonly targets: readonly MailTarget[] }
const prepared = new WeakSet<PreparedMail>();

/** The frame's srcdoc: the stripped mail with the policy first in its head. Throws if the mail cannot be shown. */
export function prepareMailHtml(html: string): PreparedMail {
  if (html.length > MAIL_HTML_LIMIT) throw new Error('The HTML part is over 2 MiB, too large to open as a page.');
  if (!html.isWellFormed()) throw new Error('The HTML part is not well-formed Unicode.');
  const root = readArtifactHtml(html);
  const { targets } = stripMailHtml(root);
  const head = root.querySelector<HTMLHeadElement>(':scope > head') ?? root.ownerDocument.createElement('head');
  if (root.firstChild !== head) root.prepend(head);
  head.insertAdjacentHTML('afterbegin', POLICY_HEAD);
  // A document whose frameset was removed still parses with a body.
  if (!root.querySelector(':scope > body')) root.append(root.ownerDocument.createElement('body'));
  // The frame parses this exact string. Refuse markup whose parse does not serialise back to it
  // (mutation through foreign content, misnested forms), and anything a second strip would change.
  settleLines(root);
  const doc = '<!doctype html>' + root.outerHTML;
  const again = readArtifactHtml(doc);
  settleLines(again);
  if ('<!doctype html>' + again.outerHTML !== doc || stripMailHtml(again).changes !== POLICY_CHANGES) {
    throw new Error('The HTML part changes when parsed again; it is not shown.');
  }
  const result = { doc, targets };
  prepared.add(result);
  return result;
}

export interface MailFrame { focus(): void; close(): void }

// Show prepared mail: the artifact embedding document, then an inner frame with an empty sandbox.
function mountMailFrame(element: HTMLElement, mail: PreparedMail, title: string): MailFrame {
  if (!prepared.has(mail)) throw new Error('Mail must be prepared before it is shown.');
  const outer = el('iframe', 'mail-frame'); outer.title = title; outer.referrerPolicy = 'no-referrer';
  let inner: HTMLIFrameElement | undefined;
  outer.onload = () => {
    const host = outer.contentDocument;
    if (host?.URL !== 'about:srcdoc') return; // not the initial empty document
    outer.onload = null;
    // The outer document never parses the mail; only the sandboxed inner frame does.
    inner = host.createElement('iframe');
    inner.className = 'mail-content'; inner.title = title; inner.referrerPolicy = 'no-referrer';
    inner.setAttribute('sandbox', '');
    inner.srcdoc = mail.doc;
    host.body.append(inner);
  };
  outer.srcdoc = EMBEDDING_DOC;
  element.append(outer);
  return {
    focus() { (inner ?? outer).focus({ preventScroll: true }); },
    close() { outer.onload = null; outer.remove(); inner = undefined; },
  };
}

export interface MailPane extends MailFrame { readonly targets: readonly MailTarget[] }

/** Mount mail that prepareMailHtml returned. */
export function mountPreparedMail(element: HTMLElement, mail: PreparedMail): MailPane {
  return { targets: mail.targets, ...mountMailFrame(element, mail, 'HTML from this message') };
}

/** Mount one HTML mail part in element. Throws, before anything is mounted, if it cannot be shown. */
export function mountMailPane(element: HTMLElement, html: string): MailPane {
  return mountPreparedMail(element, prepareMailHtml(html));
}
