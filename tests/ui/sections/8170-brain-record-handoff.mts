import fs from 'node:fs';
import path from 'node:path';
import { H, ORIGIN, newDaemonPage } from '../daemon.mts';
import { ofRecords, withRecordService } from '../record-service.mts';
import { check, section } from '../shared.mts';

await section('Frame-local record navigation keeps second-brain UUIDs and Org identifiers distinct', () => withRecordService(async f => {
  const p = await newDaemonPage({ isolated: true });
  const dir = fs.mkdtempSync(path.join(H.notesDir, 'record-links-'));
  const { id } = f.record, origin = new URL(ORIGIN).origin, requests: string[] = [], daemon: string[] = [];
  try {
    p.on('request', r => {
      if (ofRecords(r.url()) || r.method() !== 'GET' && r.url().includes('/api/brain/')) requests.push(r.method() + ' ' + r.url());
    });
    p.on('websocket', ws => {
      if (ws.url().endsWith('/edit')) ws.on('framesent', ({ payload }) => {
        const m = JSON.parse(String(payload)); if (m.t === 'call' && m.cmd?.startsWith('brain-')) daemon.push(m.cmd);
      });
    });
    await p.goto(ORIGIN + '/'); await p.waitForFunction(() => window.__canvas?.BOOTED && window.__perf?.frame?.online);
    const source = async (ext: 'org' | 'md', ref: string) => {
      const name = path.join(path.basename(dir), `${ref.replace(':', '-')}.${ext}`);
      const text = ext === 'org' ? `[[${ref}][Source record]]` : `[Source record](${ref})`;
      fs.writeFileSync(path.join(H.notesDir, name), text);
      await p.evaluate(async name => {
        await window.__canvas.openView('editor', { kind: 'file', path: name });
        const frame = window.__canvas.ED.frame!;
        if (frame.buffer.id !== name) throw new Error('Editor bound to wrong source');
        frame.focus(); frame.setPoint(3);
      }, name);
    };
    const scheme = (target: string) => p.evaluate(target => {
      const { Ed, L } = window;
      return Ed.withFrame(window.__canvas.ED.frame!, () => {
        L.resetOps(); return L.evalText(`(wb-open-view "records" ${target})`);
      });
    }, target);
    const shown = async (label: string, record: typeof f.record) => {
      const detail = p.locator(`#records-detail[data-record-id="${record.id}"]`);
      await detail.waitFor();
      check(label, await p.locator('body').getAttribute('data-view') === 'records' &&
        await detail.locator('#records-body').textContent() === record.body.text);
    };
    await source('md', 'brain:' + id);
    await p.keyboard.press('Enter');
    await shown('Markdown brain: link opens the exact record UUID', f.record);
    await source('org', 'id:' + id);
    await p.keyboard.press('Control+c'); await p.keyboard.press('Control+o');
    await shown('Org id: resolves the Org identifier, not the identically spelled record UUID', f.related);
    await source('md', 'brain:markdown-id:' + id);
    await p.keyboard.press('Enter');
    await shown('A Markdown link of Edwin resolves its identifier, not the matching Org ID or UUID', f.imported);
    await source('md', 'id:' + id);
    await p.keyboard.press('Enter');
    await shown('An explicit id: in Markdown still opens the imported Org identifier', f.related);
    const uuid = `'((kind . "brain") (id . "${id}"))`;
    await source('org', 'id:' + id); await scheme(uuid);
    await shown('Frame-local wb-open-view opens the requested general record, not a Tasks snapshot', f.record);

    const missing = '0194a000-0000-7000-8000-000000008170';
    await source('org', 'id:' + missing);
    await p.keyboard.press('Control+c'); await p.keyboard.press('Control+o');
    await p.locator('#toast.show').filter({ hasText: /not found|not visible|unknown|no visible|clearance/i }).waitFor();
    check('An unresolved id: link stays in the source frame, with no native second-brain or file fallback',
      await p.locator('body').getAttribute('data-view') === 'editor' &&
      await p.locator('#v-editor .edwin-frame').evaluate(el => el.contains(document.activeElement)));

    const reads = requests.length;
    for (const [label, target, diagnostic] of [
      ['overlong Unicode query', `'((kind . "brain-search") (q . "${'🌲'.repeat(201)}"))`, 'field: q'],
      ['short record ID', `'((kind . "brain") (id . "1234"))`, 'full second-brain record ID'],
      ['remote Org address', `'((kind . "org-id") (id . "https://elsewhere.invalid/ref"))`, 'Org identifier'],
      ['credential', `'((kind . "held-notes") (token . "synthetic"))`, 'Unexpected'],
      ['service override', `'((kind . "brain-search") (q . "tag:green") (url . "https://elsewhere.invalid"))`, 'Unexpected'],
      ['save operation', `'((kind . "held-note") (id . "${id}") (text . "replace") (base . 1))`, 'Unexpected'],
      ['malformed query', `'((kind . "brain-search") (q . ("tag:green")))`, 'field: q'],
    ]) {
      await scheme(target);
      check(`Frame handoff rejects ${label} without changing destination`,
        (await p.locator('#toast').innerText()).includes(diagnostic) && await p.locator('body').getAttribute('data-view') === 'editor');
    }
    check('Malformed and oversized descriptors made no second-brain request', requests.length === reads);

    const pause = Promise.withResolvers<void>();
    const recordURL = ORIGIN + `/api/brain/show/${id}?`;
    await p.route(url => url.href.startsWith(recordURL), async r => { const response = await r.fetch(); await pause.promise; await r.fulfill({ response }); });
    const lookup = p.waitForRequest(r => r.url().startsWith(recordURL));
    const opening = p.evaluate(id => window.__canvas.openView('records', { kind: 'brain', id }), id);
    try {
      await lookup;
      check('Pending record lookup does not switch the visible editor', await p.locator('body').getAttribute('data-view') === 'editor');
      await p.evaluate(() => window.__canvas.openView('outline'));
    } finally { pause.resolve(); }
    await opening;
    check('A late record reply cannot replace a newer destination', await p.locator('body').getAttribute('data-view') === 'outline');
    check('Record handoffs use only serving second-brain reads and do not call edwind second-brain', !daemon.length && requests.every(r => r.startsWith('GET ' + origin + '/')), { requests, daemon });

    // Keep the browser origin, mount, device and second-brain identity fixed. Only
    // the configured board scope changes; the previous record must not reopen.
    const boardPath = ORIGIN + '/api/board';
    const headers = { etag: '"other-board"', 'x-workbench-board-scope': 'other-brain-records-board' };
    await p.route(boardPath, r => r.fulfill(r.request().method() === 'GET'
      ? { json: { v: 5, nodes: {}, edges: [], strokes: [], shapes: [], views: {}, cam: { x: 0, y: 0, z: 1 } }, headers }
      : { status: 204, headers }));
    await p.goto(ORIGIN + '/'); await p.waitForFunction(() => window.__canvas?.BOOTED);
    await p.evaluate(() => window.__canvas.openView('records'));
    await p.locator('#records-list button').first().waitFor();
    check('The same device and mount do not restore the old record in a replacement board',
      !await p.locator('#records-detail').isVisible());
  } finally { await p.close(); fs.rmSync(dir, { recursive: true, force: true }); }
}));
