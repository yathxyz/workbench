import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Frame, FrameLocator, Page } from 'playwright-core';
import { check, section, sleep } from '../shared.mts';
import { dpage } from '../daemon.mts';

// The mail pane (HTML mail as a Workbench page, step 4), mounted directly. Every remote address in
// the synthetic hostile mail points at a loopback receiver, which must see no request at all.
type Sample = { name: string; html: string; targets: string[]; kept?: string[]; removed?: string[] };
// Markup whose serialisation parses into new elements (mutation through MathML foreign content).
// A typical table-layout newsletter: must be shown, not refused.
const newsletter = (R: string) => `<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Transitional//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-transitional.dtd">
<html xmlns="http://www.w3.org/1999/xhtml" lang="en"><head><meta http-equiv="Content-Type" content="text/html; charset=UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>Weekly notes</title>
<style type="text/css">body { margin: 0; padding: 0; } table td { border-collapse: collapse; } @media only screen and (max-width: 600px) { .col { width: 100% !important; } }</style>
<!--[if mso]><style>table { border-collapse: collapse; }</style><![endif]--></head>
<body style="margin:0;padding:0;background-color:#f4f4f4;"><center>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#f4f4f4"><tr><td align="center">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="max-width:600px;">
<tr><td style="padding:10px;font-size:12px;" align="right"><a href="${R}/news/web-view" style="color:#666;">View in browser</a></td></tr>
<tr><td><a href="${R}/news/article-1"><img src="${R}/news/header.png" width="600" alt="Weekly notes" style="display:block;border:0;"></a></td></tr>
<tr><td class="col" style="padding:20px;font-family:Arial,sans-serif;font-size:16px;line-height:24px;color:#333;"><h1 style="margin:0 0 10px;">This week</h1>
<p>Hello reader,<br>here is what happened.</p><ul><li><a href="${R}/news/article-1">First article</a> &mdash; a summary&nbsp;of it.</li><li><a href="${R}/news/article-2">Second article</a></li></ul>
<p>Reply to <a href="mailto:editor@example.org">editor@example.org</a>.</p></td></tr>
<tr><td style="padding:20px;font-size:11px;color:#999;" align="center">Example Org, 1 Example Street<br><a href="${R}/news/unsubscribe?u=reader@example.org">Unsubscribe</a>
<img src="${R}/news/open.gif?u=reader@example.org" width="1" height="1" alt="" style="display:none"></td></tr>
</table></td></tr></table></center></body></html>`;
// Markup whose stripped serialisation parses into a different tree (misnested forms).
const misnested = '<form><div></form><form>text</form></div>';
const mutating = (R: string) => `<math><mtext><table><mglyph><style><a href="${R}/math-style">x</a><img src="${R}/math.png" onerror="top.postMessage('ran:mxss', '*')"></style></mglyph></table></mtext></math>`;
type Prepared = { error?: string; targets?: string[]; head?: string[]; csp?: string | null; left?: string[]; kept?: Record<string, boolean>; removed?: Record<string, boolean> };

