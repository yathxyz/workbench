import { ORIGIN, newDaemonPage, termText } from '../daemon.mts';
import { check, section, until } from '../shared.mts';

function pdfData(): string {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << >> >>',
  ];
  let data = '%PDF-1.4\n';
  const offsets = objects.map((obj, i) => { const at = data.length; data += `${i + 1} 0 obj\n${obj}\nendobj\n`; return at; });
  const xref = data.length;
  data += 'xref\n0 4\n0000000000 65535 f \n' + offsets.map(o => `${String(o).padStart(10, '0')} 00000 n \n`).join('') +
    `trailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return 'data:application/pdf;base64,' + Buffer.from(data).toString('base64');
}

await section('Terminal and PDF maps cannot leak into their neighboring surfaces', async () => {
  const p = await newDaemonPage({ isolated: true });
  p.setDefaultTimeout(5000);
  const nodes: string[] = [];
  try {
    const headers = { etag: '"terminal-pdf-keys"', 'x-workbench-board-scope': 'terminal-pdf-keys' };
    await p.route('**/api/board', r => r.request().method() === 'GET'
      ? r.fulfill({ json: { v: 5, nodes: {}, edges: [], strokes: [], shapes: [], views: {}, cam: { x: 0, y: 0, z: 1 } }, headers })
      : r.fulfill({ status: 204, headers }));
    await p.goto(ORIGIN); await p.bringToFront();
    await p.waitForFunction(() => window.__canvas?.BOOTED && window.__perf?.frame?.ready);
    const ids = await p.evaluate(src => {
      const { __canvas: C, L } = window;
      const term = C.addNode({ kind: 'term', backend: 'pty', shell: 'bash', name: 'Prefix bytes', env: {},
        cmd: 'stty -echo; printf "Terminal ready\\n"; IFS= read -r line; printf "Received <%s>\\n" "$line"', x: 60, y: 160, w: 590, h: 290 });
      const pdf = C.addNode({ kind: 'pdf', name: 'PDF focus', src, x: 710, y: 160, w: 540, h: 440 });
      L.call('define-key', [L.get('wb-term-map'), 'C-`', false]);
      L.call('define-key', [L.get('wb-term-map'), 'C-` t', L.intern('wb-dock-toggle')]);
      return { term: term.id, pdf: pdf.id };
    }, pdfData());
    nodes.push(ids.term, ids.pdf);
    const terminal = p.locator(`.node[data-id="${ids.term}"] .xterm-helper-textarea`);
    if (!await until(async () => (await termText(p, ids.term)).includes('Terminal ready'), 5000)) throw new Error('PTY never reached its read');
    const dockOpen = () => p.locator('body').evaluate(el => el.classList.contains('side-open'));
    const dockBefore = await dockOpen();
    await terminal.focus();
    await p.keyboard.press('Control+Backquote'); await p.keyboard.press('h');
    await p.keyboard.press('Control+Backquote'); await p.keyboard.press('t');
    const dockAfter = await dockOpen();
    await terminal.focus(); await p.keyboard.press('Enter');
    const received = await until(async () => /Received <[^>\n]*h[^>\n]*t[^>\n]*>/.test(await termText(p, ids.term)), 2000);
    check('Neither an unmatched nor a matching continuation steals a printable PTY byte', received, await termText(p, ids.term));
    check('A prefix to the dock action does not toggle the dock from a terminal', dockAfter === dockBefore);

    await p.evaluate(() => window.L.call('define-key', [window.L.get('wb-term-map'), 'C-`', window.L.intern('wb-dock-toggle')]));
    await terminal.focus(); await p.keyboard.press('Control+Backquote');
    check('The complete dock action still toggles the dock from a terminal', await dockOpen() !== dockAfter);

    const scroll = p.locator(`.node[data-id="${ids.pdf}"] .pdf-pages`);
    await p.waitForFunction(id => window.__canvas.live[id]?.pdf?.pages.length === 1, ids.pdf);
    await p.evaluate(() => { window.L.call('wb-tool-select'); window.L.call('define-key', [window.L.get('wb-global-map'), 'y', window.L.intern('wb-view-graph')]); });
    await scroll.focus(); await p.keyboard.press('r'); await p.keyboard.press('y');
    check('A focused PDF cannot use Canvas tools or arbitrary global printables',
      await p.locator('body').getAttribute('data-view') === 'canvas' && await p.locator('[data-tool="select"]').evaluate(el => el.classList.contains('on')));
    await p.evaluate(() => window.__canvas.openView('canvas'));
    await scroll.focus(); await p.keyboard.press('Control+k');
    check('The explicit palette gesture remains available from PDF focus', await p.locator('#palette').isVisible());
  } finally {
    try { await p.evaluate(nodes => nodes.forEach(id => window.__canvas.removeNode(id)), nodes); }
    finally { await p.close(); }
  }
});
