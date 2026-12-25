import fs from 'node:fs';
import path from 'node:path';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { H, dpage } from '../daemon.mts';
import { check, section, sleep, until } from '../shared.mts';

// HTML mail as a Workbench page (step 5): (wb-show-mail-html HTML INFO) from a page frame, the
// Links list beside the frame, spoofing marks, scheme rules and the two-step open. Synthetic
// hostile mail only; every openable address points at a loopback receiver that must see no
// request until a trusted Open in the review dialog.
const TOKEN = 'mail-show-token-91d2';
const SUBJECT_MARK = 'subject-mark-5e07';
type Row = { text: string; address: string; host: string; mismatch: boolean; warning: string; note: string; buttons: string[] };
type Shown = { result?: unknown; error?: string; kind?: string };

await section('Mail page: wb-show-mail-html, the Links list and link review', async () => {
  const hits: { url: string; referer?: string }[] = [];
  const receiver = createServer((req, res) => {
    hits.push({ url: req.url ?? '', referer: req.headers.referer });
    res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(`<p>${TOKEN}-opened</p>`);
  });
  receiver.listen(0, '127.0.0.1'); await once(receiver, 'listening');
  const port = (receiver.address() as AddressInfo).port, R = `http://127.0.0.1:${port}`;
  const dir = fs.mkdtempSync(path.join(H.notesDir, 'mail-show-'));
  fs.writeFileSync(path.join(dir, 'caller.md'), 'Evaluate in this frame.');
  const p = await dpage(true, { isolated: true });
  const nodes: string[] = [];
  try {
    await p.bringToFront();
    const source = await p.evaluate(buf => {
      const C = window.__canvas;
      const n = C.addNode({ kind: 'buffer', name: 'Mail caller', buf, snap: 'Evaluate in this frame.', x: 4000, y: 1200, w: 400, h: 270, in: null });
      C.jumpNode(n);
      return n.id;
    }, `${path.basename(dir)}/caller.md`);
    nodes.push(source);
    await p.waitForFunction(id => !!window.__canvas.live[id]?.frame, source);
    await p.evaluate(() => { (window as any).__mailRan = []; addEventListener('message', e => { if (typeof e.data === 'string' && e.data.startsWith('ran:')) (window as any).__mailRan.push(e.data); }); });

    // Evaluate in the page frame, as Edwin's H command will: HTML and INFO bound to variables.
    // The frame has the focus: otherwise the mail is only offered (N111).
    const show = async (html: string, info: [string, string][], form = '(wb-show-mail-html wb-test-mail-html wb-test-mail-info)') => {
      await p.evaluate(async id => { const C = window.__canvas; await C.openView('canvas'); if (!C.live[id]?.frame) C.jumpNode(C.S.nodes[id]); }, source);
      await p.waitForFunction(id => !!window.__canvas.live[id]?.frame, source);
      return p.evaluate(({ source, html, info, form }): Shown => {
        const C = window.__canvas, L = C.FR.L;
        C.live[source].frame.focus();
        return window.Ed.withFrame(C.live[source].frame, () => {
          L.set('wb-test-mail-html', html);
          L.set('wb-test-mail-info', L.listOf(info.map(([k, v]) => L.cons(L.intern(k), v))));
          try { L.resetOps(); return { result: L.ev(L.read(form)) }; } catch (e: any) { return { error: String(e?.message ?? e), kind: e?.kind }; }
        });
      }, { source, html, info, form });
    };
    const mailTabs = () => p.locator('#v-editor-layout .layout-tab', { hasText: /^Mail: / });
    const info: [string, string][] = [['subject', 'Quarterly statement'], ['from', 'Example <news@example.org>'], ['date', 'Mon, 1 Jan 2024 00:00:00 +0000'], ['message-id', 'fixture@example.org']];

    // Refusals: nothing opens, and the reason comes back to Scheme as a user error.
    const refusals: [string, Shown, RegExp][] = [
      ['an HTML part over 2 MiB', await show('x'.repeat(2_097_153), info), /2 MiB/],
      ['ill-formed Unicode', await show('<p>\ud800</p>', info), /well-formed/],
      ['markup that parses differently again', await show('<form><div></form><form>text</form></div>', info), /parsed again/],
      ['an unknown INFO key', await show('<p>x</p>', [['bcc', 'x@example.org']]), /INFO keys/],
      ['a duplicate INFO key', await show('<p>x</p>', [['subject', 'a'], ['subject', 'b']]), /duplicate/],
      ['an INFO value over 1024 characters', await show('<p>x</p>', [['subject', 's'.repeat(1025)]]), /1024/],
      ['a non-string INFO value', await show('<p>x</p>', [], `(wb-show-mail-html "<p>x</p>" '((subject . 5)))`), /string/],
      ['an improper INFO list', await show('<p>x</p>', [], `(wb-show-mail-html "<p>x</p>" '((subject . "a") . tail))`), /proper list/],
      ['INFO that is not an alist', await show('<p>x</p>', [], `(wb-show-mail-html "<p>x</p>" '("subject"))`), /association list/],
      ['a missing INFO', await show('<p>x</p>', [], `(wb-show-mail-html "<p>x</p>")`), /expects/],
      ['HTML that is not a string', await show('<p>x</p>', [], `(wb-show-mail-html 5 '())`), /expects/],
    ];
    for (const [name, r, reason] of refusals) check(`wb-show-mail-html refuses ${name} with a user error`, r.kind === 'user-error' && reason.test(r.error ?? ''), r);
    check('A refused mail opens no tab', await mailTabs().count() === 0);
    check('A part of exactly 2 MiB is accepted', (await show('x'.repeat(2_097_152), [['subject', 'big']])).result === true);
    await mailTabs().first().waitFor();
    await p.evaluate(() => window.__canvas.FR.L.ev(window.__canvas.FR.L.read('(wb-layout-close-tab)')));
    check('Closing the tab removes the mail and its frame', await until(async () => await mailTabs().count() === 0 && await p.locator('.layout-mail').count() === 0));

    // One hostile message: spoofed text, inert schemes, long and bidi text, all on loopback.
    const longQuery = 'q'.repeat(20_000), okQuery = 'a'.repeat(5_000);
    const html = `<p>${TOKEN}</p><script>top.postMessage('ran:script', '*')</script>
<a href="${R}/spoof">https://www.example.com/account</a>
<a href="${R}/match">${R}/match</a>
<a href="${R}/plain">Read more</a>
<a href="mailto:editor@example.org">editor@example.org</a>
<a href="mailto:thief@example.com">help@example.org</a>
<a href="javascript:top.postMessage('ran:javascript', '*')">https://example.org/</a>
<a href="data:text/html,<script>top.postMessage('ran:data', '*')</script>">data</a>
<a href="file:///etc/passwd">Your invoice</a>
<a href="http://www.example.com@127.0.0.1:${port}/credentials">www.example.com</a>
<a href="${R}/long?${longQuery}">${'long text '.repeat(500)}</a>
<a href="${R}/long-ok?${okQuery}">long but openable</a>
<a href="${R}/bidi">safe‮txt.exe\u0007 www.example.org​</a>
<a href="${R}/image"><img alt="Logo of example.net" src="data:,"></a>
<map name="m"><area shape="rect" coords="0,0,40,40" href="${R}/area" alt="Area"></map><img usemap="#m" src="data:," width="40" height="40" alt="">`;
    const hostile: [string, string][] = [
      ['subject', `<img src="${R}/subject.png">‮gnp.exe ${SUBJECT_MARK} ${'S'.repeat(900)}`],
      ['from', `"Bank" <x@example.com>\u0000<script>top.postMessage('ran:from', '*')</script>`],
      ['date', '⁦Mon⁩ <b>bold</b>'],
      ['message-id', `<b>id</b>‮@example.org`],
    ];
    const shown = await show(html, hostile);
    check('wb-show-mail-html returns #t and opens a mail tab in Editor layout', shown.result === true && !!await until(() => mailTabs().count()), shown);
    const tab = mailTabs().first();
    const label = await tab.textContent() ?? '';
    check('The tab is labelled Mail: and the subject, escaped and clipped',
      await p.evaluate(() => document.body.dataset.view) === 'editor-layout' && await tab.getAttribute('aria-selected') === 'true' &&
      label.startsWith('Mail: <img src=') && label.includes('\\u202E') && label.length <= 'Mail: '.length + 61 + 5, label);
    const pane = p.locator('#v-editor-layout .layout-mail');
    const outer = pane.locator('iframe.mail-frame'), content = outer.contentFrame().frameLocator('iframe.mail-content');
    await content.locator('p', { hasText: TOKEN }).waitFor();
    const inner = (await (await content.owner().elementHandle()).contentFrame())!;
    check('The mail is shown in the empty-sandbox frame', await (await inner.frameElement()).getAttribute('sandbox') === '');
    const head = await pane.locator('.mail-head').evaluate(h => ({
      text: h.textContent ?? '', elements: h.querySelectorAll('img, script, b').length,
      isolated: [...h.querySelectorAll('dd > bdi')].every(b => getComputedStyle(b).unicodeBidi === 'isolate'),
      longest: Math.max(...[...h.querySelectorAll('dd')].map(d => (d.textContent ?? '').length)),
    }));
    check('INFO is shown as text: no element from it, controls and bidi characters visible, isolated, clipped',
      head.text.includes('HTML from this message') && head.text.includes(`<img src="${R}/subject.png">`) && head.text.includes('\\u202E') &&
      head.text.includes('\\u0000<script>') && head.text.includes('\\u2066Mon\\u2069 <b>bold</b>') && head.elements === 0 && head.isolated && head.longest <= 320, head);

    const rows = await pane.locator('.mail-link').evaluateAll(list => list.map(row => ({
      text: row.querySelector('.mail-link-text')?.textContent ?? '', address: row.querySelector('.mail-link-address')?.textContent ?? '',
      host: row.querySelector('.mail-link-host')?.textContent ?? '', mismatch: (row as HTMLElement).dataset.mismatch === 'true',
      warning: row.querySelector('.mail-link-warning')?.textContent ?? '', note: row.querySelector('.mail-link-note')?.textContent ?? '',
      buttons: [...row.querySelectorAll('button')].map(b => b.textContent ?? ''),
    })) as Row[]);
    check('The Links list has one row per removed target, in document order', rows.length === 14 && (await pane.locator('.mail-links h4').textContent()) === '14 links', rows.map(r => r.text));
    const at = (i: number) => rows[i] ?? ({} as Row);
    check('A link whose text names another host is marked, with both hosts named',
      at(0).mismatch && at(0).warning.includes('www.example.com') && at(0).warning.includes('127.0.0.1') && at(0).host === 'Host: 127.0.0.1' && at(0).buttons[0] === 'Open…', at(0));
    check('Text naming the target itself, or no address at all, is not marked',
      !at(1).mismatch && !at(2).mismatch && at(1).buttons[0] === 'Open…' && at(2).buttons[0] === 'Open…', [at(1), at(2)]);
    check('A mailto: row only copies its address; a mismatched one is marked',
      at(3).buttons.join() === 'Copy address' && !at(3).mismatch && at(4).buttons.join() === 'Copy address' && at(4).mismatch && at(4).warning.includes('example.org'), [at(3), at(4)]);
    check('javascript:, data: and file: targets are listed in full but have no control',
      [5, 6, 7].every(i => at(i).buttons.length === 0 && /only http, https and mailto/.test(at(i).note)) &&
      at(5).address.startsWith('javascript:top.postMessage') && at(6).address.startsWith('data:text/html,<script>') && at(7).address === 'file:///etc/passwd', [at(5), at(6), at(7)]);
    check('Text naming a host is marked even when the target has none', at(5).mismatch && /no host/.test(at(5).warning), at(5));
    check('An address with a user name is marked and cannot be opened',
      at(8).mismatch && at(8).buttons.length === 0 && /user name/.test(at(8).note) && at(8).host === 'Host: 127.0.0.1', at(8));
    const addressBox = await pane.locator('.mail-link').nth(9).locator('.mail-link-address').evaluate(e => ({ height: e.clientHeight, scrolls: e.scrollHeight > e.clientHeight }));
    check('Very long text is clipped; a very long address is shown in full in a bounded scrolling box, with its length; one over 8192 cannot be opened',
      /^[^…]{200}… \(link text incomplete/.test(at(9).text) && at(9).address === `${R}/long?${longQuery} (${`${R}/long?${longQuery}`.length} characters)` &&
      addressBox.height <= 160 && addressBox.scrolls && at(9).buttons.length === 0 && /over 8192 characters; it is not reviewed, opened or copied/.test(at(9).note) && at(10).buttons[0] === 'Open…',
      [at(9).text.length, at(9).address.length, addressBox, at(9).note]);
    check('Bidi and control characters in link text are shown escaped, and the host it names is still found',
      at(11).text.includes('\\u202E') && at(11).text.includes('\\u0007') && at(11).text.includes('\\u200B') === false && at(11).mismatch && at(11).warning.includes('www.example.org'), at(11));
    check('An image link uses its alt text; an area uses its alt', at(12).text === 'Logo of example.net' && at(12).mismatch && at(13).text === 'Area' && !at(13).mismatch, [at(12), at(13)]);

    // Spoofing rules on single links: homographs, invisible characters, fullwidth forms, www.
    const judged = await p.evaluate(() => {
      const mail = window.__canvas.mail, t = document.createElement('template');
      const judge = (href: string, text: string) => {
        t.innerHTML = '<a></a>'; const a = t.content.firstElementChild!; a.setAttribute('href', href); a.textContent = text;
        const l = mail.mailLink({ element: a, href }); return { mismatch: l.mismatch, textHosts: l.textHosts, hosts: l.hosts };
      };
      return {
        homograph: judge('http://example.org/', 'exаmple.org'),
        invisible: judge('http://evil.example.net/', 'www.exam​ple.com'),
        fullwidth: judge('http://evil.example.net/', 'ｅｘａｍｐｌｅ。com'),
        www: judge('https://www.example.org/x', 'example.org'),
        email: judge('https://example.org/contact', 'Write to support@example.org.'),
        idn: judge('http://bücher.example/', 'bücher.example'),
        prose: judge('http://evil.example.net/', 'Click here to read more'),
        ip: judge('http://127.0.0.1/', 'Router at 192.168.0.1'),
        sameIp: judge('http://127.0.0.1/admin', '127.0.0.1/admin'),
      };
    });
    check('A homograph in link text is a different (punycode) host', judged.homograph.mismatch && judged.homograph.textHosts[0]?.startsWith('xn--'), judged.homograph);
    check('Invisible and fullwidth characters do not hide the host the text shows', judged.invisible.mismatch && judged.invisible.textHosts[0] === 'www.example.com' &&
      judged.fullwidth.mismatch && judged.fullwidth.textHosts[0] === 'example.com', [judged.invisible, judged.fullwidth]);
    check('An IPv4 address in link text is compared too', judged.ip.mismatch && !judged.sameIp.mismatch, [judged.ip, judged.sameIp]);
    check('www., addresses and IDN hosts in their own form match; prose names no host',
      !judged.www.mismatch && !judged.email.mismatch && !judged.idn.mismatch && judged.idn.hosts[0]?.startsWith('xn--') && !judged.prose.mismatch && judged.prose.textHosts.length === 0, judged);

    // Review findings: the flag must not give false comfort. Labels are set as markup.
    const review5 = await p.evaluate(() => {
      const mail = window.__canvas.mail, t = document.createElement('template');
      const judge = (href: string, label: string) => {
        t.innerHTML = '<a></a>'; const a = t.content.firstElementChild!; a.setAttribute('href', href); a.innerHTML = label;
        const l = mail.mailLink({ element: a, href }); return { mismatch: l.mismatch, textHosts: l.textHosts, hosts: l.hosts, warning: mail.mismatchWarning(l), text: l.text };
      };
      const other = 'https://other.test/';
      return {
        finalDot: judge('https://bank.test./', 'bank.test'),
        finalDotWww: judge('https://www.bank.test./', 'bank.test.'),
        dropped: Object.fromEntries(['site.xn--p1ai', 'pay.\u092d\u093e\u0930\u0924', 'alice@localhost', '[2001:db8::1]', '\u201cbank.test\u201d', '//bank.test', '[see bank.test]', '[bank.test][1]', 'bank.test[x]']
          .map(label => [label, judge(other, label)])),
        authority: judge(other, 'bank.test/path@other.test'),
        bidi: judge('https://knab.test/', '\u202eknab\u202c.test'),
        hidden: judge('https://otherbank.test/', '<span hidden>other</span>bank.test'),
        recipients: judge('mailto:alice@bank.test,bob@other.test', 'alice@bank.test'),
        oneRecipient: judge('mailto:alice@bank.test', 'alice@bank.test'),
        manyRecipients: (() => { const href = 'mailto:' + Array.from({ length: 17 }, (_, i) => `r${i}@example.org`).join(); t.innerHTML = '<a></a>';
          const a = t.content.firstElementChild!; a.setAttribute('href', href); a.textContent = 'Write to us';
          const l = mail.mailLink({ element: a, href }); return { action: l.action, address: l.address, note: l.note }; })(),
        rtlProse: judge('https://example.org/', '\u05e9\u05dc\u05d5\u05dd\u200f \u05e2\u05d5\u05dc\u05dd'),
      };
    });
    check('C: a final dot on either side is the same host', !review5.finalDot.mismatch && !review5.finalDotWww.mismatch, [review5.finalDot, review5.finalDotWww]);
    check('D: punycode and IDN TLDs, user@localhost, IPv6, curly quotes and //host in link text are compared',
      Object.values(review5.dropped).every(r => r.mismatch), review5.dropped);
    check('E: the host is read from the authority, before any @ in the path', review5.authority.mismatch && review5.authority.textHosts.includes('bank.test'), review5.authority);
    check('F: direction controls in an address-like label are flagged and shown', review5.bidi.mismatch && /direction/.test(review5.bidi.warning) && review5.bidi.text.includes('\u202e') && at(11).text.includes('\\u202E') && at(11).mismatch, review5.bidi);
    check('G: text in hidden descendants is not read as the label', review5.hidden.mismatch && review5.hidden.text === 'bank.test', review5.hidden);
    check('H: a mailto: whose recipients include hosts the label does not name is flagged', review5.recipients.mismatch && /other\.test/.test(review5.recipients.warning) && !review5.oneRecipient.mismatch, [review5.recipients, review5.oneRecipient]);
    check('A: a mailto: with more than 16 recipients is not copied', review5.manyRecipients.action === 'none' && !review5.manyRecipients.address &&
      /More than 16 recipients/.test(review5.manyRecipients.note), review5.manyRecipients);
    check('F: direction marks in prose that names no host are not flagged', !review5.rtlProse.mismatch, review5.rtlProse);

    // A and B: the cost of building rows for hostile targets and labels, measured directly.
    const cost = await p.evaluate(({ R }) => {
      const mail = window.__canvas.mail, t = document.createElement('template');
      t.innerHTML = `<a href="mailto:${'a,'.repeat(900_000)}">x</a>`;
      const wide = t.content.firstElementChild!;
      const deep = document.createElement('template');
      deep.innerHTML = `${`<span href="${R}/nested">`.repeat(450)}${'<br>'.repeat(400_000)}x${'</span>'.repeat(450)}`;
      const spans: { element: Element; href: string }[] = [...deep.content.querySelectorAll('span')].map(element => ({ element, href: `${R}/nested` }));
      // A short label at the end: read whole alone, but not once the labels before it have spent the budget.
      const last = document.createElement('a'); last.textContent = 'Read more'; spans.push({ element: last, href: `${R}/last` });
      // As the tab does it: the rows of one mail share a budget.
      const list = document.createElement('ol'), rows = () => mail.renderMailLinks(document.createElement('h4'), list, spans,
        { source: () => ({ kind: 'Message', name: '', id: '' }), permitted: () => false, life: () => new AbortController().signal });
      // The quickest of three runs of both: other work on the machine only ever adds time.
      const { a, aMs, bMs } = [1, 2, 3].map(() => {
        const start = performance.now(), a = mail.mailLink({ element: wide, href: wide.getAttribute('href')! });
        const middle = performance.now(); rows();
        return { a, aMs: middle - start, bMs: performance.now() - middle };
      }).sort((x, y) => x.aMs + x.bMs - y.aMs - y.bMs)[0];
      return { aMs, bMs, aNote: a.note, aAction: a.action, bIncomplete: list.children.length === 451 && [...list.children].every(row => (row as HTMLElement).dataset.incomplete === 'true') && !mail.mailLink(spans[450]).incomplete };
    }, { R });
    check('A and B: rows for a 900,000-recipient mailto: and 450 deeply nested labels take under 200 ms', cost.aMs + cost.bMs < 200 &&
      cost.aAction === 'none' && /not reviewed/.test(cost.aNote) && cost.bIncomplete, cost);

    await sleep(1500);
    check('Showing the mail and its Links list sent no request', hits.length === 0, hits);

    // The second step: the review dialog, from a chosen row.
    const dialog = p.getByRole('dialog', { name: 'Open the requested link?' });
    const deny = dialog.getByRole('button', { name: 'Deny', exact: true }), accept = dialog.getByRole('button', { name: 'Open in new tab', exact: true });
    const openButton = (i: number) => pane.locator('.mail-link').nth(i).getByRole('button', { name: 'Open…' });
    const pages = () => p.context().pages().length, before = pages();
    await openButton(0).evaluate(b => (b as HTMLButtonElement).click());
    check('A synthetic click on a row cannot open the review', await dialog.isHidden());
    await openButton(0).click();
    await dialog.waitFor();
    const review = await dialog.evaluate(d => ({
      label: d.querySelector('#artifact-link-name-label')?.textContent, name: d.querySelector('#artifact-link-name')?.textContent,
      idLabel: d.querySelector('#artifact-link-id-label')?.textContent, id: d.querySelector('#artifact-link-id')?.textContent,
      address: d.querySelector('#artifact-link-address')?.textContent, host: d.querySelector('#artifact-link-host')?.textContent,
      warning: (d.querySelector('#artifact-link-warning') as HTMLElement).hidden ? '' : d.querySelector('#artifact-link-warning')?.textContent,
      deny: document.activeElement?.id,
    }));
    check('The review names the message, the full address and host, warns of the mismatch, and starts on Deny',
      review.label === 'Message subject' && review.name?.includes('\\u202E') && review.idLabel === 'Message ID' && review.id === '<b>id</b>\\u202E@example.org' &&
      review.address === `${R}/spoof` && review.host === '127.0.0.1' && /www\.example\.com/.test(review.warning ?? '') && review.deny === 'artifact-link-deny', review);
    await accept.evaluate(b => (b as HTMLButtonElement).click());
    check('A synthetic click on Open opens nothing', await dialog.isVisible() && hits.length === 0 && pages() === before);
    await p.keyboard.press('Enter');
    check('Enter on the focused Deny dismisses the review and opens nothing', await dialog.isHidden() && hits.length === 0 && pages() === before);

    // Keyboard: Tab reaches the rows, Enter chooses one, Escape cancels.
    await openButton(2).focus();
    await p.keyboard.press('Shift+Tab'); await p.keyboard.press('Tab');
    const focused = await openButton(2).evaluate(b => document.activeElement === b);
    await p.keyboard.press('Enter');
    await dialog.waitFor();
    const startsOnDeny = await deny.evaluate(b => document.activeElement === b);
    await p.keyboard.press('Escape');
    check('Rows are reachable with Tab; Enter shows the review on Deny; Escape cancels it', focused && startsOnDeny && await dialog.isHidden() && hits.length === 0 && pages() === before,
      { focused, startsOnDeny });

    await openButton(10).click(); await dialog.waitFor();
    const longAddress = await dialog.locator('#artifact-link-address').textContent();
    await deny.click();
    check('The review shows a long address in full', longAddress === `${R}/long-ok?${okQuery}`, longAddress?.length);

    const copied = p.waitForFunction(() => /Copied: editor@example\.org|^editor@example\.org$/.test(document.querySelector('#toast')?.textContent ?? ''), undefined, { timeout: 3000 }).then(() => true, () => false);
    await pane.locator('.mail-link').nth(3).getByRole('button', { name: 'Copy address' }).click();
    check('Copy address copies the mailto: address and opens nothing', await copied && hits.length === 0 && pages() === before);

    // The focused mail frame keeps keys until the owner clicks out.
    await p.evaluate(() => { (window as any).__mailKeys = 0; addEventListener('keydown', () => (window as any).__mailKeys++, { capture: true }); });
    await content.locator('p', { hasText: TOKEN }).click();
    await p.keyboard.type('abc');
    const inFrame = await p.evaluate(() => ({ keys: (window as any).__mailKeys, frame: document.activeElement?.matches('iframe.mail-frame') }));
    await pane.locator('.mail-links h4').click();
    await p.keyboard.press('x');
    const outside = await p.evaluate(() => (window as any).__mailKeys);
    check('A focused mail frame keeps keys; clicking out returns them to Workbench', inFrame.frame && inFrame.keys === 0 && outside > 0, { inFrame, outside });

    // Clicking every anchor in the frame does nothing.
    for (const a of await content.locator('a, area').all()) await a.click({ force: true, timeout: 1500 }).catch(() => {});
    await sleep(1000);
    check('Clicks on the mail\'s links do not navigate the frame or send a request', inner.url() === 'about:srcdoc' && !inner.isDetached() && hits.length === 0, hits);
    check('No script in the mail or its INFO ran', (await p.evaluate(() => (window as any).__mailRan)).length === 0, await p.evaluate(() => (window as any).__mailRan));

    // Only a trusted Open in the review opens the address, once, without referrer or opener.
    await openButton(0).click(); await dialog.waitFor();
    const [opened] = await Promise.all([p.context().waitForEvent('page'), accept.click()]);
    try {
      await opened.getByText(`${TOKEN}-opened`).waitFor();
      check('A trusted Open opens the reviewed address once, with no referrer and no opener',
        opened.url() === `${R}/spoof` && await opened.evaluate(() => opener === null) &&
        hits.filter(h => h.url !== '/favicon.ico').length === 1 && hits[0]?.url === '/spoof' && !hits[0].referer, hits);
    } finally { await opened.close(); }
    await p.bringToFront();

    // I: Deny is focused each time; Open accepts the keyboard only for a fresh keydown that began on it.
    await openButton(2).click(); await dialog.waitFor();
    await accept.focus(); await deny.click();
    await openButton(2).click(); await dialog.waitFor();
    const denyAgain = await deny.evaluate(b => document.activeElement === b);
    await deny.click();
    // An Enter held down from the row: its repeats reach Open once focus moves there.
    await openButton(2).focus();
    await p.keyboard.down('Enter');
    await dialog.waitFor();
    await accept.focus();
    await p.keyboard.down('Enter'); await p.keyboard.down('Enter');
    await p.keyboard.up('Enter');
    await sleep(300);
    const heldOpened = pages() !== before || hits.length !== 1;
    // A keydown that began elsewhere and a synthetic keyboard-style click are refused too.
    await accept.evaluate(b => b.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 0 })));
    const syntheticOpened = pages() !== before || hits.length !== 1;
    const [keyed] = await Promise.all([p.context().waitForEvent('page'), (async () => { await accept.focus(); await p.keyboard.press('Enter'); })()]);
    try { await keyed.getByText(`${TOKEN}-opened`).waitFor(); } finally { await keyed.close(); }
    await p.bringToFront();
    check('I: the review focuses Deny every time; a held Enter cannot confirm; a fresh Enter on Open does',
      denyAgain && !heldOpened && !syntheticOpened && hits.filter(h => h.url !== '/favicon.ico').map(h => h.url).join() === '/spoof,/plain',
      { denyAgain, heldOpened, syntheticOpened, hits });

    // Nothing of the mail reaches the board or device state, and a reload closes the tab.
    await p.evaluate(() => window.__canvas.openView('canvas'));
    await p.evaluate(() => window.__canvas.openView('editor-layout'));
    await sleep(300);
    const stored = await p.evaluate(({ TOKEN, SUBJECT_MARK }) => {
      const values = [JSON.stringify(window.__canvas.S), ...Object.keys(localStorage).map(k => k + localStorage.getItem(k)), ...Object.keys(sessionStorage).map(k => k + sessionStorage.getItem(k))];
      const layout = Object.keys(localStorage).some(k => k.endsWith(':v1:editor-layout') && localStorage.getItem(k)!.includes('"tabs"'));
      return { layout, found: values.filter(v => v.includes(TOKEN) || v.includes(SUBJECT_MARK) || v.includes('fixture@example.org')).map(v => v.slice(0, 200)) };
    }, { TOKEN, SUBJECT_MARK });
    check('Editor layout saved its tabs with the mail tab open, without the mail or its INFO; the board has neither', stored.layout && stored.found.length === 0, stored);
    await p.reload();
    await until(() => p.evaluate(() => window.__canvas?.BOOTED));
    await until(() => p.evaluate(() => window.__perf?.frame?.ready), 30000);
    await p.evaluate(() => window.__canvas.openView('editor-layout'));
    await sleep(500);
    check('A reload closes the mail tab', await mailTabs().count() === 0 && await p.locator('.layout-mail').count() === 0);

    // A and B: hostile link targets and labels must not stall the list.
    const timed = async (name: string, html: string, expect: (rows: (Row & { incomplete: boolean })[]) => boolean) => {
      const start = Date.now();
      const r = await show(html, [['subject', name]]);
      const rows = await until(async () => {
        const list = await p.locator('#v-editor-layout .layout-mail:visible .mail-link').evaluateAll(list => list.map(row => ({
          text: row.querySelector('.mail-link-text')?.textContent ?? '', note: row.querySelector('.mail-link-note')?.textContent ?? '',
          host: row.querySelector('.mail-link-host')?.textContent ?? '', mismatch: (row as HTMLElement).dataset.mismatch === 'true',
          buttons: [...row.querySelectorAll('button')].map(b => b.textContent ?? ''), incomplete: (row as HTMLElement).dataset.incomplete === 'true',
        })));
        return list.length ? list : undefined;
      }, 20000, 50) as (Row & { incomplete: boolean })[] | undefined;
      const ms = Date.now() - start;
      check(`${name}: the Links list is shown within 10 s (took ${ms} ms)`, r.result === true && !!rows && ms < 10000 && expect(rows), { ms, rows: rows?.slice(0, 2), r });
      await p.evaluate(() => window.__canvas.FR.L.ev(window.__canvas.FR.L.read('(wb-layout-close-tab)')));
    };
    await timed('A: a mailto: with 900,000 recipients', `<a href="mailto:${'a,'.repeat(900_000)}">x</a>`,
      rows => rows.length === 1 && rows[0].buttons.length === 0 && /not reviewed/.test(rows[0].note));
    await timed('B: 450 nested elements with href around 400,000 <br>', `${`<span href="${R}/nested">`.repeat(450)}${'<br>'.repeat(400_000)}x${'</span>'.repeat(450)}`,
      rows => rows.length === 450 && rows.every(r => r.incomplete));
  } finally {
    await p.evaluate(ids => { for (const id of ids) { const n = window.__canvas.S?.nodes[id]; if (n) window.__canvas.removeNode(n); } }, nodes).catch(() => {});
    await p.close();
    receiver.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