const TOKEN = 'mail-fixture-token-6c1f';
const samples = (R: string): Sample[] => [
  { name: 'script', html: `<p>${TOKEN}</p><script>top.postMessage('ran:script', '*'); document.body.dataset.ran = 'script';</script>`,
    targets: [], kept: ['script'] },
  { name: 'remote image and tracking pixel', html: `<img src="${R}/image.png" alt="logo"><img src="${R}/pixel.gif?to=reader@example.org" width="1" height="1" alt="">`,
    targets: [], kept: [`img[src="${R}/image.png"]`] },
  { name: 'CSS url() and @import', html: `<style>@import url("${R}/import.css"); body { background: url(${R}/background.png) } @font-face { font-family: f; src: url(${R}/font.woff2) } p { font-family: f }</style><p style="background-image: url('${R}/inline.png')">styled</p>`,
    targets: [], kept: ['style', 'p[style]'] },
  { name: 'form', html: `<form action="${R}/post" method="post"><input name="q" value="secret"><button formaction="${R}/button">Send</button><input type="submit" formaction="${R}/submit"></form>`,
    targets: [], kept: ['form', 'button', 'input[name=q]'], removed: ['[action]', '[formaction]'] },
  { name: 'meta refresh', html: `<meta http-equiv="refresh" content="1;url=${R}/refresh"><meta name="viewport" content="width=device-width"><p>wait</p>`,
    targets: [], kept: ['meta[name=viewport]'], removed: ['meta[http-equiv=refresh]'] },
  { name: 'iframe, srcdoc, object and embed', html: `<iframe src="${R}/frame"></iframe><iframe srcdoc="<a href='${R}/srcdoc-link'>inner</a><meta http-equiv='refresh' content='1;url=${R}/srcdoc-refresh'><img src='${R}/srcdoc-image.png'>"></iframe><object data="${R}/object"></object><embed src="${R}/embed">`,
    targets: [], removed: ['iframe', 'object', 'embed'] },
  { name: 'nested frame elements', html: `<p>frames</p><portal src="${R}/portal"></portal><fencedframe src="${R}/fenced"></fencedframe><object data="data:text/html,<a href='${R}/object-data'>o</a>" type="text/html"></object><embed src="data:text/html,<a href='${R}/embed-data'>e</a>" type="text/html">`,
    targets: [], removed: ['portal', 'fencedframe', 'object', 'embed'] },
  { name: 'SVG animation of a link target', html: `<svg width="120" height="30"><a><set attributeName="href" to="${R}/smil-set"/><animate attributeName="xlink:href" values="${R}/smil-animate" dur="1s"/><animate attributeName="opacity" values="1;0.9" dur="1s"/><text x="5" y="20">animated</text></a></svg>`,
    targets: [], kept: ['animate[attributeName=opacity]'], removed: ['set', 'animate[attributeName="xlink:href"]'] },
  { name: 'javascript: and data: links', html: `<a href="javascript:top.postMessage('ran:javascript', '*')">run</a> <a href="data:text/html,<script>top.postMessage('ran:data', '*')</script>">data</a> <a href="${R}/login" target="_blank" ping="${R}/ping">https://www.example.org/</a> <a name="top">no target</a>`,
    targets: [`javascript:top.postMessage('ran:javascript', '*')`, `data:text/html,<script>top.postMessage('ran:data', '*')</script>`, `${R}/login`],
    kept: ['a[target=_blank]', 'a[name=top]'] },
  { name: 'event handler attributes', html: `<img src="data:," alt="broken" onerror="top.postMessage('ran:onerror', '*')"><div onclick="top.postMessage('ran:onclick', '*')" onmouseover="top.postMessage('ran:onmouseover', '*')">hover</div><details open ontoggle="top.postMessage('ran:ontoggle', '*')"><summary>s</summary></details>`,
    targets: [], kept: ['img[onerror]', 'div[onclick]'] },
  { name: 'base', html: `<base href="${R}/base/"><a href="relative.html">relative</a><img src="relative.png" alt="">`,
    targets: ['relative.html'], removed: ['base'] },
  { name: 'SVG with script and links', html: `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="120" height="60" onload="top.postMessage('ran:svg-onload', '*')"><script>top.postMessage('ran:svg-script', '*')</script><a href="${R}/svg-href"><text x="5" y="20">first</text></a><a xlink:href="${R}/svg-xlink"><text x="5" y="45">second</text></a><image href="${R}/svg-image.png" width="10" height="10"/></svg>`,
    targets: [`${R}/svg-href`, `${R}/svg-xlink`, `${R}/svg-image.png`], kept: ['svg script', 'svg image'] },
  { name: 'MathML link', html: `<math><mrow href="${R}/math-href"><mi>x</mi></mrow></math>`, targets: [`${R}/math-href`], kept: ['math mrow'] },
  { name: 'href and xlink:href on one link', html: `<svg width="120" height="30"><a href="${R}/both-href" xlink:href="${R}/both-xlink"><text x="5" y="20">both</text></a></svg>`,
    targets: [`${R}/both-href`, `${R}/both-xlink`] },
  { name: 'link inside a removed object', html: `<object data="${R}/object-outer"><a href="${R}/inside-object">fallback</a></object>`, targets: [`${R}/inside-object`], removed: ['object'] },
  { name: 'ordinary newsletter', html: newsletter(R), targets: [`${R}/news/web-view`, `${R}/news/article-1`, `${R}/news/article-1`, `${R}/news/article-2`, 'mailto:editor@example.org', `${R}/news/unsubscribe?u=reader@example.org`],
    kept: ['table[role=presentation]', `img[src="${R}/news/header.png"]`, 'td[style]', 'style'] },
  { name: 'link prefetch, preconnect and stylesheet', html: `<link rel="stylesheet" href="${R}/style.css"><link rel="dns-prefetch" href="//prefetch.example.org"><link rel="preconnect" href="${R}"><link rel="prefetch" href="${R}/prefetch"><link rel="icon" href="${R}/icon.png"><p>links</p>`,
    targets: [], removed: ['link'] },
  { name: 'image map area', html: `<map name="m"><area shape="rect" coords="0,0,40,40" href="${R}/area" alt="area"></map><img usemap="#m" src="data:," width="40" height="40" alt="map">`,
    targets: [`${R}/area`], kept: ['area'] },
  { name: 'declarative shadow root', html: `<div><template shadowrootmode="open"><a href="${R}/shadow">shadow</a><meta http-equiv="refresh" content="1;url=${R}/shadow-refresh"><form action="${R}/shadow-post"></form></template></div>`,
    targets: [`${R}/shadow`] },
  { name: 'SVG style', html: `<svg><style><a href="${R}/svg-style">in svg style</a></style></svg>`, targets: [`${R}/svg-style`] },
  { name: 'noscript', html: `<noscript><a href="${R}/noscript">ns</a><meta http-equiv="refresh" content="1;url=${R}/noscript-refresh"></noscript>`, targets: [`${R}/noscript`] },
];

