import { createHash } from 'node:crypto';
import { check, section } from '../shared.mts';
import { api, dpage, settled } from '../daemon.mts';

const cdn = 'https://cdn.jsdelivr.net/npm/author-admission-fixture@1.2.3/';
const js = cdn + 'chart.js', plain = cdn + 'plain.js', binary = cdn + 'binary.js';
const script = 'document.title = "Chart";';
const sri = (text: string) => 'sha384-' + createHash('sha384').update(text).digest('base64');
const pinned = (url: string, digest = sri(script), attrs = '') => `<script ${attrs} src="${url}" integrity="${digest}"></script>`;

await section('Admission leaves the existing artifact head and source untouched', async () => {
  const p = await dpage(true, { isolated: true });
  p.setDefaultTimeout(5000);
  let id: string | undefined, sourceId: string | undefined;
  try {
    const artifact = await p.evaluate(async () => {
      const n = await window.__canvas.newArtifact('author-admission-fixture', '<p>Original chart</p>');
      return { id: n.id, head: n.head };
    });
    id = artifact.id;
    await p.locator(`.node[data-id="${id}"] [data-command="wb-artifact-edit-source"]`).click();
    const source = await p.waitForFunction(id => Object.values<BoardNode>(window.__canvas.S.nodes).find(n => n.kind === 'buffer' && n.artifactOf === id)?.id, id);
    const pageId = sourceId = await source.jsonValue() as string;
    await p.waitForFunction(id => window.__canvas.activeId === id && window.__canvas.pageText(id).includes('Original chart') &&
      (!window.__canvas.FR.on || !!window.__canvas.S.nodes[id].buf), pageId);
    if (!await settled(p)) throw new Error('Artifact source page did not finish its board migration');

    const puts: string[] = [], hits: string[] = [];
    // Observe incorrect publication attempts without letting a regressed build mutate the fixture.
    await p.route(`**/api/artifact/${id}`, route => {
      if (route.request().method() !== 'PUT') return route.continue();
      puts.push(route.request().url());
      return route.abort();
    });
    await p.route(/^https:\/\/(?:cdn\.jsdelivr\.net|artifact-policy\.invalid)\//, route => {
      const url = route.request().url();
      hits.push(url);
      if (url !== js && url !== plain && url !== binary) return route.abort();
      return route.fulfill({ contentType: url === plain ? 'text/plain' : 'text/javascript',
        headers: { 'Access-Control-Allow-Origin': '*', 'X-Content-Type-Options': 'nosniff' },
        body: url === binary ? Buffer.from([0xc3, 0x28]) : script });
    });
    const dialog = p.getByRole('dialog', { name: 'Artifact external pins' });
    const fetch = dialog.getByRole('button', { name: 'Fetch pins', exact: true });
    const blocked = async (label: string, html: string, diagnostic: string, expectedFetch?: string, noninteractive?: 'html' | 'files') => {
      const putCount = puts.length, hitCount = hits.length;
      if (!await p.evaluate(({ pageId, html }) => window.__canvas.pageSetText(window.__canvas.S.nodes[pageId], html), { pageId, html })) {
        throw new Error('Could not edit the source-page fixture');
      }
      let message: string | null;
      if (noninteractive) {
        message = await p.evaluate(async ({ id, html, noninteractive }) => {
          const C = window.__canvas;
          const input = noninteractive === 'files' ? { files: { 'index.html': html, 'chart.js': 'document.title = "Local chart";' } } : { html };
          try { await C.artPublish(C.S.nodes[id], input); return null; }
          catch (error) { return error instanceof Error ? error.message : String(error); }
        }, { id: artifact.id, html, noninteractive });
      } else {
        const previous = await p.evaluateHandle(() => document.getElementById('toast')!.firstChild);
        await p.evaluate(id => { const C = window.__canvas; C.jumpNode(C.S.nodes[id]); }, pageId);
        await p.locator('#open-palette').click();
        await p.locator('#pal-in').fill('>wb-artifact-publish');
        await p.locator('#pal-list [data-command="wb-artifact-publish"]').click();
        if (expectedFetch && html.includes(expectedFetch) && (expectedFetch === plain || expectedFetch === binary)) await fetch.click();
        const failure = await p.waitForFunction(previous => {
          const toast = document.getElementById('toast')!;
          return toast.firstChild !== previous && toast.textContent?.startsWith('Publish failed') ? toast.textContent : null;
        }, previous, { timeout: 3500 }).catch(() => null);
        message = failure ? await failure.jsonValue() : null;
        await previous.dispose();
      }
      const head = await (await api('/api/artifact/' + id)).json().then(j => j.meta.head);
      const downloads = hits.slice(hitCount);
      check(label, !!message?.includes(diagnostic) && puts.length === putCount && head === artifact.head &&
        downloads.join(' ') === (expectedFetch ?? '') && await dialog.isHidden() &&
        await p.evaluate(({ pageId, html }) => window.__canvas.pageText(pageId) === html, { pageId, html }), { message, attemptedPut: puts.length !== putCount, downloads });
      if (await dialog.isVisible()) await p.keyboard.press('Escape');
    };
    await blocked('An off-list dependency is refused before PUT', pinned('https://artifact-policy.invalid/example.js'), 'CDN allow-list');
    await blocked('An invalid supplied pin is refused, not refreshed', pinned(js, 'sha384-invalid'), 'integrity');
    await blocked('A pinned dependency with different bytes leaves the working head unchanged', pinned(js, sri('different')), 'integrity mismatch', js);
    await blocked('A missing pin on the noninteractive publish path leaves the working head unchanged', `<script src="${js}"></script>`, 'integrity', undefined, 'html');
    await blocked('Fetching a missing pin validates MIME before review or PUT', `<script src="${plain}"></script>`, 'MIME', plain);
    await blocked('Fetching a missing pin validates UTF-8 before review or PUT', `<script src="${binary}"></script>`, 'UTF-8', binary);
    for (const attr of ['async', 'defer']) {
      await blocked(`A classic external script with ${attr} is refused, not run early`, pinned(js, sri(script), attr), attr);
    }
    await blocked('File patches check script scheduling in the merged document before PUT',
      '<script defer src="./chart.js"></script>', 'defer', undefined, 'files');
    await blocked('A non-SemVer numeric prerelease with a leading zero is not an exact pin',
      pinned(js.replace('1.2.3', '1.2.3-rc.01')), 'CDN allow-list');
    await blocked('A SemVer core component outside the safe integer range is refused',
      pinned(js.replace('1.2.3', '9007199254740992.2.3')), 'CDN allow-list');
    await blocked('Declarative shadow templates are refused rather than partially materialized',
      `<div><template shadowrootmode="open"><p>Shadow chart</p></template></div>`, 'shadow');
  } finally {
    try {
      await p.evaluate(ids => { for (const id of ids) if (id) window.__canvas.removeNode(id); }, [sourceId, id]);
      await settled(p);
    } finally { await p.close(); }
  }
});
