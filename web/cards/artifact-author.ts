import { el, isolatedText } from '../core/dom';
import { ARTIFACT_PIN_LIMIT, artifactCdnUrl, artifactExternalSource, artifactIntegrity, artifactPin,
  artifactRememberPins, readArtifactHtml, type ArtifactPinProposal } from './artifact-policy';

// Only the Workbench source-page command can enter this flow; the artifact bridge
// neither computes pins nor asks the host to fetch or approve new bytes.
export async function approveArtifactPins(html: string, name: string, id: string, check: () => void, retain: AbortSignal): Promise<string | undefined> {
  const root = readArtifactHtml(html);
  const missing = new Map<string, Element[]>(), existing = new Set<string>();
  for (const element of root.querySelectorAll('script[src], link[href]')) {
    const source = artifactExternalSource(element);
    if (!source || !artifactCdnUrl(source.url)) continue;
    const integrity = element.getAttribute('integrity');
    if (integrity !== null) {
      if (artifactIntegrity(integrity)) existing.add(JSON.stringify([source.url, integrity]));
      continue; // An author-supplied pin, even an invalid one, is never refreshed or replaced.
    }
    const copies = missing.get(source.url);
    if (copies) copies.push(element);
    else missing.set(source.url, [element]);
  }
  if (!missing.size) return html;
  if (missing.size + existing.size > ARTIFACT_PIN_LIMIT) throw new Error(`Artifacts support at most ${ARTIFACT_PIN_LIMIT} external pins.`);
  if (document.querySelector('dialog:modal')) throw new Error('Close the open dialog before reviewing external pins.');

  const urls = [...missing.keys()];
  const result = await reviewPins(name, id, urls, check, pins => {
    for (const { url, integrity } of pins) for (const element of missing.get(url)!) element.setAttribute('integrity', integrity);
    return '<!doctype html>' + root.outerHTML;
  });
  if (!result) return;
  check();
  await artifactRememberPins(result.pins, retain);
  return result.html;
}

function reviewPins(name: string, id: string, urls: string[], check: () => void, rewrite: (pins: ArtifactPinProposal[]) => string) {
  const dialog = el('dialog', 'tk-dialog');
  const heading = el('h3', null, 'Artifact external pins');
  heading.id = 'artifact-pin-title';
  dialog.setAttribute('aria-labelledby', heading.id);
  const subject = el('p');
  subject.append(isolatedText(name), ' · ', isolatedText(id));
  const message = el('p', null, 'Fetch these exact URLs without credentials, a referrer, or redirects to compute integrity pins. Nothing is published until you approve.');
  message.setAttribute('role', 'status');
  const list = el('ul');
  for (const url of urls) { const row = el('li'); row.append(isolatedText(url, 'ltr')); list.append(row); }
  const deny = el('button', 'tb', 'Deny'), accept = el('button', 'tb', 'Fetch pins');
  deny.type = accept.type = 'button'; deny.autofocus = true;
  const buttons = el('div', 'ex-btns'); buttons.append(deny, accept);
  dialog.append(heading, subject, message, list, buttons);
  dialog.addEventListener('keydown', event => {
    if (event.repeat && (event.key === 'Enter' || event.key === ' ')) event.preventDefault();
  });

  const { promise, resolve, reject } = Promise.withResolvers<{ pins: ArtifactPinProposal[]; html: string } | undefined>();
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
      const pins: ArtifactPinProposal[] = [];
      for (const url of urls) {
        pins.push(await artifactPin(url, signal));
        signal.throwIfAborted();
        check();
      }
      if (!dialog.matches(':modal')) return denyReview();
      for (const [i, { integrity }] of pins.entries()) list.children[i].append(el('br'), isolatedText(integrity, 'ltr'));
      const html = rewrite(pins);
      const details = el('details');
      const label = el('label', null, 'Copy this HTML to reuse its pins in the source page.');
      const snippet = el('textarea');
      snippet.readOnly = true; snippet.rows = 7; snippet.value = html;
      label.append(snippet); details.append(el('summary', null, 'Show pinned HTML'), label);
      buttons.before(details);
      message.textContent = 'Approve these exact URLs and hashes to publish the artifact. Your source page will not be edited.';
      accept.textContent = 'Approve and publish'; accept.disabled = false;
      deny.focus();
      accept.onclick = approval => {
        if (!approval.isTrusted || !dialog.matches(':modal')) return;
        try { check(); close(); resolve({ pins, html }); }
        catch (error) { fail(error); }
      };
    } catch (error) { fail(error); }
  };
  document.body.append(dialog);
  dialog.showModal();
  return promise;
}