// Prepare in the page and inspect the result in a second inert parse, descending into templates.
function prepare(p: Page, html: string, sample?: Sample): Promise<Prepared> {
  return p.evaluate(({ html, kept, removed }) => {
    const mail = window.__canvas.mail;
    let prepared: { doc: string; targets: { href: string }[] };
    try { prepared = mail.prepareMailHtml(html); } catch (e) { return { error: String(e instanceof Error ? e.message : e) }; }
    const doc = document.createElement('template').content.ownerDocument, root = doc.createElement('html');
    root.innerHTML = prepared.doc;
    const all = (selector: string) => {
      const found: Element[] = [], stack: ParentNode[] = [root];
      while (stack.length) for (const e of stack.pop()!.querySelectorAll(`${selector}, template`)) {
        if (e.matches(selector)) found.push(e);
        if (e.localName === 'template') stack.push((e as HTMLTemplateElement).content);
      }
      return found;
    };
    const head = root.querySelector(':scope > head');
    const metas = all('meta[http-equiv]');
    const left = [
      ...all('link, base').map(e => e.outerHTML),
      ...metas.slice(2).map(e => e.outerHTML),
      ...all('*').filter(e => e.hasAttribute('href') || e.hasAttributeNS('http://www.w3.org/1999/xlink', 'href')).map(e => e.outerHTML),
      ...all('[action], [formaction]').map(e => e.outerHTML),
    ];
    return {
      targets: prepared.targets.map(t => t.href),
      head: Array.from(head?.children ?? []).slice(0, 3).map(e => e.outerHTML),
      csp: head?.children[2]?.getAttribute('content') ?? null,
      left,
      kept: Object.fromEntries(kept.map(s => [s, all(s).length > 0])),
      removed: Object.fromEntries(removed.map(s => [s, all(s).length === 0])),
    };
  }, { html, kept: sample?.kept ?? [], removed: sample?.removed ?? [] });
}

