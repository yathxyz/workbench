import { el, isolatedText } from '../core/dom';
import { admitArtifactPublication, artifactIsStandalone, artifactPin, inspectArtifactHtml,
  type ArtifactDependencies, type ArtifactFiles, type ArtifactPinProposal } from './artifact-policy';

// Only the Workbench source-page command can enter this flow; the artifact bridge
// neither computes pins nor asks the host to fetch or approve new bytes.
type ApprovedArtifact = { html: string; dependencies: ArtifactDependencies };
export async function approveArtifactPins(html: string, files: ArtifactFiles | undefined, stored: ArtifactDependencies | undefined,
  name: string, id: string, check: () => void, signal: AbortSignal): Promise<ApprovedArtifact | undefined> {
  const scan = inspectArtifactHtml(html, files, true);
  const pins = [...scan.pins.values()];
  if (!pins.some(pin => pin.integrity === null)) {
    return { html, dependencies: await admitArtifactPublication(scan, signal, { stored, allowFetch: true }) };
  }
  if (document.querySelector('dialog:modal')) throw new Error('Close the open dialog before reviewing external pins.');

  return reviewPins(name, id, pins, check, async (proposals, reviewSignal) => {
    const byUrl = new Map(proposals.map(pin => [pin.url, pin.integrity]));
    for (const pin of pins) if (pin.integrity === null) {
      for (const { el } of pin.elements) el.setAttribute('integrity', byUrl.get(pin.url)!);
    }
    const pinned = (artifactIsStandalone(html) ? '<!doctype html>' : '') + scan.root.outerHTML;
    const dependencies = await admitArtifactPublication(inspectArtifactHtml(pinned, files), reviewSignal, { stored, allowFetch: true, proposals });
    return { html: pinned, dependencies };
  });
}

function reviewPins(name: string, id: string, pins: readonly { url: string; integrity: string | null }[], check: () => void,
  stage: (pins: ArtifactPinProposal[], signal: AbortSignal) => Promise<ApprovedArtifact>) {
  const dialog = el('dialog', 'tk-dialog');
  const heading = el('h3', null, 'Artifact external pins');
  heading.id = 'artifact-pin-title';
  dialog.setAttribute('aria-labelledby', heading.id);
  const subject = el('p');
  subject.append(isolatedText(name), ' · ', isolatedText(id));
  const message = el('p', null, 'Check these exact URLs and fetch missing pins without credentials, a referrer, or redirects. Nothing is published until you approve.');
  message.setAttribute('role', 'status');
  const list = el('ul');
  for (const { url, integrity } of pins) {
    const row = el('li');
    row.append(isolatedText(url, 'ltr'));
    if (integrity !== null) row.append(el('br'), isolatedText(integrity, 'ltr'));
    list.append(row);
  }
  const deny = el('button', 'tb', 'Deny'), accept = el('button', 'tb', 'Fetch pins');
  deny.type = accept.type = 'button'; deny.autofocus = true;
  const buttons = el('div', 'ex-btns'); buttons.append(deny, accept);
  dialog.append(heading, subject, message, list, buttons);
  dialog.addEventListener('keydown', event => {
    if (event.repeat && (event.key === 'Enter' || event.key === ' ')) event.preventDefault();
  });

  const { promise, resolve, reject } = Promise.withResolvers<ApprovedArtifact | undefined>();
  const cancel = new AbortController();
  const close = () => { cancel.abort(); dialog.close(); dialog.remove(); };
  const denyReview = () => { if (!cancel.signal.aborted) { close(); resolve(undefined); } };
  const fail = (error: unknown) => { if (!cancel.signal.aborted) { close(); reject(error); } };
  deny.onclick = dialog.onclose = denyReview;
  dialog.oncancel = event => { event.preventDefault(); denyReview(); };
  window.addEventListener('offline', () => fail(new Error('Offline. No pins were approved or published.')), { signal: cancel.signal });
  accept.onclick = async event => {
    if (!event.isTrusted || !dialog.matches(':modal')) return;
    try {
      check();
      accept.disabled = true;
      message.textContent = 'Fetching bytes and computing pins…';
      const signal = AbortSignal.any([cancel.signal, AbortSignal.timeout(20_000)]);
      const proposals: ArtifactPinProposal[] = [], proposedRows: number[] = [];
      for (const [i, { url, integrity }] of pins.entries()) {
        if (integrity !== null) continue;
        proposals.push(await artifactPin(url, signal));
        proposedRows.push(i);
        signal.throwIfAborted();
        check();
      }
      const prepared = await stage(proposals, signal);
      signal.throwIfAborted();
      check();
      if (!dialog.matches(':modal')) return denyReview();
      for (const [i, { integrity }] of proposals.entries()) list.children[proposedRows[i]].append(el('br'), isolatedText(integrity, 'ltr'));
      const details = el('details');
      const label = el('label', null, 'Copy this HTML to reuse its pins in the source page.');
      const snippet = el('textarea');
      snippet.readOnly = true; snippet.rows = 7; snippet.value = prepared.html;
      label.append(snippet); details.append(el('summary', null, 'Show pinned HTML'), label);
      buttons.before(details);
      message.textContent = 'Approve these exact URLs and hashes to publish the artifact. Your source page will not be edited.';
      accept.textContent = 'Approve and publish'; accept.disabled = false;
      deny.focus();
      accept.onclick = approval => {
        if (!approval.isTrusted || !dialog.matches(':modal')) return;
        try { check(); close(); resolve(prepared); }
        catch (error) { fail(error); }
      };
    } catch (error) { fail(error); }
  };
  document.body.append(dialog);
  dialog.showModal();
  return promise;
}
