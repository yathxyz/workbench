import { createHash } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Frame } from 'playwright-core';
import { artifactContent, artifactFrame, check, section, sleep, state, until } from '../shared.mts';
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
    const card = p.locator(`.node[data-id="${node}"]`), outer = card.locator('iframe.art-frame');
    const frame = async () => {
      await artifactContent(outer).locator('#policy-mark').waitFor({ state: 'attached', timeout: 5000 });
      await p.waitForFunction(id => window.__canvas.live[id]?.hello, artifact.id, { timeout: 5000 });
      return artifactFrame(outer);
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
    check('Artifact browsing context does not delegate popup authority',
      !(await (await first.frameElement()).getAttribute('sandbox'))?.split(/\s+/).includes('allow-popups'));
    const mediaPolicy = await first.locator('meta[http-equiv="Content-Security-Policy"]').getAttribute('content');
    check('The artifact sends an explicit browser WebRTC deny policy', mediaPolicy?.split(';').some(v => v.trim() === "webrtc 'block'"), mediaPolicy);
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

await section('Trusted artifact embedding and native link consent', async () => {
  const p = await dpage(true, { isolated: true });
  p.setDefaultTimeout(5000);
  const requests: { path?: string; referer?: string }[] = [];
  const destination = createServer((req, res) => {
    requests.push({ path: req.url, referer: req.headers.referer });
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<title>Loopback guide</title><p>Guide contents</p>');
  });
  let node: string | undefined;
  try {
    destination.listen(0, '127.0.0.1');
    await once(destination, 'listening');
    const origin = `http://127.0.0.1:${(destination.address() as AddressInfo).port}`;
    const path = '/guide?chapter=one%20two&literal=%3Cnote%3E';
    const href = origin + path + '#details';
    const readHere = origin + '/read-here';
    const html = `<a id="local" href="#notes">Go to notes</a>
      <a id="guide" href="${href.replace('&', '&amp;')}" target="_blank"><span>Read the guide</span></a>
      <p id="notes">Notes</p><button id="read-here">Read here</button>
      <script>document.getElementById('read-here').onclick = () => location.assign(${JSON.stringify(readHere)});</script>`;
    node = await p.evaluate(async html => {
      const n = await window.__canvas.newArtifact('Guide reader \u202e', html, {});
      await window.__canvas.openView('artifact', { kind: 'artifact', id: n.id });
      return n.id;
    }, html);
    const outer = p.locator(`.artifact-view[data-artifact="${node}"] iframe.art-frame`);
    const content = artifactContent(outer), link = content.getByText('Read the guide');
    await link.waitFor();
    const frame = await artifactFrame(outer);
    const policy = await outer.contentFrame().locator('meta[http-equiv="Content-Security-Policy"]').getAttribute('content');
    const opaque = await frame.evaluate(() => {
      try { void parent.document; return false; } catch (e) { return e instanceof DOMException && e.name === 'SecurityError' && self.origin === 'null'; }
    });
    const sandbox = (await content.owner().getAttribute('sandbox'))?.split(/\s+/);
    const contained = policy?.split(';').some(v => v.trim() === "frame-src 'none'") && opaque && !!sandbox?.includes('allow-scripts') &&
      !sandbox.some(v => v.startsWith('allow-popups') || v.startsWith('allow-top-navigation') || v === 'allow-same-origin');
    check('A trusted parent constrains the opaque artifact document, not the web-card shell', contained, { policy, opaque, sandbox });
    if (!contained) return;

    await frame.evaluate(async () => { await (await wb.use('permissions')).state('open'); });
    const review = p.getByRole('button', { name: 'Link request', exact: true });
    const dialog = p.getByRole('dialog', { name: 'Open the requested link?' });
    const deny = dialog.getByRole('button', { name: 'Deny', exact: true });
    const accept = dialog.getByRole('button', { name: 'Open in new tab', exact: true });
    const untouched = () => requests.length === 0 && p.context().pages().length === 1;
    await content.getByText('Go to notes').click();
    check('Same-document links still work without involving the host',
      new URL(await frame.evaluate(() => location.href)).hash === '#notes' && await review.isHidden());

    await link.click();
    await review.waitFor();
    check('An external link with a popup target only offers a fixed native review; it does not take host focus or reach the destination',
      await dialog.isHidden() && untouched() && await outer.evaluate(el => document.activeElement === el));
    await review.evaluate(el => (el as HTMLButtonElement).click());
    check('Synthetic activation of Link request cannot open consent', await dialog.isHidden());
    await review.click();
    const fullAddress = dialog.locator('#artifact-link-address');
    check('The review starts on Deny and shows the full isolated address and escaped artifact name',
      await deny.evaluate(el => document.activeElement === el) &&
      await fullAddress.evaluate(el => getComputedStyle(el).unicodeBidi === 'isolate') &&
      await fullAddress.textContent() === href && await dialog.locator('#artifact-link-name').textContent() === 'Guide reader \\u202E');
    await accept.evaluate(el => (el as HTMLButtonElement).click());
    check('A synthetic click cannot approve an external link', await dialog.isVisible() && untouched());
    await p.keyboard.press('Enter');
    check('The focused Deny dismisses the request without opening anything', await review.isHidden() && await dialog.isHidden() && untouched());

    await content.locator('#guide').press('Enter');
    await review.waitFor();
    await p.evaluate(() => window.__canvas.openView('canvas'));
    check('Leaving the originating view dismisses its link without unloading its artifact', await review.isHidden() && !frame.isDetached() && untouched());

    await p.evaluate(id => window.__canvas.openView('artifact', { kind: 'artifact', id }), node);
    await link.click({ button: 'middle' });
    await review.waitFor(); await review.click();
    const [opened] = await Promise.all([p.context().waitForEvent('page', { timeout: 5000 }), accept.click()]);
    try {
      await opened.getByText('Guide contents').waitFor();
      check('Only trusted confirmation opens the reviewed HTTP(S) URL in a new tab without opener or referrer',
        opened.url() === href && await opened.evaluate(() => opener === null) &&
        requests.filter(r => r.path !== '/favicon.ico').length === 1 && requests[0]?.path === path && !requests[0].referer, requests);
    } finally { await opened.close(); }
    await p.bringToFront();

    // An ordinary page navigation from authored script is independent of the bridge's link listener.
    // Exercise only once the trusted embedding protection above is known to be installed.
    await outer.contentFrame().locator('body').evaluate(() => {
      document.addEventListener('securitypolicyviolation', event => { document.body.dataset.blocked = event.effectiveDirective; });
    });
    await content.getByRole('button', { name: 'Read here' }).click();
    const blocked = await until(() => outer.contentFrame().locator('body').getAttribute('data-blocked').then(v => v === 'frame-src'), 2000, 25);
    check('The trusted parent blocks native artifact document navigation before the loopback destination receives it',
      blocked && !requests.some(r => r.path === '/read-here'), requests);
  } finally {
    if (node) await p.evaluate(id => window.__canvas.removeNode(id!), node).catch(() => {});
    await p.close();
    await new Promise<void>(resolve => destination.close(() => resolve()));
  }
});

async function observeStun() {
  const socket = createSocket('udp4'), observed = { packets: 0 };
  socket.on('message', data => {
    if (data.length >= 20 && data.readUInt16BE() === 1 && data.readUInt32BE(4) === 0x2112a442) observed.packets++;
  });
  socket.bind(0, '127.0.0.1');
  await once(socket, 'listening');
  return { socket, observed, port: socket.address().port };
}

async function iceOffer(port: number) {
  const rtc = new RTCPeerConnection({ iceServers: [{ urls: `stun:127.0.0.1:${port}` }] });
  try {
    rtc.createDataChannel('local diagnostic');
    await rtc.setLocalDescription(await rtc.createOffer());
    return rtc;
  } catch (error) { rtc.close(); throw error; }
}

await section('Browser WebRTC policy: controlled loopback observation', async () => {
  const p = await dpage(true, { isolated: true });
  const version = state.browser.version();
  let ignoresDirective = false, node: string | undefined;
  p.on('console', message => { if (/unrecognized.*directive.*\bwebrtc\b/i.test(message.text())) ignoresDirective = true; });
  try {
    node = await p.evaluate(async mark => (await window.__canvas.newArtifact('Local media policy diagnostic', mark, {})).id, mark);
    const outer = p.locator(`.node[data-id="${node}"] .art-frame`);
    await artifactContent(outer).locator('#policy-mark').waitFor({ state: 'attached', timeout: 5000 });
    const frame = await artifactFrame(outer);
    const embedding = await outer.contentFrame().locator('meta[http-equiv="Content-Security-Policy"]').getAttribute('content');
    const media = await frame.locator('meta[http-equiv="Content-Security-Policy"]').getAttribute('content');
    if (!embedding?.includes("frame-src 'none'") || !media?.includes("webrtc 'block'")) {
      check('Loopback observation requires the installed browser policies', false, { embedding, media });
      return;
    }

    const control = await observeStun();
    try {
      const peer = await p.evaluateHandle(iceOffer, control.port);
      try { await until(() => control.observed.packets > 0, 2500, 25); }
      finally { await peer.evaluate(rtc => rtc.close()); await peer.dispose(); }
    } finally { control.socket.close(); }
    check(`Chromium ${version}: the unrestricted control sends STUN to the loopback observer`, control.observed.packets > 0, control.observed);
    if (!control.observed.packets) return;

    const confined = await observeStun();
    try {
      let policyError = false;
      const peer = await frame.evaluateHandle(iceOffer, confined.port).catch(error => {
        if (!/\b(?:SecurityError|NotAllowedError)\b/.test(String(error))) throw error;
        policyError = true;
      });
      try { await sleep(2500); }
      finally { if (peer) { await peer.evaluate(rtc => rtc.close()); await peer.dispose(); } }
      const data = { browser: version, controlStun: control.observed.packets, artifactStun: confined.observed.packets, ignoresDirective, policyError };
      console.log('WebRTC loopback observation:', data);
      if (ignoresDirective) console.log(`Chromium ${version} does not recognize CSP webrtc; no WebRTC egress guarantee on that build.`);
      else check('The installed browser WebRTC policy sends no loopback STUN', confined.observed.packets === 0, data);
    } finally { confined.socket.close(); }
  } finally {
    if (node) await p.evaluate(id => window.__canvas.removeNode(id!), node).catch(() => {});
    await p.close();
  }
});