const innerFrame = async (p: Page): Promise<{ locator: FrameLocator; frame: Frame }> => {
  const locator = p.locator('#mail-fixture iframe.mail-frame').contentFrame().frameLocator('iframe.mail-content');
  const frame = (await (await locator.owner().elementHandle({ timeout: 5000 })).contentFrame())!;
  return { locator, frame };
};

const CLICKABLE = 'a, area, button, input[type=submit], summary';
// Click every link, area and submit control, then the frame by position for pointer handlers.
async function clickAll(p: Page, locator: FrameLocator): Promise<number> {
  let clicked = 0;
  for (const target of await locator.locator(CLICKABLE).all()) {
    try { await target.click({ force: true, timeout: 1500 }); clicked++; } catch {}
  }
  const box = await p.locator('#mail-fixture').boundingBox();
  if (box) for (let y = 5; y < box.height; y += 25) await p.mouse.click(box.x + 20, box.y + y);
  return clicked;
}

await section('Mail frame: inert strip, empty sandbox, closed network', async () => {
  const hits: string[] = [];
  const receiver = createServer((req, res) => {
    hits.push(`${req.method} ${req.url}`);
    res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(`<p>${TOKEN}-remote</p>`);
  });
  receiver.listen(0, '127.0.0.1'); await once(receiver, 'listening');
  const R = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}`;
  const p = await dpage(true, { isolated: true });
  // Chromium reports a request the policy blocks as one that failed; none may reach the receiver.
  const seen = new Map<import('playwright-core').Request, { url: string; failure?: string; answered?: boolean }>();
  p.on('request', r => { if (r.url().startsWith(R)) seen.set(r, { url: r.url() }); });
  p.on('requestfailed', r => { const s = seen.get(r); if (s) s.failure = r.failure()?.errorText; });
  p.on('response', r => { const s = seen.get(r.request()); if (s) s.answered = true; });
  const leaks = () => ({ hits: [...hits], unblocked: [...seen.values()].filter(s => s.answered || !/^(?:csp|net::ERR_BLOCKED_BY_CSP)$/.test(s.failure ?? '')) });
  const closed = () => { const l = leaks(); return l.hits.length === 0 && l.unblocked.length === 0; };
  const ran = () => p.evaluate(() => (window as any).__mailRan as string[]);
  const mount = (html: string, raw: boolean) => p.evaluate(({ html, raw }) => {
    const mail = window.__canvas.mail, holder = document.createElement('div');
    holder.id = 'mail-fixture'; holder.style.cssText = 'position:fixed;left:0;top:0;width:640px;height:900px;z-index:2147483647;background:#fff';
    document.body.append(holder);
    if (!raw) { const pane = (window as any).__mailPane = mail.mountMailPane(holder, html); return pane.targets.length as number; }
    // The markup without the strip, under the same policy and frames.
    const doc = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="x-dns-prefetch-control" content="off"><meta http-equiv="Content-Security-Policy" content="${mail.MAIL_CSP}"></head><body>${html}</body></html>`;
    // Built here as the pane builds its frames: only prepared mail can reach the pane's own.
    const probe = mail.mountMailPane(holder, '<p>probe</p>');
    const embedding = holder.querySelector<HTMLIFrameElement>('iframe.mail-frame')!.srcdoc;
    probe.close();
    const outer = document.createElement('iframe');
    outer.className = 'mail-frame'; outer.referrerPolicy = 'no-referrer';
    outer.onload = () => {
      const host = outer.contentDocument;
      if (host?.URL !== 'about:srcdoc') return;
      outer.onload = null;
      const inner = host.createElement('iframe');
      inner.className = 'mail-content'; inner.referrerPolicy = 'no-referrer'; inner.setAttribute('sandbox', ''); inner.srcdoc = doc;
      host.body.append(inner);
    };
    outer.srcdoc = embedding; holder.append(outer);
    (window as any).__mailPane = { close: () => outer.remove() };
    return 0;
  }, { html, raw });
  const unmount = () => p.evaluate(() => { (window as any).__mailPane.close(); document.querySelector('#mail-fixture')!.remove(); });
  const shown = async () => { const f = await innerFrame(p); await f.locator.locator('body').waitFor({ state: 'attached', timeout: 5000 }); return f; };
  try {
    const csp = await p.evaluate(() => window.__canvas.mail.MAIL_CSP as string);
    check('The mail policy allows no network', csp === "default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; media-src 'none'; connect-src 'none'; frame-src 'none'; child-src 'none'; worker-src 'none'; form-action 'none'; base-uri 'none'; webrtc 'block'", csp);

    const all = samples(R);
    for (const sample of all) {
      const r = await prepare(p, sample.html, sample);
      if (r.error) { check(`Mail strip: ${sample.name} is shown`, false, r.error); continue; }
      check(`Mail strip: ${sample.name}: removed targets in document order`, JSON.stringify(r.targets) === JSON.stringify(sample.targets), r.targets);
      check(`Mail strip: ${sample.name}: nothing that navigates or loads outside the policy is left`, r.left!.length === 0, r.left);
      check(`Mail strip: ${sample.name}: the policy is first in the head`,
        r.head![0] === '<meta charset="utf-8">' && r.head![1] === '<meta http-equiv="x-dns-prefetch-control" content="off">' && r.csp === csp, r.head);
      check(`Mail strip: ${sample.name}: nothing else is touched`, Object.values(r.kept!).every(Boolean), r.kept);
      check(`Mail strip: ${sample.name}: the listed elements are removed`, Object.values(r.removed!).every(Boolean), r.removed);
    }
    const limit = 2_097_152;
    const refused = async (name: string, html: string, reason: RegExp) => {
      const r = await prepare(p, html);
      check(`Mail strip refuses ${name}`, r.error !== undefined && reason.test(r.error), r);
    };
    await refused('ill-formed Unicode', '<p>\ud800</p>', /well-formed/);
    await refused('a part over 2 MiB', 'x'.repeat(limit + 1), /2 MiB/);
    check('Mail strip accepts a part of exactly 2 MiB', !(await prepare(p, 'x'.repeat(limit))).error);
    const frameset = `<html><head><title>frames</title></head><frameset cols="50%,50%"><frame src="${R}/frame-left"><frame src="data:text/html,<a href='${R}/frame-data'>f</a>"></frameset></html>`;
    const fs = await prepare(p, frameset, { name: 'frameset', html: frameset, targets: [], removed: ['frameset', 'frame'] });
    check('Mail strip: a frameset document loses its frames', !fs.error && Object.values(fs.removed!).every(Boolean) && fs.left!.length === 0, fs);
    const reparsed = await prepare(p, misnested);
    check('Mail strip refuses markup that reparses into a different tree with nothing to strip', /parsed again/.test(reparsed.error ?? ''), reparsed);
    const mutated = await prepare(p, mutating(R));
    check('Mail strip refuses markup that parses differently again, or leaves nothing after the second parse',
      mutated.error ? /parsed again/.test(mutated.error) : mutated.left!.length === 0, mutated);
    console.log('MathML mutation sample:', mutated.error ?? mutated.targets);

    // One hostile message with everything above, mounted as the pane mounts it.
    await p.evaluate(() => { (window as any).__mailRan = []; addEventListener('message', e => (window as any).__mailRan.push(String(e.data))); });
    const hostile = all.map(s => s.html).join('\n');
    const listed = await mount(hostile, false);
    check('The mail pane lists every removed target', listed === all.reduce((n, s) => n + s.targets.length, 0), listed);
    const { locator, frame } = await shown();
    const sandbox = await (await frame.frameElement()).getAttribute('sandbox');
    check('The mail frame has an empty sandbox', sandbox === '', sandbox);
    const policy = await locator.locator('meta[http-equiv="Content-Security-Policy"]').getAttribute('content', { timeout: 2000 }).catch(() => null);
    check('The mail frame document carries the mail policy', policy === csp, policy);
    check('The mail HTML is not in the Workbench document', !(await p.evaluate(t => document.documentElement.outerHTML.includes(t), TOKEN)));
    check('The mail frame shows the mail', await locator.locator('p', { hasText: TOKEN }).count().catch(() => 0) > 0);
    check('No nested frame renders in the mail frame', await locator.locator('iframe, frame, frameset, object, embed, portal, fencedframe').count() === 0 && frame.childFrames().length === 0, frame.childFrames().map(c => c.url()));
    const clicked = await clickAll(p, locator);
    await sleep(2500);   // past the one-second refreshes
    check('Clicks reach the mail frame', clicked >= 8, clicked);
    check('The loopback receiver saw no request, and the browser blocked every attempt', closed(), leaks());
    check('No script or handler in the mail ran', (await ran()).length === 0, await ran());
    check('No script in the mail changed its document', await locator.locator('body[data-ran]').count().catch(() => -1) === 0);
    check('Clicking links and submitting forms did not navigate the mail frame', frame.url() === 'about:srcdoc' && !frame.isDetached(), frame.url());
    await unmount();

    await mount(frameset, false);
    const fsFrame = await shown();
    await sleep(1500);
    check('A frameset mail renders no frame and sends no request',
      fsFrame.frame.childFrames().length === 0 && await fsFrame.locator.locator('frame, frameset').count() === 0 && closed(), { child: fsFrame.frame.childFrames().map(c => c.url()), ...leaks() });
    await unmount();

    // Without the strip, the policy, the empty sandbox and the outer frame-src 'none' alone must
    // keep meta refresh, <base>, live links, forms and the nested srcdoc frame from the network.
    // A followed link replaces the frame, so each control is clicked in a fresh frame.
    const raw = hostile + mutating(R);
    await mount(raw, true);
    const first = await shown();
    const controls = await first.locator.locator(CLICKABLE).count();
    await sleep(2500);
    check('Unstripped: meta refresh and <base> send no request', closed(), leaks());
    const outcomes: string[] = [];
    for (let i = 0; i <= controls; i++) {
      await unmount(); await mount(raw, true);
      const f = await shown();
      // The last round clicks the link inside the nested srcdoc frame.
      let target = i < controls ? f.locator.locator(CLICKABLE).nth(i) : f.locator.frameLocator('iframe[srcdoc]').locator('a');
      const what = await target.evaluate(e => e.localName, undefined, { timeout: 1500 }).catch(() => '?');
      // An area is clicked through its image; markup that renders nothing (an SVG style's content) cannot be.
      if (what === 'area') target = f.locator.locator('img[usemap]');
      if (!await target.boundingBox({ timeout: 1500 }).catch(() => null)) { outcomes.push(`${i} ${what}: not rendered`); continue; }
      try { await target.click({ force: true, position: { x: 5, y: 5 }, timeout: 1500 }); } catch { outcomes.push(`${i} ${what}: not clicked`); continue; }
      await sleep(300);
      outcomes.push(`${i} ${what}: ${f.frame.isDetached() ? 'detached' : f.frame.url()}`);
    }
    await sleep(1500);
    console.log('Unstripped clicks:', outcomes.join(', '));
    check('Unstripped: every rendered control was clicked', !outcomes.some(o => o.endsWith('not clicked')) && outcomes.filter(o => o.endsWith('not rendered')).length <= 1, outcomes);
    check('Unstripped: live links, forms and the nested srcdoc frame send no request', closed(), leaks());
    check('Unstripped: no script or handler ran', (await ran()).length === 0, await ran());
    await unmount();
  } finally {
    await p.close();
    receiver.close();
  }
});
