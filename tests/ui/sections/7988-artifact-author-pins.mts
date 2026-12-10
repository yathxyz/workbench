import { createHash } from 'node:crypto';
import { check, section } from '../shared.mts';
import { api, dpage, newDaemonPage, ORIGIN, pageText, settled } from '../daemon.mts';

await section('Publish an artifact from a source page with reviewed pins', async () => {
  const p = await dpage(true, { isolated: true });
  p.setDefaultTimeout(5000);
  const packageUrl = 'https://cdn.jsdelivr.net/npm/author-pins-fixture@';
  const cdn = packageUrl + '1.2.3/';
  const js = cdn + 'author.js', css = cdn + 'author.css', exact = packageUrl + '1.2.3-rc.1+build.7/author.js';
  const script = 'document.documentElement.dataset.authorPinRuns = Number(document.documentElement.dataset.authorPinRuns || 0) + 1;';
  const stylesheet = '#author-pin-fixture { color: rgb(5, 17, 91); }';
  const sri = (text: string) => 'sha384-' + createHash('sha384').update(text).digest('base64');
  const source = `<script src="${js}"></script><link rel="stylesheet" href="${css}">` +
    `<script src="${js}"></script><p id="author-pin-fixture">New page</p>`;
  let artifactId: string | undefined, sourceId: string | undefined;
  let redirect = false, rejectDownloads = false;
  const requests: { url: string; method: string; headers: Record<string, string> }[] = [];
  try {
    await p.context().addCookies([{ name: 'author-fixture', value: 'local', url: cdn, secure: true, sameSite: 'None' }]);
    await p.route(packageUrl + '**', async route => {
      const request = route.request(), url = request.url();
      requests.push({ url, method: request.method(), headers: await request.allHeaders() });
      if (rejectDownloads) return route.abort();
      const headers = { 'access-control-allow-origin': '*', 'set-cookie': 'author-side-effect=unexpected; Path=/; Secure; SameSite=None' };
      if (redirect && url === js) return route.fulfill({ status: 302, headers: { ...headers, location: cdn + 'redirect.js' } });
      if (url !== js && url !== css && url !== exact) return route.abort();
      await route.fulfill({ headers, contentType: url === css ? 'text/css' : 'text/javascript; charset=utf-8', body: url === css ? stylesheet : script });
    });

    const original = await p.evaluate(async () => {
      const artifact = await window.__canvas.newArtifact('author-pin-fixture', '<p id="unmodified-artifact">Original page</p>');
      return { id: artifact.id as string, head: artifact.head as string };
    });
    artifactId = original.id;
    const card = p.locator(`.node[data-id="${artifactId}"]`);
    const frame = card.frameLocator('iframe').frameLocator('iframe.art-content');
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
      await dialog.locator('li bdi').allTextContents().then(urls => urls.join(' ') === `${js} ${css}`) && !requests.length, requested(0));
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
    await edit(pinned.replace('Edited while reviewing', 'Reused reviewed HTML').replace('</body>',
      `<template id="outer-pin"><template><link rel="stylesheet" href="${css}" integrity="${sri(stylesheet)}"></template></template></body>`));
    await publish();
    await content.filter({ hasText: 'Reused reviewed HTML' }).waitFor({ state: 'attached' });
    check('Reusing the pinned markup never refreshes its hashes or downloads again', requests.length === since && await dialog.isHidden());
    const nested = await frame.locator('#outer-pin').evaluate(el => {
      const inner = (el as HTMLTemplateElement).content.querySelector('template')!.content;
      return { text: inner.querySelector('style')?.textContent, hasLink: !!inner.querySelector('link') };
    });
    check('Styles in nested inert templates are materialized from verified bytes', nested.text === stylesheet && !nested.hasLink, nested);
    check('Only anonymous, referrer-free reads reached the CDN and none accepted cookies', requests.every(({ method, headers }) =>
      method === 'GET' && !headers.cookie && !headers.authorization && !headers.referer) &&
      !(await p.context().cookies(cdn)).some(cookie => cookie.name === 'author-side-effect'), requests);
    check('Reviewing pins on a fragment keeps the fragment viewport and body defaults',
      !/^\s*<!doctype\b/i.test(pinned) && await frame.locator('meta[name="viewport"]').count() === 1 &&
      await frame.locator('body').evaluate(el => getComputedStyle(el).margin) === '0px');

    const current = await (await api('/api/artifact/' + artifactId)).json();
    check('The immutable revision carries the MIME and base64 bytes for both approved digests',
      current.content.dependencies?.[sri(script)]?.mime === 'text/javascript' &&
      current.content.dependencies[sri(script)].data === Buffer.from(script).toString('base64') &&
      current.content.dependencies?.[sri(stylesheet)]?.mime === 'text/css' &&
      current.content.dependencies[sri(stylesheet)].data === Buffer.from(stylesheet).toString('base64'));
    if (!await settled(p)) throw new Error('Artifact revision was not saved before the cold-device check');
    const cold = await newDaemonPage({ isolated: true });
    try {
      const hits: string[] = [];
      await cold.context().route('https://cdn.jsdelivr.net/**', route => {
        // Other cards may already exist on this board. Block all CDN traffic,
        // but attribute only this publication's URLs to its cold-device check.
        if (route.request().url().startsWith(cdn)) hits.push(route.request().url());
        return route.abort();
      });
      await cold.goto(ORIGIN + '/');
      const rendered = cold.frameLocator(`.node[data-id="${artifactId}"] iframe`).frameLocator('iframe.art-content');
      const ready = await rendered.locator('html[data-author-pin-runs="2"]').waitFor({ state: 'attached', timeout: 5000 }).then(() => true, () => false);
      check('A cold device renders the approved bytes with no CDN request', ready && hits.length === 0 &&
        await rendered.locator('#author-pin-fixture').evaluate(el => getComputedStyle(el).color) === 'rgb(5, 17, 91)', hits);

      if (ready) for (const diagnostic of ['MIME', 'integrity mismatch'] as const) {
        const path = `**/api/artifact/${artifactId}`;
        await cold.route(path, async route => {
          const response = await route.fetch();
          const json = await response.json();
          const entry = json.content.dependencies[sri(script)];
          if (diagnostic === 'MIME') entry.mime = 'text/css';
          else entry.data = Buffer.from('/* different bytes */').toString('base64');
          await route.fulfill({ response, json });
        });
        await cold.evaluate(id => { const C = window.__canvas; return C.artMount(C.S.nodes[id!], C.live[id!]); }, artifactId);
        const notice = cold.locator(`.node[data-id="${artifactId}"] .art-notice`);
        check(`Incorrect stored dependency ${diagnostic} is refused, without a CDN fallback`,
          await notice.isVisible() && (await notice.textContent())?.includes(diagnostic) && !hits.length &&
          await cold.locator(`.node[data-id="${artifactId}"] iframe`).getAttribute('srcdoc') === null);
        await cold.unroute(path);
      }
    } finally { await cold.close(); }

    rejectDownloads = false;
    since = requests.length;
    let approvedExact = false;
    await p.route(`**/api/artifact/${artifactId}`, route =>
      route.request().method() === 'PUT' && !approvedExact ? route.abort() : route.continue());
    await edit(`<!doctype html><html lang="en"><head><script src="${exact}"></script>` +
      `<link rel="stylesheet" href="${css}" integrity="${sri(stylesheet)}"></head>` +
      `<body><p id="exact-version">Exact prerelease and build</p></body></html>`);
    await publish();
    const offered = await fetch.waitFor({ timeout: 3500 }).then(() => true, () => false);
    if (offered) {
      await fetch.click();
      await approve.waitFor();
      approvedExact = true;
      await approve.click();
      await frame.locator('#exact-version').waitFor({ state: 'attached' });
    }
    check('An exact npm prerelease with build metadata is offered, fetched literally and published',
      offered && requested(since).join(' ') === exact && await frame.locator('html[data-author-pin-runs="1"]').count() === 1 &&
      await frame.locator('html').getAttribute('lang') === 'en' &&
      await (await api('/api/artifact/' + artifactId)).json().then(j =>
        /^<!doctype html>/i.test(j.content.html) && j.content.dependencies?.[sri(stylesheet)]?.mime === 'text/css'),
      requested(since));
  } finally {
    try {
      await p.context().setOffline(false);
      await p.evaluate(ids => { for (const id of ids) if (id) window.__canvas.removeNode(id); }, [sourceId, artifactId]);
      await settled(p);
    } finally { await p.close(); }
  }
});
