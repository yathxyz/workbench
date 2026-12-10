import fs from 'node:fs';
import path from 'node:path';
import { H, dpage } from '../daemon.mts';
import { withRecordService } from '../record-service.mts';
import { check, section } from '../shared.mts';

await section('Following Brain backlinks belongs to the chosen note frame', () => withRecordService(async brain => {
  const dir = fs.mkdtempSync(path.join(H.notesDir, 'backlink-headings-'));
  const filename = path.join(dir, 'notes.org'), file = path.relative(H.notesDir, filename);
  const first = brain.record.id, second = brain.imported.identifiers[0]!.value;
  const heading = (name: string, id: string) => `* ${name}\n:PROPERTIES:\n:ID: ${id}\n:END:\n${name} text\n`;
  const text = heading('First', first) + heading('Second', second);
  fs.writeFileSync(filename, text);
  const p = await dpage(true, { isolated: true });
  p.setDefaultTimeout(5000);
  try {
    await p.waitForFunction(() => window.__perf?.frame?.online);
    const reads: string[] = [];
    p.on('request', r => { if (r.url().includes('/api/brain/records/by-org-id?')) reads.push(r.url()); });
    const visit = (pos: number) => p.evaluate(({ file, pos }) => window.__canvas.openView('editor', { kind: 'file', path: file, pos }), { file, pos });
    await visit(text.indexOf('First text'));
    const frame = p.locator('#ed-host .edwin-frame'), panel = p.locator('#ed-brain-links');
    await frame.locator('textarea').first().focus();
    check('Visiting a file does not look up an Org ID or show the backlinks panel', !await panel.isVisible() && !reads.length);
    await p.keyboard.press('Control+c'); await p.keyboard.press('w'); await p.keyboard.press('b');
    const row = panel.getByRole('button', { name: /Records café/ }); await row.waitFor();
    check('The note key follows its heading ID, renders inbound titles literally and stays in the text frame', reads[0] &&
      new URL(reads[0]).searchParams.get('value') === first && !await panel.locator('img').count() &&
      await frame.evaluate(root => root.contains(document.activeElement)));
    const move = (pos: number) => frame.evaluate((root, n) => window.Ed.E.frames.find(f => f.root === root)!.setPoint(n), pos);
    await move(text.indexOf('Second text'));
    await panel.getByText('No incoming links.').waitFor();
    check('The same frame follows point into another heading without visiting a file or a record',
      new URL(reads.at(-1)!).searchParams.get('value') === second && !await row.count() && await frame.isVisible());
    await move(text.indexOf('First text')); await row.click();
    await p.locator('#records-detail').waitFor();
    check('Only the selected inbound record opens, and leaving Editor releases the follower',
      await p.locator('#records-detail').innerText().then(s => s.includes(brain.record.id)) && !await panel.isVisible());
    const calls = reads.length;
    await visit(text.indexOf('Second text'));
    check('Reopening Editor does not resume following without an explicit request', !await panel.isVisible() && reads.length === calls);
  } finally { await p.close(); fs.rmSync(dir, { recursive: true, force: true }); }
}));
