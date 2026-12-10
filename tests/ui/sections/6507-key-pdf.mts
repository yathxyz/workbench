import { ORIGIN, newDaemonPage } from '../daemon.mts';
import { check, section } from '../shared.mts';

// A real PDF with two text layers; no server file or external reader required.
function pdfData(): string {
  const page = (stream: number) => `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents ${stream} 0 R >>`;
  const content = (s: string) => { const body = `BT /F1 18 Tf 72 700 Td (${s}) Tj ET`; return `<< /Length ${body.length} >>\nstream\n${body}\nendstream`; };
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>', page(6), page(7),
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>', content('One distinct PDF quote'), content('The second page')];
  let out = '%PDF-1.4\n';
  const offsets = objects.map((obj, i) => { const offset = out.length; out += `${i + 1} 0 obj\n${obj}\nendobj\n`; return offset; });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map(o => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return 'data:application/pdf;base64,' + Buffer.from(out, 'latin1').toString('base64');
}

await section('PDF keys use the live Edwin map', async () => {
  const p = await newDaemonPage({ isolated: true });
  try {
    await p.emulateMedia({ reducedMotion: 'reduce' });
    await p.route('**/api/board', r => r.request().method() === 'GET' ? r.continue() : r.fulfill({ status: 204 }));
    await p.goto(ORIGIN);
    await p.waitForFunction(() => window.__canvas?.BOOTED && window.__perf?.frame?.ready);
    const id = await p.evaluate(src => {
      const C = window.__canvas, n = C.addNode({ kind: 'pdf', name: 'Key test paper', src, x: 1200, y: 1200, w: 520, h: 420 });
      C.jumpNode(n); return n.id;
    }, pdfData());
    const card = p.locator(`.node[data-id="${id}"]`);
    const scroll = card.locator('.pdf-pages');
    await p.waitForFunction(id => window.__canvas.live[id]?.pdf?.pages.length === 2, id);
    await scroll.focus();
    const top = () => scroll.evaluate(e => e.scrollTop);
    const to = (n: number) => scroll.evaluate((e, n) => { e.scrollTop = n; }, n);
    const checkScroll = async (key: string, from: number, amount: number) => {
      await to(from); await p.keyboard.press(key);
      await p.waitForFunction(({ id, from, amount }) => Math.abs(window.__canvas.live[id].pdf.scroll.scrollTop - from - amount) <= 1,
        { id, from, amount }, { timeout: 2500 });
      check(`${key}: PDF scrolls by the command's amount`, Math.abs(await top() - from - amount) <= 1);
    };
    for (const [key, from, amount] of [['j', 0, 60], ['ArrowDown', 0, 60], ['k', 120, -60], ['ArrowUp', 120, -60]] as const) {
      await checkScroll(key, from, amount);
    }
    const screen = await scroll.evaluate(e => e.clientHeight * 0.9);
    for (const key of ['Space', 'PageDown']) await checkScroll(key, 0, screen);
    for (const key of ['Shift+Space', 'PageUp']) await checkScroll(key, screen, -screen);
    const readingPage = (page: number) => p.waitForFunction(({ id, page }) => window.__canvas.pdfWhere(window.__canvas.S.nodes[id]).page === page,
      { id, page }, { timeout: 2500 });
    for (const [forward, back] of [['n', 'p'], ['Shift+g', 'g'], ['End', 'Home']]) {
      await p.keyboard.press(forward); await readingPage(2);
      await p.keyboard.press(back); await readingPage(1);
      check(`${forward} and ${back} move to the other PDF page and back`, await top() <= 1);
    }
    const quote = card.locator('.pdf-page').first().getByText('One distinct PDF quote');
    await quote.evaluate(span => { const r = document.createRange(); r.selectNodeContents(span); getSelection()!.removeAllRanges(); getSelection()!.addRange(r); });
    await p.keyboard.press('q');
    const ref = await p.waitForFunction(id => Object.values<BoardNode>(window.__canvas.S.nodes).some(n => n.kind === 'ref' && n.src.node === id && n.text === 'One distinct PDF quote'), id);
    check('q quotes the PDF selection, not the canvas or editor selection', await ref.jsonValue());
    await scroll.focus(); await p.keyboard.press('/');
    check('/ opens Find for the focused PDF', (await p.locator('#ask-label').innerText()).includes('Key test paper'));
    await p.locator('#ask-in').fill('The second page'); await p.locator('#ask-in').press('Enter');
    await readingPage(2);
    await scroll.focus(); await p.keyboard.press('#');
    check('# opens the PDF page-number prompt', (await p.locator('#ask-label').innerText()).includes('Go to page'));
    await p.locator('#ask-in').fill('1'); await p.locator('#ask-in').press('Enter');
    await readingPage(1);

    await p.evaluate(() => { const L = window.L; L.call('define-key', [L.get('wb-pdf-map'), 'j', L.intern('wb-pdf-last')]); });
    await scroll.focus(); await p.keyboard.press('j'); await readingPage(2);
    check('Rebinding j in Scheme runs the replacement command rather than scrolling 60 pixels', await top() > 60);
  } finally { await p.close(); }
});
