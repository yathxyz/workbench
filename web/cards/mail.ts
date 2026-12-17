import { el } from '../core/dom';
import { EMBEDDING_DOC, readArtifactHtml } from './artifact-policy';

// ------------------------------------------------------------------ mail: an HTML mail part as a page
// Mail HTML is hostile. It is parsed only in an inert template document, stripped there, and
// shown in a frame with an empty sandbox (no scripts, forms, popups, modals, top navigation or
// same origin) under a policy that allows no network at all. Never assign it to host DOM.
export const MAIL_CSP = "default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; media-src 'none'; connect-src 'none'; frame-src 'none'; child-src 'none'; worker-src 'none'; form-action 'none'; base-uri 'none'; webrtc 'block'";
export const MAIL_HTML_LIMIT = 2_097_152;   // UTF-16 code units
const HTML_NS = 'http://www.w3.org/1999/xhtml', XLINK_NS = 'http://www.w3.org/1999/xlink';

/** A link target removed from an `a` or `area` (HTML or SVG), in document order. */
export interface MailTarget { readonly element: Element; readonly href: string }

// Visit the elements matching selector in document order, including the contents of every
// template: the inert parse leaves `<template shadowrootmode>` a template, but the frame
// attaches its contents as a rendered shadow tree.
function visit(root: Element, selector: string, f: (el: Element) => void): void {
  const stack = [root.querySelectorAll(`${selector}, template`).values()];
  while (stack.length) {
    const { value: e, done } = stack.at(-1)!.next();
    if (done) { stack.pop(); continue; }
    if (e.matches(selector)) f(e);
    if (e.localName === 'template' && e.namespaceURI === HTML_NS) stack.push((e as HTMLTemplateElement).content.querySelectorAll(`${selector}, template`).values());
  }
}

/** Remove what could navigate, load or nest a document outside the policy. Returns the removed link targets and how many changes were made. */
export function stripMailHtml(root: HTMLHtmlElement): { targets: MailTarget[]; changes: number } {
  let changes = 0;
  // Nested frames would render markup this strip never parses (srcdoc) or load it (src, data).
  visit(root, 'link, meta[http-equiv], base, iframe, frame, frameset, object, embed, portal, fencedframe', e => { e.remove(); changes++; });
  // SVG animation could put a removed link target back.
  visit(root, 'set, animate', e => {
    if (!/^\s*(?:xlink:)?href\s*$/.test(e.getAttribute('attributeName') ?? '')) return;
    e.remove(); changes++;
  });
  const targets: MailTarget[] = [];
  visit(root, 'a, area', e => {
    const href = e.getAttribute('href') ?? e.getAttributeNS(XLINK_NS, 'href');
    if (href === null) return;
    targets.push({ element: e, href });
    e.removeAttribute('href'); e.removeAttributeNS(XLINK_NS, 'href'); changes++;
  });
  visit(root, '[action], [formaction]', e => { e.removeAttribute('action'); e.removeAttribute('formaction'); changes++; });
  return { targets, changes };
}

/** The frame's srcdoc: the stripped mail with the policy first in its head. Throws if the mail cannot be shown. */
export function prepareMailHtml(html: string): { doc: string; targets: MailTarget[] } {
  if (html.length > MAIL_HTML_LIMIT) throw new Error('The HTML part is over 2 MiB, too large to open as a page.');
  if (!html.isWellFormed()) throw new Error('The HTML part is not well-formed Unicode.');
  let root = readArtifactHtml(html);
  const { targets } = stripMailHtml(root);
  // The frame parses the serialised copy again. Markup that parses into something new the
  // second time (mutation through foreign content) is refused rather than stripped twice.
  root = readArtifactHtml('<!doctype html>' + root.outerHTML);
  if (stripMailHtml(root).changes) throw new Error('The HTML part changes when parsed again; it is not shown.');
  const head = root.querySelector<HTMLHeadElement>(':scope > head') ?? root.ownerDocument.createElement('head');
  if (root.firstChild !== head) root.prepend(head);
  head.insertAdjacentHTML('afterbegin', `<meta charset="utf-8"><meta http-equiv="x-dns-prefetch-control" content="off"><meta http-equiv="Content-Security-Policy" content="${MAIL_CSP}">`);
  return { doc: '<!doctype html>' + root.outerHTML, targets };
}

export interface MailFrame { focus(): void; close(): void }

/** Show a prepared document: the artifact embedding document, then an inner frame with an empty sandbox. */
export function mountMailFrame(element: HTMLElement, doc: string, title: string): MailFrame {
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
    inner.srcdoc = doc;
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

/** Mount one HTML mail part in element. Throws, before anything is mounted, if it cannot be shown. */
export function mountMailPane(element: HTMLElement, html: string): MailPane {
  const { doc, targets } = prepareMailHtml(html);
  return { targets, ...mountMailFrame(element, doc, 'HTML from this message') };
}
