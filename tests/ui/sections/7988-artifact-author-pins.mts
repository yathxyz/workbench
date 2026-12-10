import { createHash } from 'node:crypto';
import { check, section } from '../shared.mts';
import { dpage, pageText, settled } from '../daemon.mts';

await section('Publish an artifact from a source page with reviewed pins', async () => {
  const p = await dpage(true, { isolated: true });
  p.setDefaultTimeout(5000);
  const cdn = 'https://cdn.jsdelivr.net/npm/author-pins-fixture@1.2.3/';
  const js = cdn + 'author.js', css = cdn + 'author.css';
  const script = 'document.documentElement.dataset.authorPinRuns = Number(document.documentElement.dataset.authorPinRuns || 0) + 1;';
  const stylesheet = '#author-pin-fixture { color: rgb(5, 17, 91); }';
  const sri = (text: string) => 'sha384-' + createHash('sha384').update(text).digest('base64');
  const source = `<!doctype html><html lang="en"><head><script src="${js}"></script><link rel="stylesheet" href="${css}"></head><body>` +
    `<script src="${js}"></script><p id="author-pin-fixture">New page</p></body></html>`;
  let artifactId: string | undefined, sourceId: string | undefined;
  let redirect = false, rejectDownloads = false;
  const requests: { url: string; method: string; headers: Record<string, string> }[] = [];
  try {
    await p.context().addCookies([{ name: 'author-fixture', value: 'local', url: cdn, secure: true, sameSite: 'None' }]);
    await p.route('https://cdn.jsdelivr.net/**', async route => {
      const request = route.request(), url = request.url();
      requests.push({ url, method: request.method(), headers: await request.allHeaders() });
      if (rejectDownloads || (url !== js && url !== css)) return route.abort();
      const headers = { 'access-control-allow-origin': '*', 'set-cookie': 'author-side-effect=unexpected; Path=/; Secure; SameSite=None' };
      if (redirect && url === js) return route.fulfill({ status: 302, headers: { ...headers, location: cdn + 'redirect.js' } });
      await route.fulfill({ headers, contentType: url === js ? 'text/javascript' : 'text/css', body: url === js ? script : stylesheet });
    });

    const original = await p.evaluate(async () => {
      const artifact = await window.__canvas.newArtifact('author-pin-fixture', '<p id="unmodified-artifact">Original page</p>');
      return { id: artifact.id as string, head: artifact.head as string };
    });
    artifactId = original.id;
    const card = p.locator(`.node[data-id="${artifactId}"]`);
    const frame = card.frameLocator('iframe');
    await frame.locator('#unmodified-artifact').waitFor({ state: 'attached' });
    await card.locator('[data-command="wb-artifact-edit-source"]').click();
    await p.waitForFunction(id => Object.values<BoardNode>(window.__canvas.S.nodes).some(n => n.kind === 'buffer' && n.artifactOf === id), artifactId);
    const pageId = await p.evaluate(id => Object.values<BoardNode>(window.__canvas.S.nodes).find(n => n.kind === 'buffer' && n.artifactOf === id)!.id, artifactId);
    sourceId = pageId;
    await p.waitForFunction(id => window.__canvas.activeId === id && window.__canvas.pageText(id).includes('Original page'), pageId);
    await p.waitForFunction(id => !window.__canvas.FR.on || !!window.__canvas.S.nodes[id].buf, pageId);
    if (!await settled(p)) throw new Error('Artifact source page did not finish its board migration');
    const edit = async (text: string) => {
      if (!await p.evaluate(({ pageId, text }) => window.__canvas.pageSetText(window.__canvas.S.nodes[pageId], text), { pageId, text })) {
        throw new Error('Could not edit the source-page fixture');
      }
    };
    const publish = async () => {
      await p.evaluate(id => { const C = window.__canvas; C.jumpNode(C.S.nodes[id]); }, pageId);
      await p.waitForFunction(id => window.__canvas.activeId === id, pageId);
      await p.locator('#open-palette').click();
      await p.locator('#pal-in').fill('>wb-artifact-publish');
      await p.locator('#pal-list [data-command="wb-artifact-publish"]').click();
    };
    const dialog = p.getByRole('dialog', { name: 'Artifact external pins' });
    const fetch = dialog.getByRole('button', { name: 'Fetch pins', exact: true });
    const approve = dialog.getByRole('button', { name: 'Approve and publish', exact: true });
    const deny = dialog.getByRole('button', { name: 'Deny', exact: true });
    const isOriginal = async () => original.head === await p.evaluate(id => window.__canvas.S.nodes[id].head, original.id);
    const requested = (since: number) => requests.slice(since).map(r => r.url);
    const exactlyOneEach = (since: number) => JSON.stringify(requested(since).sort()) === JSON.stringify([css, js]);

    await edit(source);
    await publish();
    await fetch.waitFor().catch(async () => { throw new Error('Missing author review: ' + await p.locator('#toast').textContent()); });
    check('Review lists distinct URLs and does not fetch until the host activates Fetch pins',
      await dialog.locator('li bdi').allTextContents().then(urls => urls.join(' ') === `${js} ${css}`) && !requests.length);
    await p.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    check('Escape before fetching leaves both the published artifact and editing page unchanged',
      !requests.length && await isOriginal() && await pageText(p, pageId) === source);

    await publish();
    await fetch.click();
    await approve.waitFor();
    check('The host stages each distinct URL once and displays its exact SHA-384 with the URL',
      exactlyOneEach(0) && (await dialog.locator('li').evaluateAll(rows => rows.map(row => [...row.querySelectorAll('bdi')].map(e => e.textContent))))
        .every(([url, hash], i) => i === 0 ? url === js && hash === sri(script) : url === css && hash === sri(stylesheet)));
    await deny.click();
    check('Deny after fetching leaves both the published artifact and editing page unchanged', await isOriginal() && await pageText(p, pageId) === source);

    await p.context().setOffline(true);
    await publish();
    await p.locator('#toast').filter({ hasText: 'Workbench is not online' }).waitFor();
    check('Offline publication neither fetches nor offers approval', requests.length === 2 && await dialog.isHidden() && await isOriginal());
    await p.context().setOffline(false);
    await p.evaluate(() => window.__canvas.netKick());
    await p.waitForFunction(() => window.__canvas.NET.state === 'up');

    let since = requests.length;
    redirect = true;
    await publish();
    await fetch.click();
    await p.locator('#toast').filter({ hasText: js }).waitFor();
    check('A redirect is not followed and cannot publish or change the source',
      requested(since).join(' ') === js && await dialog.isHidden() && await isOriginal() && await pageText(p, pageId) === source);
    redirect = false;

    const edited = source.replace('New page', 'Edited while reviewing');
    await publish();
    await fetch.click();
    await approve.waitFor();
    await edit(edited); // A replica update can arrive while a native dialog owns this tab.
    await approve.click();
    await p.locator('#toast').filter({ hasText: 'The source page or artifact changed' }).waitFor();
    check('Approval of a stale snapshot neither publishes it nor overwrites the newer text', await isOriginal() && await pageText(p, pageId) === edited);

    since = requests.length;
    await publish();
    await fetch.click();
    await approve.waitFor();
    await dialog.getByText('Show pinned HTML', { exact: true }).click();
    const pinned = await dialog.getByRole('textbox').inputValue();
    check('The reusable pinned markup includes the new edit and pins both references to the duplicate URL',
      pinned.includes('Edited while reviewing') && pinned.split(sri(script)).length === 3 && pinned.includes(sri(stylesheet)));
    rejectDownloads = true;
    await approve.click();
    await frame.locator('html[data-author-pin-runs="2"]').waitFor({ state: 'attached' });
    const content = frame.locator('#author-pin-fixture');
    check('Approval publishes and runs the reviewed bytes without another download and leaves editor text alone',
      exactlyOneEach(since) && !(await isOriginal()) && await content.textContent() === 'Edited while reviewing' &&
      await content.evaluate(el => getComputedStyle(el).color) === 'rgb(5, 17, 91)' && await pageText(p, pageId) === edited);

    since = requests.length;
    await edit(pinned.replace('Edited while reviewing', 'Reused reviewed HTML'));
    await publish();
    await content.filter({ hasText: 'Reused reviewed HTML' }).waitFor({ state: 'attached' });
    check('Reusing the pinned markup never refreshes its hashes or downloads again', requests.length === since && await dialog.isHidden());
    check('Only anonymous, referrer-free reads reached the CDN and none accepted cookies', requests.every(({ method, headers }) =>
      method === 'GET' && !headers.cookie && !headers.authorization && !headers.referer) &&
      !(await p.context().cookies(cdn)).some(cookie => cookie.name === 'author-side-effect'), requests);
  } finally {
    try {
      await p.context().setOffline(false);
      await p.evaluate(ids => { for (const id of ids) if (id) window.__canvas.removeNode(id); }, [sourceId, artifactId]);
      await settled(p);
    } finally { await p.close(); }
  }
});
