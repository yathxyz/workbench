import { createHash } from 'node:crypto';
import type { Frame } from 'playwright-core';
import { check, section, until } from '../shared.mts';
import { api, dpage, settled } from '../daemon.mts';

const cdn = 'https://cdn.jsdelivr.net/npm/artifact-policy-fixture';
const scriptUrl = `${cdn}@1.2.3/mark.js`, revisedUrl = `${cdn}@1.2.4/mark.js`, coldUrl = `${cdn}@1.2.5/mark.js`;
const styleUrl = `${cdn}@1.2.3/mark.css`, invalidUrl = 'https://artifact-policy.invalid/mark.js';
const script = 'document.querySelector("#policy-mark").dataset.result = "</script>";';
const style = '#policy-mark { color: rgb(17, 81, 149); }';
const sri = (text: string, alg: 'sha256' | 'sha384' | 'sha512' = 'sha384') => `${alg}-${createHash(alg).update(text).digest('base64')}`;
const mark = '<p id="policy-mark">A chart</p>';
const tagged = (url: string, integrity?: string) => `<script src="${url}"${integrity ? ` integrity="${integrity}"` : ''}></script>`;
const report = (url: string, integrity: string) => `<!doctype html><html lang="en"><head><link rel="stylesheet" href="${styleUrl}" integrity="${sri(style, 'sha256')}"></head><body>${mark}${tagged(url, integrity)}</body></html>`;

