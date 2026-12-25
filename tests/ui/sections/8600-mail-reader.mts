import fs from 'node:fs';
import path from 'node:path';
import { H, dpage } from '../daemon.mts';
import { check, section, shot, until } from '../shared.mts';

// What the mail tab tells its reader (N111): link text is read as the frame shows it, within a
// bound for the whole mail; the whole sender; harmless markup is shown; a late mail waits.
type Verdict = 'marked' | 'incomplete' | 'clean';
type Row = { text: string; mismatch: boolean; incomplete: boolean; warning: string; note: string; host: string; buttons: string[] };
const OTHER = 'https://other.example/', SHOP = 'https://shop.example/';
const links: [name: string, verdict: Verdict, href: string, label: string][] = [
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
  ['letters that unfold', nested('\ufdfa'.repeat(4000))],
  ['letters that unfold around full stops', nested('\ufdfa.'.repeat(2048))],
  ['a long name in letters outside ASCII', nested(letters(4000) + '.example')],
  ['two hundred thousand different sites', each(450, i => `<a href="${OTHER}">${each(450, j => `${(i * 450 + j).toString(36)}.ab `)}</a>`)],
  ['targets with long names in letters outside ASCII', each(250, i => `<a href="https://${letters(8000, i)}/">x</a>`)],
];

await section('Mail reader: link text, sender, harmless markup and a late mail', async () => {
  const dir = fs.mkdtempSync(path.join(H.notesDir, 'mail-reader-'));
  fs.writeFileSync(path.join(dir, 'caller.md'), 'Evaluate in this frame.');
  const p = await dpage(true, { isolated: true });
  let source: string | undefined;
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
    const page = links.map(([, , href, label], i) => `<div id="l${i}"><a href="${href}">${label}</a></div>`).join('\n');
    const rows = await rowsOf(page);
    check('N111: every link has its row', rows.length === links.length, rows.length);
    links.forEach(([name, verdict], i) => {
      const row = rows[i];
      check(`N111: link text: ${name}: ${verdict}`, !!row && (verdict === 'marked' ? row.mismatch : verdict === 'incomplete' ? row.incomplete : !row.mismatch && !row.incomplete),
        row && { ...row, text: row.text.slice(0, 80) });
    });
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
        misnestedPre: read('<form><div></form><form><pre>\n\nx</pre></form></div>', 'form'),
      };
    });
    const is = (text: string, title: string | null = null) => JSON.stringify([text, title]);
    check('N111: text that begins with an empty line, and carriage returns, are shown', prepared.pre === is('\nHello') && prepared.textarea === is('\n\nHello') &&
      prepared.listing === is('\nHello') && prepared.afterLink === is('\nHello') && prepared.inTemplate === is('\na\nb') && prepared.text === is('a\nb\nc') && prepared.attribute === is('c', 'a\nb') &&
      prepared.both === is('\n\nHello') && prepared.plain === is('Hello'), prepared);
    check('N111: markup whose elements change when parsed again stays refused',
      [prepared.misnested, prepared.plaintext, prepared.misnestedPre].every(r => /parsed again/.test(r)), prepared);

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
    const cut = await p.locator('.layout-mail:visible .mail-info dd').first().textContent();
    check('N111: a sender as long as the limit says that its end may be missing', /end may be missing/.test(cut ?? ''), cut?.slice(-120));
    check('N111: with the focus in a page the mail opens at once and takes the focus', await tab('Cut sender').evaluate(e => document.activeElement === e));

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
  } finally {
    await p.evaluate(id => { const n = id && window.__canvas.S?.nodes[id]; if (n) window.__canvas.removeNode(n); }, source).catch(() => {});
    await p.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
