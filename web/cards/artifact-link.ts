import { $, visibleControls } from '../core/dom';

const LINK_TTL = 30_000;
let pending: (() => void) | undefined;

/** Where a link came from, as the review dialog names it: an artifact (name and id) or a message (subject and message id). */
export interface LinkSource { readonly kind: 'Artifact' | 'Message'; readonly name: string; readonly id: string }

export function dismissArtifactLink(): void { pending?.(); }

// Only absolute http(s) addresses without credentials, of a bounded length, can be opened.
export function openableLink(raw: string): URL | undefined {
  let url: URL;
  try { url = new URL(raw); } catch { return; }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password || url.href.length > 8192) return;
  return url;
}

// The review dialog: the full address and its source as text, Deny focused, and Open only on a
// trusted click while the request is current. It opens without opener or referrer.
function reviewLink(url: URL, source: LinkSource, current: () => boolean, dismiss: () => void, warning: string): void {
  const dialog = $<HTMLDialogElement>('#artifact-link-dialog')!;
  const field = (id: string) => $('#artifact-link-' + id, dialog)!;
  const confirm = field('open'), deny = field('deny'), warn = field('warning');
  const href = url.href;
  field('name-label').textContent = source.kind === 'Message' ? 'Message subject' : 'Artifact name';
  field('id-label').textContent = source.kind === 'Message' ? 'Message ID' : 'Artifact ID';
  field('name').textContent = visibleControls(source.name);
  field('id').textContent = visibleControls(source.id);
  field('address').textContent = visibleControls(href);
  field('host').textContent = url.hostname;
  warn.textContent = visibleControls(warning); warn.hidden = !warning;
  dialog.onclose = () => { if (!dialog.open) dismiss(); };
  dialog.oncancel = event => { event.preventDefault(); dismiss(); };
  deny.onclick = dismiss;
  // A keyboard click on Open counts only after a fresh keydown that began on Open while the dialog
  // was showing, so a key held from elsewhere, or its repeats, cannot confirm. Pointer clicks
  // (detail > 0) need no keydown.
  let keyed = false;
  confirm.onkeydown = event => { keyed = event.isTrusted && !event.repeat && (event.key === 'Enter' || event.key === ' '); };
  confirm.onblur = () => { keyed = false; };
  confirm.onclick = event => {
    const fromKey = event.detail === 0, armed = keyed;
    keyed = false;
    if (!event.isTrusted || !dialog.matches(':modal') || (fromKey && !armed)) return;
    if (!current()) return dismiss();
    dismiss();
    window.open(href, '_blank', 'noopener,noreferrer');
  };
  dialog.showModal();
  deny.focus();
}

// One pending link at a time, dismissed by its source's life, a hidden document or its TTL.
function hold(permitted: () => boolean, life: AbortSignal, release: () => void): { current: () => boolean; dismiss: () => void } {
  const dialog = $<HTMLDialogElement>('#artifact-link-dialog')!;
  const deadline = performance.now() + LINK_TTL;
  const current = () => performance.now() < deadline && permitted();
  const visibility = () => { if (document.hidden) dismiss(); };
  const dismiss = () => {
    pending = undefined;
    clearTimeout(expire);
    life.removeEventListener('abort', dismiss);
    document.removeEventListener('visibilitychange', visibility);
    release();
    const confirm = $('#artifact-link-open', dialog)!;
    dialog.onclose = dialog.oncancel = confirm.onclick = confirm.onkeydown = confirm.onblur = $('#artifact-link-deny', dialog)!.onclick = null;
    dialog.close();
    for (const id of ['name', 'id', 'address', 'host', 'warning']) $('#artifact-link-' + id, dialog)!.textContent = '';
  };
  const expire = setTimeout(dismiss, LINK_TTL);
  pending = dismiss;
  life.addEventListener('abort', dismiss, { once: true });
  document.addEventListener('visibilitychange', visibility);
  return { current, dismiss };
}

// A port message can only offer a fixed host control. It does not prove a click,
// confer permission, open a dialog, or provide a command or a result to the frame.
export function requestArtifactLink(raw: string, source: LinkSource, permitted: () => boolean, life: AbortSignal): void {
  if (pending || life.aborted || !permitted()) return;
  const url = openableLink(raw);
  if (!url) return;
  const review = $<HTMLButtonElement>('#artifact-link-review')!;
  const { current, dismiss } = hold(permitted, life, () => { review.hidden = true; review.onclick = null; });
  review.hidden = false;
  review.onclick = event => {
    if (!event.isTrusted) return;
    if (!current()) return dismiss();
    reviewLink(url, source, current, dismiss, '');
  };
}

/** The second step for a link the owner chose in a host list (the first): the review dialog, from a trusted click. */
export function chooseLink(event: MouseEvent, raw: string, source: LinkSource, permitted: () => boolean, life: AbortSignal, warning = ''): void {
  if (!event.isTrusted || life.aborted || !permitted()) return;
  const url = openableLink(raw);
  if (!url) return;
  pending?.();
  const { current, dismiss } = hold(permitted, life, () => {});
  reviewLink(url, source, current, dismiss, warning);
}