await section('Artifact frame pins and closed network', async () => {
  const p = await dpage(true, { isolated: true });
  const requests: { url: string; fromHost: boolean; type: string; referer?: string; cookie?: string }[] = [];
  let offline = false, node: string | undefined, revision: string;
  const fixture = p.context();
  await fixture.route(/https:\/\/(?:cdn\.jsdelivr\.net|artifact-policy\.invalid)\//, async route => {
    const r = route.request(), url = r.url(), headers = await r.allHeaders();
    requests.push({ url, fromHost: r.frame() === p.mainFrame(), type: r.resourceType(), referer: headers.referer, cookie: headers.cookie });
    if (offline) return route.abort('internetdisconnected');
    await route.fulfill({ contentType: url.endsWith('.css') ? 'text/css' : 'text/javascript',
      headers: { 'Access-Control-Allow-Origin': '*' }, body: url.endsWith('.css') ? style : script });
  });
  try {
    const artifact = await p.evaluate(async mark => {
      const n = await window.__canvas.newArtifact('Policy fixture', mark, { db: {} });
      return { id: n.id, head: n.head! };
    }, mark);
    node = artifact.id; revision = artifact.head;
    const card = p.locator(`.node[data-id="${node}"]`), frameSel = `.node[data-id="${node}"] iframe`;
    const frame = async () => {
      await p.frameLocator(frameSel).locator('#policy-mark').waitFor({ state: 'attached', timeout: 5000 });
      await p.waitForFunction(id => window.__canvas.live[id]?.hello, artifact.id, { timeout: 5000 });
      return (await (await p.$(frameSel))!.contentFrame())!;
    };
    const publish = async (html: string) => {
      const r = await api('/api/artifact/' + node, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ html, ifMatch: revision }) });
      if (!r.ok) throw new Error(await r.text());
      const j = await r.json(); revision = j.version;
      await p.evaluate(id => { const C = window.__canvas; return C.artMount(C.S.nodes[id], C.live[id]); }, artifact.id);
    };
    const granted = (f: Frame) => f.evaluate(async () => (await wb.use('permissions')).state('db'));
    const approve = async (f: Frame) => {
      await f.evaluate(() => { void wb.use('permissions').then(permissions => permissions.request('db')); });
      await p.click('#grant-review'); await p.locator('#grant:modal').waitFor(); await p.click('#grant-allow');
      return until(() => granted(f).then(state => state === 'granted'), 3000);
    };
    const measured = (f: Frame) => f.locator('#policy-mark').evaluate(el => ({ color: getComputedStyle(el).color,
      result: (el as HTMLElement).dataset.result, lang: document.documentElement.lang, external: !!document.querySelector('script[src], link[rel=stylesheet]') }));

    await publish(report(scriptUrl, sri(script)));
    const first = await frame();
    const m = await measured(first);
    check('Strong exact pins materialize JS and CSS inline; only the host requests those resources',
      m.result === '</script>' && m.color === 'rgb(17, 81, 149)' && m.lang === 'en' && !m.external && requests.length === 2 &&
      requests.every(r => r.fromHost && r.type === 'fetch' && !r.referer && !r.cookie), { m, requests: [...requests] });
    check('Owner grants db to the original pinned revision', await approve(first));
    await publish(report(revisedUrl, sri(script)));
    const second = await frame();
    check('Changing only the pinned script URL withdraws capability consent', (await measured(second)).result === '</script>' && await granted(second) === 'prompt');
    check('The second revision can receive its own decision', await approve(second));
    await publish(report(revisedUrl, sri(script, 'sha512')));
    const third = await frame();
    check('Changing only the pinned script digest withdraws capability consent, even for the same bytes',
      (await measured(third)).result === '</script>' && await granted(third) === 'prompt');

    offline = true;
    const previouslyRequested = requests.length;
    if (!await settled(p)) throw new Error('board revision was not saved');
    await p.reload();
    await until(() => p.evaluate(() => window.__canvas?.BOOTED));
    const cached = await measured(await frame());
    check('Verified cached assets render in a fresh document while the CDN is offline',
      cached.result === '</script>' && cached.color === 'rgb(17, 81, 149)' && requests.length === previouslyRequested, cached);
    await publish(report(coldUrl, sri(script)));
    const notice = card.locator('.art-notice');
    check('An offline cold cache names the dependency and does not assign srcdoc',
      await notice.isVisible() && (await notice.textContent())?.includes(coldUrl) && (await card.locator('iframe').getAttribute('srcdoc')) === null);
    offline = false;

    const noFetch = requests.length;
    await publish(`${mark}${tagged(coldUrl, sri(script))}${tagged(scriptUrl)}<img src="${invalidUrl}">`);
    check('An unpinned script refuses the entire document before dependency or image requests',
      await notice.isVisible() && (await notice.textContent())?.includes(scriptUrl) && (await card.locator('iframe').getAttribute('srcdoc')) === null && requests.length === noFetch);
    await publish(`${mark}<link rel="stylesheet" href="${styleUrl}">`);
    check('A stylesheet without integrity is refused by the same admission policy',
      await notice.isVisible() && (await notice.textContent())?.includes(styleUrl) && requests.length === noFetch);
    await publish(`${mark}<style>@import url("${invalidUrl}");</style>`);
    check('An authored CSS import is refused and names the dependency without requesting it',
      await notice.isVisible() && (await notice.textContent())?.includes(invalidUrl) && requests.length === noFetch);
    await publish(`${mark}${tagged(invalidUrl, sri(script))}`);
    check('An off-list URL is refused without fetching',
      await notice.isVisible() && (await notice.textContent())?.includes(invalidUrl) && requests.length === noFetch);
    await publish(`${mark}${tagged(scriptUrl, sri('different fixture bytes'))}`);
    check('Wrong-digest bytes never reach the frame or reuse another pin for the same URL',
      await notice.isVisible() && (await notice.textContent())?.includes('integrity mismatch') && (await notice.textContent())?.includes(scriptUrl) &&
      (await card.locator('iframe').getAttribute('srcdoc')) === null && requests.length === noFetch + 1);

    const beforeRuntime = requests.length;
    await publish(`${mark}<script>
      const mark = document.querySelector('#policy-mark');
      const script = document.createElement('script');
      script.src = ${JSON.stringify(scriptUrl)}; script.integrity = ${JSON.stringify(sri(script))}; script.crossOrigin = 'anonymous';
      script.addEventListener('error', () => mark.dataset.script = 'denied'); document.head.append(script);
      const css = document.createElement('link'); css.rel = 'stylesheet'; css.href = ${JSON.stringify(styleUrl)};
      css.integrity = ${JSON.stringify(sri(style))}; css.crossOrigin = 'anonymous';
      css.addEventListener('error', () => mark.dataset.css = 'denied'); document.head.append(css);
      document.addEventListener('securitypolicyviolation', event => {
        if (event.effectiveDirective.startsWith('style-src') && event.blockedURI.startsWith('https://artifact-policy.invalid')) mark.dataset.cssImport = 'denied';
      });
      const inline = document.createElement('style'); inline.textContent = ${JSON.stringify(`@import url("${invalidUrl}");`)}; document.head.append(inline);
      import(${JSON.stringify(scriptUrl)}).then(() => mark.dataset.module = 'allowed', () => mark.dataset.module = 'denied');
      fetch(${JSON.stringify(invalidUrl)}).then(() => mark.dataset.connect = 'allowed', () => mark.dataset.connect = 'denied');
    </script>`);
    const runtime = await frame();
    check('Runtime script, module and CSS loads are denied even with an allow-listed pin; frame connect is closed',
      await until(() => runtime.locator('#policy-mark').evaluate(el => {
        const d = (el as HTMLElement).dataset;
        return d.script === 'denied' && d.css === 'denied' && d.cssImport === 'denied' && d.module === 'denied' && d.connect === 'denied' && !d.result;
      }), 3000) && requests.length === beforeRuntime, requests.slice(beforeRuntime));

    await p.route('**/bridge.js', r => r.fulfill({ contentType: 'text/html', body: '<title>Sign in</title>' }));
    await p.reload();
    await notice.filter({ hasText: '/bridge.js' }).waitFor();
    check('A proxy login document is not installed as artifact bridge code', (await card.locator('iframe').getAttribute('srcdoc')) === null);
    await p.unroute('**/bridge.js');
    await publish(report(scriptUrl, sri(script)));
    check('A later artifact mount retries the serving bridge', (await measured(await frame())).result === '</script>');
  } finally {
    if (node) await p.evaluate(id => window.__canvas.removeNode(id!), node).catch(() => {});
    await p.close();
  }
});
