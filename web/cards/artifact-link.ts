import { $, visibleControls } from '../core/dom';

const LINK_TTL = 30_000;
let pending: (() => void) | undefined;

export function dismissArtifactLink(): void { pending?.(); }

// A port message can only offer a fixed host control. It does not prove a click,
// confer permission, open a dialog, or provide a command or a result to the frame.
export function requestArtifactLink(raw: string, source: ArtifactNode, permitted: () => boolean, life: AbortSignal): void {
  if (pending || life.aborted || !permitted()) return;
  let url: URL;
  try { url = new URL(raw); } catch { return; }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password) return;
  const href = url.href;
  if (href.length > 8192) return;

  const review = $<HTMLButtonElement>('#artifact-link-review')!, dialog = $<HTMLDialogElement>('#artifact-link-dialog')!;
  const name = $('#artifact-link-name', dialog)!, id = $('#artifact-link-id', dialog)!, address = $('#artifact-link-address', dialog)!;
  const confirm = $('#artifact-link-open', dialog)!, deny = $('#artifact-link-deny', dialog)!;
  const deadline = performance.now() + LINK_TTL;
  const current = () => performance.now() < deadline && permitted();
  const visibility = () => { if (document.hidden) dismiss(); };
  const dismiss = () => {
    pending = undefined;
    clearTimeout(expire);
    life.removeEventListener('abort', dismiss);
    document.removeEventListener('visibilitychange', visibility);
    review.hidden = true; review.onclick = null;
    dialog.onclose = dialog.oncancel = confirm.onclick = deny.onclick = null;
    dialog.close(); name.textContent = id.textContent = address.textContent = '';
  };
  const expire = setTimeout(dismiss, LINK_TTL);
  pending = dismiss;
  life.addEventListener('abort', dismiss, { once: true });
  document.addEventListener('visibilitychange', visibility);
  review.hidden = false;
  review.onclick = event => {
    if (!event.isTrusted) return;
    if (!current()) return dismiss();
    name.textContent = visibleControls(source.name);
    id.textContent = visibleControls(source.id);
    address.textContent = visibleControls(href);
    dialog.onclose = () => { if (!dialog.open) dismiss(); };
    dialog.oncancel = event => { event.preventDefault(); dismiss(); };
    deny.onclick = dismiss;
    confirm.onclick = event => {
      if (!event.isTrusted || !dialog.matches(':modal')) return;
      if (!current()) return dismiss();
      dismiss();
      window.open(href, '_blank', 'noopener,noreferrer');
    };
    dialog.showModal();
  };
}
