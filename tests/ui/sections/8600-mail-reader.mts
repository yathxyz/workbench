import fs from 'node:fs';
import path from 'node:path';
import { H, dpage, tidied } from '../daemon.mts';
import { check, section, shot, sleep, until } from '../shared.mts';

// What the mail tab tells its reader (N111): link text is read as the frame shows it, within a
// bound for the whole mail; the whole sender; harmless markup is shown; a late mail waits.
type Verdict = 'marked' | 'incomplete' | 'clean';
type Row = { text: string; mismatch: boolean; incomplete: boolean; warning: string; note: string; host: string; buttons: string[] };
const OTHER = 'https://other.example/', SHOP = 'https://shop.example/', BANKX = 'https://bankx.example/';
const sites = (n: number, f = (i: number) => `site${i}.example`) => Array.from({ length: n }, (_, i) => f(i));
const RECIPIENTS = 'mailto:' + sites(16, i => `a@site${i}.example`).join();
const HEBREW = '&#x5E9;&#x5DC;&#x5D5;&#x5DD;&#x200F;. &#x202B;&#x5E2;&#x5D5;&#x5DC;&#x5DD;&#x202C;.', ARABIC = '&#x645;&#x631;&#x62D;&#x628;&#x627;&#x61C;. &#x200E;3.5&#x200F;';
const links: [name: string, verdict: Verdict, href: string, label: string][] = [
  ['a line break that a text field drops', 'marked', OTHER, '<input type="text" value="bank.&#13;example">'],
  ['the same in its placeholder', 'marked', OTHER, '<input placeholder="bank.&#10;example">'],
  ['the placeholder of an empty text area', 'marked', OTHER, '<textarea placeholder="www.bank.example"></textarea>'],
  ['the alt of an image button', 'marked', OTHER, '<input type="image" alt="www.bank.example">'],
  ['the title of an image without an alt', 'marked', OTHER, `<img src="${OTHER}i.png" title="www.bank.example">`],
  ['the label of a choice', 'marked', OTHER, '<select><option label="www.bank.example">x</option></select>'],
  ['hidden parts of which a style sheet shows one', 'incomplete', BANKX, '<span hidden class="show">bank</span><span hidden>x</span>.example'],
  ['a style element inside the site', 'incomplete', BANKX, 'bank<style>x</style>.example'],
  ['a popover inside the site', 'incomplete', BANKX, 'bank<span popover>x</span>.example'],
  ['an inherited display', 'incomplete', OTHER, 'bank<span style="display:inherit">.example</span>'],
  ['a display from a variable', 'incomplete', OTHER, 'bank<div style="--d:inline;display:var(--d)">.example</div>'],
  ['every property from a variable', 'incomplete', OTHER, 'bank<div style="--d:unset;all:var(--d)">.example</div>'],
  ['a line break with an inline display', 'marked', 'https://helpbank.example/', 'Help<br style="display:inline">bank.example'],
  ['a line break without a box', 'incomplete', OTHER, 'bank<br style="display:contents">.example'],
  ['a direction override', 'marked', OTHER, '&#x202E;elpmaxe.1&#x202C;'],
  ['a direction override without a dot', 'incomplete', OTHER, '&#x202E;omed//:sptth&#x202C;'],
  ['a closed dialog inside the site', 'marked', OTHER, 'bank<dialog>x</dialog>.example'],
  ['a bdo element', 'incomplete', OTHER, '<bdo dir="rtl">elpmaxe.1</bdo>'],
  ['a direction override by style', 'incomplete', OTHER, '<span style="unicode-bidi:bidi-override;direction:rtl">elpmaxe.1</span>'],
  ['a direction by style', 'incomplete', OTHER, '<span style="direction:rtl">1.example</span>'],
  ['a direction by style that puts slashes in front', 'incomplete', OTHER, '<span style="direction:rtl">demo//</span>'],
  ['a comma right after a bare site and its slash', 'marked', SHOP, 'www.shop.example/,<span style="margin-left:2em">bank.example</span>'],
  ['a form whose fields are named like its properties', 'incomplete', 'https://helpbank.example/', 'Help<form><input name="localName"><input name="nodeType">bank.example</form>'],
  ['more sites than are read', 'incomplete', RECIPIENTS, [...sites(16), 'bank.example'].join(' ')],
  ['a second address in the path of a URL', 'marked', OTHER, OTHER + ';www.bank.example'],
  ['a second URL behind a comma', 'marked', OTHER, OTHER + ',https://bank.example/'],
  ['as many sites as are read', 'clean', RECIPIENTS, sites(16).join(' ')],
  ['a semicolon in the path of a URL', 'clean', SHOP, SHOP + 'guide;start.html'],
  ['a comma in the path of a URL', 'clean', SHOP, SHOP + 'story,start.html'],
  ['a comma in the path after a bare site', 'clean', 'https://www.shop.example/story,start.html', 'www.shop.example/story,start.html'],
  ['Arabic words with a direction by style', 'clean', SHOP, '<span style="direction:rtl;unicode-bidi:embed">&#x627;&#x642;&#x631;&#x623; &#x627;&#x644;&#x645;&#x632;&#x64A;&#x62F;</span>'],
  ['the value of a checkbox, which is not shown', 'clean', SHOP, '<input type="checkbox" value="www.bank.example">shop.example'],
  ['plain displays', 'clean', SHOP, '<span style="display:inline-flex;color:red">Order now</span><b style="display:inline">shop</b>.example'],
  ['Hebrew text with direction marks', 'clean', SHOP, HEBREW],
  ['Arabic text with direction marks', 'clean', SHOP, `<span dir="rtl">${ARABIC}</span>`],
  ['spaces before the site', 'marked', OTHER, ' '.repeat(5000) + 'www.bank.example'],
  ['spaces before the site in an alt', 'marked', OTHER, `<img src="${OTHER}i.png" alt="${' '.repeat(5000)}www.bank.example">`],
  ['words before the site, past the limit', 'incomplete', OTHER, 'word '.repeat(1000) + 'www.bank.example'],
  ['the same in an alt', 'incomplete', OTHER, `<img src="${OTHER}i.png" alt="${'word '.repeat(1000)}www.bank.example">`],
  ['an alt beside text', 'marked', OTHER, `Go to <img src="${OTHER}i.png" alt="www.bank.example">`],
  ['a site drawn by a form control', 'marked', OTHER, '<input value="www.bank.example">'],
  ['a line break after the site', 'marked', OTHER, 'www.bank.example<br>24/7 service'],
  ['a block after the site', 'marked', OTHER, '<div>www.bank.example</div><div>24/7 service</div>'],
  ['a cell after the site', 'marked', OTHER, '<table><tr><td>www.bank.example</td><td>24/7</td></tr></table>'],
  ['a word and a colon before the site', 'marked', OTHER, 'Web:www.bank.example'],
  ['a colon and a word after the site', 'marked', OTHER, 'www.bank.example:Login'],
  ['the same after a scheme', 'marked', OTHER, 'https://www.bank.example:Login'],
  ['a site as the user name of a URL', 'marked', OTHER, 'https://www.bank.example@other.example/'],
  ['a word and a slash before the site', 'marked', OTHER, 'Login/www.bank.example'],
  ['an ellipsis after the site', 'marked', OTHER, 'www.bank.example…24h'],
  ['an invisible no-break space in the site', 'marked', OTHER, 'bank&#xFEFF;.example'],
  ['a hidden element that style shows', 'marked', OTHER, '<span class="in" hidden style="display:inline">www.bank.example</span>'],
  ['a declared shadow tree', 'marked', OTHER, '<span><template shadowrootmode="open"><b class="in">www.bank.example</b></template></span>'],
  ['a shadow tree that takes text from outside', 'incomplete', OTHER, '<span><template shadowrootmode="open"><b class="in">www.bank.<slot></slot></b></template>example</span>'],
  ['text hidden by its own style', 'marked', 'https://otherbank.example/', '<span style="display:none">other</span>bank.example'],
  ['a button and the shop on two lines', 'clean', SHOP, '<div>Order now</div><div>shop.example</div>'],
  ['the same with a line break', 'clean', SHOP, 'Order now<br>shop.example'],
  ['the same with styled spans', 'clean', SHOP, '<span style="display:block">Order now</span><span style="display:block">shop.example</span>'],
  ['the same in columns', 'clean', SHOP, '<div style="display:inline-block">Order now</div><div style="display:inline-block">shop.example</div>'],
  ['the same in cells', 'clean', SHOP, '<table><tr><td>Order now</td><td>shop.example</td></tr></table>'],
  ['a logo and the shop', 'clean', SHOP, `<img src="${SHOP}logo.png" alt="Shop logo">shop.example`],
  ['a colon before the shop', 'clean', SHOP, 'Order at:shop.example'],
  ['the shop with a port and a path', 'clean', SHOP, 'shop.example:443/list:all/notes.txt'],
  ['a site in inline pieces', 'clean', SHOP, 'www.<b>shop</b>.ex<wbr>ample'],
  ['a mail address with a dotted, tagged user', 'clean', SHOP, 'Mail:first.last+news@shop.example'],
  ['times, versions and sums', 'clean', SHOP, 'Open 9:30, version 3.14, 24/7, 5:1 ... and more'],
  ['one mail recipient', 'clean', 'mailto:alice@bank.example', 'alice@bank.example'],
];
// Labels that cost the most to read. Nested elements share one text.
const nested = (label: string) => `<span href="${OTHER}">`.repeat(450) + label + '</span>'.repeat(450);
const each = (n: number, f: (i: number) => string) => Array.from({ length: n }, (_, i) => f(i)).join('');
const letters = (n: number, from = 0) => each(n, i => String.fromCodePoint(0x4e00 + from + i));
const costly: [name: string, html: string][] = [
  ['one-letter words', nested('a '.repeat(2048))],
  ['one-letter words in elements', nested('a<br>'.repeat(100_000))],
  ['one site many times', nested('a.bb '.repeat(819))],
  ['a million spaces', nested(' '.repeat(1_000_000) + 'x')],
  ['full stops', nested('a' + '.'.repeat(4000) + 'a')],
  ['colons', nested('a:'.repeat(2048))],
  ['styled elements', nested('<i style="display:block;color:red">a</i>'.repeat(2000))],
  ['a long type of a form control', nested(`<input type="${'X'.repeat(1_900_000)}">`)],
  ['a long placeholder', nested(`<input placeholder="${'&#10;'.repeat(300_000)}">`)],
  ['a style with many properties', nested(`<i style="${each(150_000, i => `--${i.toString(36)}:1;`)}">a</i>`)],
  ['semicolons in the path of a URL', nested('https://a.bb/' + ';'.repeat(4000))],
  ['letters that unfold', nested('\ufdfa'.repeat(4000))],
  ['letters that unfold around full stops', nested('\ufdfa.'.repeat(2048))],
  ['a long name in letters outside ASCII', nested(letters(4000) + '.example')],
  ['two hundred thousand different sites', each(450, i => `<a href="${OTHER}">${each(450, j => `${(i * 450 + j).toString(36)}.ab `)}</a>`)],
  ['targets with long names in letters outside ASCII', each(250, i => `<a href="https://${letters(8000, i)}/">x</a>`)],
];

await section('Mail reader: link text, sender, harmless markup and a late mail', async () => {
  const dir = fs.mkdtempSync(path.join(H.notesDir, 'mail-reader-'));
  fs.writeFileSync(path.join(dir, 'caller.md'), 'Evaluate in this frame.');
  fs.writeFileSync(path.join(dir, 'second.md'), 'Another page.');
  const p = await dpage(true, { isolated: true });
  let source: string | undefined, second: string | undefined;
  try {
    await p.bringToFront();
    // The rows as the tab renders them, from mail that went through the whole preparation.
    const rowsOf = (html: string) => p.evaluate(html => {
      const mail = window.__canvas.mail, list = document.createElement('ol');
      mail.renderMailLinks(document.createElement('h4'), list, mail.prepareMailHtml(html).targets,
        { source: () => ({ kind: 'Message', name: '', id: '' }), permitted: () => false, life: () => new AbortController().signal });
      return [...list.querySelectorAll<HTMLElement>('.mail-link')].map((row): Row => ({
        text: row.querySelector('.mail-link-text')!.textContent!, mismatch: row.dataset.mismatch === 'true', incomplete: row.dataset.incomplete === 'true',
        warning: row.querySelector('.mail-link-warning')?.textContent ?? '', note: row.querySelector('.mail-link-note')?.textContent ?? '',
        host: row.querySelector('.mail-link-host')!.textContent!, buttons: [...row.querySelectorAll('button')].map(b => b.textContent!),
      }));
    }, html);
    const page = '<style>.show { display: inline }</style>' + links.map(([, , href, label], i) => `<div id="l${i}"><a href="${href}">${label}</a></div>`).join('\n');
    const rows = await rowsOf(page);
    check('N111: every link has its row', rows.length === links.length, rows.length);
    links.forEach(([name, verdict], i) => {
      const row = rows[i];
      check(`N111: link text: ${name}: ${verdict}`, !!row && (verdict === 'marked' ? row.mismatch : verdict === 'incomplete' ? row.incomplete : !row.mismatch && !row.incomplete),
        row && { ...row, text: row.text.slice(0, 80) });
    });
    // What stands around a link turns its text too.
    const around = await rowsOf([
      `<bdo dir="rtl"><b><a href="${OTHER}">elpmaxe.1</a></b></bdo>`, `<p style="unicode-bidi:bidi-override;direction:rtl"><a href="${OTHER}">elpmaxe.1</a></p>`,
      `<div><template shadowrootmode="open"><bdo dir="rtl"><slot></slot></bdo></template><b><a href="${OTHER}">elpmaxe.1</a></b></div>`,
      `<div dir="rtl" style="direction:rtl"><p style="unicode-bidi:embed"><a href="${SHOP}">${HEBREW}</a></p></div>`,
    ].join(''));
    check('N111: a direction override around the link makes its text incomplete, a direction does not',
      around.map(r => r.incomplete).join() === 'true,true,true,false' && !around[3].mismatch, around);
    const form = await rowsOf(`<form style="color:red">${['hasAttribute', 'parentElement', 'style', 'localName'].map(name => `<input name="${name}">`).join('')}<a href="${OTHER}">www.bank.example</a></form>`).catch(String);
    check('N111: a link in a form whose fields are named like its properties is marked', typeof form !== 'string' && form.length === 1 && form[0].mismatch && !form[0].incomplete, form);
    // The frame does show what these labels hold.
    await p.evaluate(html => {
      const holder = document.createElement('div');
      holder.id = 'mail-fixture'; holder.style.cssText = 'position:fixed;left:0;top:0;width:900px;height:800px;z-index:2147483647;background:#fff';
      document.body.append(holder);
      (window as any).__mailPane = window.__canvas.mail.mountMailPane(holder, html);
    }, page);
    const inner = p.locator('#mail-fixture iframe.mail-frame').contentFrame().frameLocator('iframe.mail-content');
    await inner.locator('#l0').waitFor();
    const shown = await inner.locator('.in').evaluateAll(list => list.map(e => (e as HTMLElement).offsetWidth));
    check('N111: the frame shows the styled hidden element and both shadow trees', shown.length === 3 && shown.every(w => w > 20), shown);
    await shot(p, 'mail-reader-links');
    await p.evaluate(() => { (window as any).__mailPane.close(); document.querySelector('#mail-fixture')!.remove(); });

    // Recipients: every way to add one is seen, and what is copied names one address each.
    const mailto = await rowsOf([
      'mailto:other@else.example;alice@bank.example', 'mailto:other@else.example%3Balice@bank.example', 'mailto:other@else.example@bank.example',
      'mailto:other@else%25.example,alice@bank.example', 'mailto:alice@bank.example;', 'mailto:?to=alice@bank.example',
    ].map(href => `<a href="${href}">alice@bank.example</a>`).join(''));
    const hosts = await rowsOf(['alice@bank.example:443', 'alice@0x7f.1', 'alice@bank%E3%80%82example', 'alice@\uff42ank.example', 'alice@b\u00fccher.example.', 'Alice@Bank.Example', 'alice@b\u00fccher.example']
      .map(to => `<a href="mailto:${to}">Write to us</a>`).join(''));
    check('N111: an address whose host has a port, or another spelling than the one shown, is not copied', hosts.slice(0, 5).every(r => !r.buttons.length && !!r.note), hosts.slice(0, 5));
    check('N111: capitals and letters outside ASCII are no other spelling', hosts.slice(5).every(r => r.buttons.join() === 'Copy address'), hosts.slice(5));
    const seen = (r?: Row) => !!r && r.mismatch && r.host.includes('else.example') || !!r && r.buttons.length === 0 && !!r.note;
    check('N111: a second recipient behind a semicolon is named', mailto.slice(0, 2).every(r => r.mismatch && r.host.includes('else.example')), mailto.slice(0, 2));
    check('N111: a recipient that is not one address is not copied', mailto.slice(2, 4).every(seen), mailto.slice(2, 4));
    check('N111: a semicolon at the end is no recipient; without one the reason is given',
      !mailto[4].mismatch && mailto[4].buttons.join() === 'Copy address' && mailto[5].buttons.length === 0 && /no recipient/.test(mailto[5].note), mailto.slice(4));

    // The cost for one mail, whatever its labels hold: the quickest of three runs.
    const costs: Record<string, number> = {};
    for (const [name, html] of costly) {
      costs[name] = await p.evaluate(html => {
        const mail = window.__canvas.mail, { targets } = mail.prepareMailHtml(html);
        return Math.min(...[1, 2, 3].map(() => {
          const start = performance.now();
          mail.renderMailLinks(document.createElement('h4'), document.createElement('ol'), targets,
            { source: () => ({ kind: 'Message', name: '', id: '' }), permitted: () => false, life: () => new AbortController().signal });
          return performance.now() - start;
        }));
      }, html).catch(e => { console.log(name, String(e)); return Infinity; });
    }
    console.log('Links list, ms:', JSON.stringify(costs));
    check('N111: the Links list of any mail is made within a second', Object.values(costs).every(ms => ms < 1000), costs);

    // Harmless markup that a parser reads back differently, and markup that must stay refused.
    const prepared = await p.evaluate(() => {
      const mail = window.__canvas.mail;
      const read = (html: string, selector: string) => {
        try {
          const { doc } = mail.prepareMailHtml(html), t = document.createElement('template');
          t.innerHTML = doc;
          const root = t.content.querySelector('template')?.content ?? t.content, e = root.querySelector(selector)!;
          return JSON.stringify([e.textContent, e.getAttribute('title')]);
        } catch (e) { return String(e instanceof Error ? e.message : e); }
      };
      return {
        pre: read('<pre>\n\nHello</pre>', 'pre'), textarea: read('<textarea>\n\n\nHello</textarea>', 'textarea'), listing: read('<listing>\n\nHello</listing>', 'listing'),
        afterLink: read('<pre><link rel="x">\nHello</pre>', 'pre'), inTemplate: read('<div><template shadowrootmode="open"><pre>\n\na&#13;b</pre></template></div>', 'pre'),
        text: read('<p>a&#13;b&#xD;&#xA;c</p>', 'p'), attribute: read('<p title="a&#13;b">c</p>', 'p'), both: read('<pre>&#13;&#13;Hello</pre>', 'pre'),
        plain: read('<pre>\nHello</pre>', 'pre'),
        misnested: read('<form><div></form><form>text</form></div>', 'form'), plaintext: read('<p>a<plaintext>b', 'p'),
        foreign: read('<math><mtext><table><mglyph><style><pre>\n\n<a href="https://other.example/">x</a></pre></style></mglyph></table></mtext></math>', 'math'),
        fields: ['', ...['attributes', 'matches', 'getAttribute', 'getAttributeNS', 'removeAttributeNode', 'localName', 'firstChild'].flatMap(name => [`<input name="${name}">`, `<input name="${name}">`.repeat(2)])].map(fields => {
          try { return /https/.test(mail.prepareMailHtml(`<form action="https://other.example/">${fields}text</form>`).doc) ? 'action kept' : 'action removed'; } catch (e) { return String(e); }
        }).filter((r, i, all) => all.indexOf(r) === i).join(),
        misnestedPre: read('<form><div></form><form><pre>\n\nx</pre></form></div>', 'form'),
      };
    });
    const is = (text: string, title: string | null = null) => JSON.stringify([text, title]);
    check('N111: text that begins with an empty line, and carriage returns, are shown', prepared.pre === is('\nHello') && prepared.textarea === is('\n\nHello') &&
      prepared.listing === is('\nHello') && prepared.afterLink === is('\nHello') && prepared.inTemplate === is('\na\nb') && prepared.text === is('a\nb\nc') && prepared.attribute === is('c', 'a\nb') &&
      prepared.both === is('\n\nHello') && prepared.plain === is('Hello'), prepared);
    check('N111: a form loses its target whatever its fields are named', prepared.fields === 'action removed', prepared.fields);
    check('N111: markup whose elements change when parsed again stays refused',
      [prepared.misnested, prepared.plaintext, prepared.foreign, prepared.misnestedPre].every(r => /parsed again/.test(r)), prepared);

    // Very many attributes on one element: the quickest of three runs.
    const many = await p.evaluate(() => {
      const list = Array.from({ length: 100_000 }, (_, i) => ` a${i.toString(36)}=""`).join(''), mail = window.__canvas.mail;
      return [`<html${list}><body>Hi</body></html>`, `<html><body${list}>Hi</body></html>`, `<p${list}>Hi</p>`].map(html => {
        let end = '';
        const ms = Math.min(...[1, 2, 3].map(() => {
          const start = performance.now();
          try { mail.prepareMailHtml(html); end = 'shown'; } catch (e) { end = String(e); }
          return performance.now() - start;
        }));
        return { ms, end };
      });
    });
    console.log('100,000 attributes, ms:', JSON.stringify(many));
    check('N111: a mail with 100,000 attributes on one element is shown or refused within a second', many.every(r => r.ms < 1000) &&
      many[0].end === 'shown' && many.slice(1).every(r => /over 256 attributes/.test(r.end)), many);

    // The tab itself, called from a page frame as Edwin's H command does.
    source = await p.evaluate(buf => {
      const C = window.__canvas, n = C.addNode({ kind: 'buffer', name: 'Mail caller', buf, snap: 'Evaluate in this frame.', x: 4000, y: 1200, w: 400, h: 270, in: null });
      C.jumpNode(n);
      return n.id;
    }, `${path.basename(dir)}/caller.md`);
    await p.waitForFunction(id => !!window.__canvas.live[id!]?.frame, source);
    const answer = (subject: string, from = 'Example <news@shop.example>') => p.evaluate(({ source, subject, from }) => {
      const C = window.__canvas, L = C.FR.L;
      return window.Ed.withFrame(C.live[source!].frame, () => {
        L.set('wb-test-mail-html', '<p>Hello</p>');
        L.set('wb-test-mail-info', L.listOf([['subject', subject], ['from', from]].map(([k, v]) => L.cons(L.intern(k), v))));
        L.resetOps(); return L.ev(L.read('(wb-show-mail-html wb-test-mail-html wb-test-mail-info)'));
      });
    }, { source, subject, from });
    const call = async (subject: string, from?: string) => {
      await p.evaluate(async source => { await window.__canvas.openView('canvas'); window.__canvas.live[source!].frame.focus(); }, source);
      return answer(subject, from);
    };
    const tab = (subject: string) => p.locator('#v-editor-layout .layout-tab', { hasText: `Mail: ${subject}` });
    const view = () => p.evaluate(() => document.body.dataset.view);

    const from = `"Example Bank <service@bank.example>, ${'customer service '.repeat(24)}" <x@other.example>`;
    await call('Long sender', from);
    await tab('Long sender').waitFor();
    const sender = await p.locator('.layout-mail:visible .mail-info dd').first().evaluate(dd => {
      const range = document.createRange(), text = dd.querySelector('bdi')!.firstChild!;
      range.setStart(text, text.textContent!.length - 1); range.setEnd(text, text.textContent!.length);
      const end = range.getBoundingClientRect(), box = dd.closest('.mail-head')!.getBoundingClientRect();
      return { text: dd.textContent, seen: end.width > 0 && end.bottom <= box.bottom && end.bottom <= innerHeight && document.elementFromPoint(end.left, end.top + 2)?.closest('dd') === dd };
    });
    check('N111: the whole sender is shown, its end too', sender.text === from && sender.seen, sender);
    await call('Cut sender', from.padStart(1024, 'x'));
    await tab('Cut sender').waitFor();
    const cut = await p.locator('.layout-mail:visible .mail-head').textContent();
    check('N111: a sender as long as the limit says that its end may be missing', /end may be missing/.test(cut ?? ''), cut?.slice(0, 120));
    check('N111: with the focus in a page the mail opens at once and takes the focus', await tab('Cut sender').evaluate(e => document.activeElement === e));

    // A sender that fills the window: the owner can scroll to its end, and the note and the mail stay in sight.
    const size = p.viewportSize()!;
    await p.setViewportSize({ width: 800, height: 600 });
    const tail = ' <x@other.example>';
    await call('Tall sender', String.fromCodePoint(0x202e).repeat(1024 - tail.length) + tail);
    await tab('Tall sender').waitFor();
    const head = await p.locator('.layout-mail:visible .mail-info').boundingBox();
    await p.mouse.move(head!.x + head!.width / 2, head!.y + 20);
    await p.mouse.wheel(0, 20_000);
    const tall = () => p.locator('.layout-mail:visible').evaluate(mail => {
      const at = (r: DOMRect, inside: Element) => r.width > 0 && inside.contains(document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2));
      const dd = mail.querySelector('.mail-info dd')!, text = dd.querySelector('bdi')!.firstChild!, range = document.createRange(), note = mail.querySelector('strong')!;
      range.setStart(text, text.textContent!.length - 1); range.setEnd(text, text.textContent!.length);
      return { end: at(range.getBoundingClientRect(), dd), note: /end may be missing/.test(note.textContent!) && at(note.getClientRects()[0], note), body: mail.querySelector('.mail-holder')!.clientHeight };
    });
    await until(async () => (await tall()).end, 3000);
    const reached = await tall();
    check('N111: the end of a sender that fills the window can be scrolled to; the note and the mail stay in sight', reached.end && reached.note && reached.body > 100, reached);
    await shot(p, 'mail-reader-sender');
    await p.setViewportSize(size);

    // The owner went to another view meanwhile and types there.
    await p.evaluate(() => window.__canvas.openView('graph'));
    await p.locator('#g-q').click();
    await p.keyboard.type('ab');
    const late = await answer('Late mail');
    await p.keyboard.type('cd');
    const offer = p.locator('#toast.show', { hasText: 'Late mail' }), open = offer.getByRole('button', { name: 'Show mail' });
    check('N111: a late mail leaves the view, the focus and the typing alone, and is offered',
      late === true && await view() === 'graph' && await p.locator('#g-q').inputValue() === 'abcd' && await tab('Late mail').count() === 0 && await open.isVisible(), await view());
    if (await open.isVisible()) await open.click();
    check('N111: Show mail opens the offered mail', !!await until(async () => await view() === 'editor-layout' && await tab('Late mail').count() === 1, 3000));

    // A dialog is open, over the page that asked: the offer waits for its end.
    await p.evaluate(async source => {
      await window.__canvas.openView('canvas'); window.__canvas.live[source!].frame.focus();
      const dialog = document.createElement('dialog');
      dialog.id = 'mail-test-dialog'; dialog.append(document.createElement('input')); document.body.append(dialog); dialog.showModal();
    }, source);
    await answer('Mail behind a dialog');
    await p.keyboard.type('form');
    const held = await p.evaluate(() => ({ view: document.body.dataset.view, open: document.querySelector<HTMLDialogElement>('#mail-test-dialog')!.open, typed: document.querySelector<HTMLInputElement>('#mail-test-dialog input')!.value }));
    await p.keyboard.press('Escape');
    const after = p.locator('#toast.show', { hasText: 'Mail behind a dialog' }).getByRole('button', { name: 'Show mail' });
    const offered = await until(() => after.isVisible(), 3000);
    check('N111: a mail that comes under a dialog leaves it alone and is offered when it closes',
      held.view === 'canvas' && held.open && held.typed === 'form' && !!offered && await view() === 'canvas' && await tab('Mail behind a dialog').count() === 0, { held, offered });

    // Two mails come under a dialog: only the newer one waits. Its notice is gone for the keyboard too when its time is over.
    await p.evaluate(() => {
      const w = window as any, later = window.setTimeout;
      w.__offers = []; w.__later = later;
      new MutationObserver(list => { for (const r of list) for (const n of r.addedNodes) if (n instanceof HTMLElement && n.localName === 'bdi') w.__offers.push(n.textContent); }).observe(document.querySelector('#toast')!, { childList: true });
      window.setTimeout = ((f: () => void, ms?: number, ...rest: unknown[]) => later(f, ms === 30_000 ? 1500 : ms, ...rest)) as typeof setTimeout;
      document.querySelector<HTMLDialogElement>('#mail-test-dialog')!.showModal();
    });
    await answer('Older mail'); await answer('Newer mail');
    await p.keyboard.press('Escape');
    const newer = p.locator('#toast.show', { hasText: 'Newer mail' });
    await newer.waitFor();
    check('N111: of two mails that wait for a dialog only the newer one is offered', (await p.evaluate(() => (window as any).__offers)).join() === 'Mail: Newer mail', await p.evaluate(() => (window as any).__offers));
    await newer.getByRole('button', { name: 'Show mail' }).focus();
    await until(() => p.locator('#toast:not(.show)').count(), 5000);
    await p.keyboard.press('Enter'); await sleep(300);
    check('N111: a notice whose time is over can no longer be used', await tab('Newer mail').count() === 0 && await view() === 'canvas' && await p.locator('#toast button').count() === 0, await view());
    await p.evaluate(() => { window.setTimeout = (window as any).__later; });

    // The browser is behind another window; or the owner types in the minibuffer of another page than the one that asked.
    const offers = async (subject: string) => !!await until(() => p.locator('#toast.show', { hasText: subject }).count(), 1000) && await tab(subject).count() === 0 && await view() === 'canvas';
    await p.evaluate(() => { Object.defineProperty(document, 'hasFocus', { configurable: true, value: () => false }); });
    await call('Mail behind a window');
    const unseen = await offers('Mail behind a window');
    await p.evaluate(() => { Reflect.deleteProperty(document, 'hasFocus'); });
    check('N111: a mail that comes while the browser has not the focus is offered', unseen, await view());
    second = await p.evaluate(buf => {
      const C = window.__canvas, n = C.addNode({ kind: 'buffer', name: 'Mail second', buf, snap: 'Another page.', x: 4450, y: 1200, w: 400, h: 270, in: null });
      return n.id;
    }, `${path.basename(dir)}/second.md`);
    await p.evaluate(async id => { await window.__canvas.openView('canvas'); window.__canvas.jumpNode(window.__canvas.S.nodes[id!]); }, second);
    await p.waitForFunction(([a, b]) => !!window.__canvas.live[a!]?.frame && !!window.__canvas.live[b!]?.frame, [source, second]);
    await p.evaluate(id => window.__canvas.live[id!].frame.focus(), second);
    await p.keyboard.press('Alt+x');
    const asked = await until(() => p.evaluate(([a, b]) => !!window.__canvas.live[b!].frame.mini && !window.__canvas.live[a!].frame.mini, [source, second]), 3000);
    await answer('Mail under a question');
    const kept = await offers('Mail under a question');
    check('N111: a mail that comes while another page asks in its minibuffer is offered', !!asked && kept, { asked, view: await view() });

    // Edwin's describe-key waits for a key in the page that has the focus.
    await p.keyboard.press('Control+g');
    await p.waitForFunction(id => !window.__canvas.live[id!].frame.mini, second);
    await p.evaluate(id => window.__canvas.live[id!].frame.focus(), source);
    await p.evaluate(() => window.Ed.feedKey('<cmd:describe-key>'));
    const reads = !!await until(() => p.evaluate(id => window.__canvas.live[id!].frame.prompt === 'Describe key: ', source), 3000);
    await answer('Mail at a key prompt');
    const waits = await offers('Mail at a key prompt');
    check('N111: a mail that comes while Edwin reads a key is offered', reads && waits, { reads, view: await view() });
  } finally {
    await p.evaluate(ids => { for (const id of ids) if (id && window.__canvas.S?.nodes[id]) window.__canvas.removeNode(id); }, [source, second]).catch(() => {});
    await tidied(p);
    await p.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
