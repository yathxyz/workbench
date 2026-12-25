import { ORIGIN, newDaemonPage } from '../daemon.mts';
import { withRecordService } from '../record-service.mts';
import { check, section } from '../shared.mts';

await section('Records refreshes its list when the open record is gone (N109)', () => withRecordService(async f => {
  const p = await newDaemonPage({ isolated: true });
  const rows = () => p.locator('#records-list button').evaluateAll(rows => rows.map(row => (row as HTMLElement).dataset.recordId));
  const refresh = () => p.getByRole('button', { name: 'Refresh', exact: true }).click();
  const idle = () => p.locator('.records-split:not([aria-busy])').waitFor();
  const open = (target?: Record<string, string>) => p.evaluate(target => window.__canvas.openView('records', target), target);
  const message = p.locator('#records-detail').getByText('This record is gone', { exact: false });
  try {
    await p.goto(ORIGIN + '/');
    await p.waitForFunction(() => window.__canvas?.BOOTED);
    await open({ kind: 'held-notes' });
    await p.locator(`#records-list [data-record-id="${f.otherHeld.id}"]`).click();
    await p.locator('.held-note-frame .edwin-frame').waitFor();
    f.forgetRecord(f.otherHeld.id);
    await refresh(); await idle();
    check('Refresh takes the deleted note out of the list', (await rows()).join() === f.held.id, { rows: await rows(), status: await p.locator('#records-status').textContent() });
    check('and says in its place that it is gone', await message.isVisible(), await p.locator('#records-detail').innerText().catch(() => ''));
    check('The list says how many are left, not an error', await p.locator('#records-status').textContent() === '1 result', await p.locator('#records-status').textContent());
    await p.evaluate(() => window.__canvas.openView('canvas')); await open(); await idle();
    check('Coming back to Records shows the list', (await rows()).join() === f.held.id, await p.locator('#records-status').textContent());

    // A draft of a note that was deleted elsewhere.
    await p.locator(`#records-list [data-record-id="${f.held.id}"]`).click();
    await p.locator('.held-note-frame .edwin-frame').waitFor();
    await p.locator('.held-note-frame .ed-input').evaluate(box => {
      const clipboardData = new DataTransfer(); clipboardData.setData('text/plain', 'Only here. ');
      box.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
    });
    await p.locator('.held-note-status').getByText('Unsaved draft', { exact: true }).waitFor();
    f.forgetRecord(f.held.id);
    await refresh(); await idle();
    const draft = () => p.evaluate(() => window.Ed.E.frames.find(x => x.root.matches('.held-note-frame .edwin-frame'))?.buffer.text ?? null);
    check('A deleted note\'s draft stays in the editor', await p.locator('.held-note-frame').isVisible() && (await draft())?.includes('Only here. '), await draft());
    check('with the message that the note is gone', await message.isVisible());
    check('and the list is without it', (await rows()).length === 0 && (await p.locator('#records-status').textContent())!.startsWith('No held notes found.'), await p.locator('#records-status').textContent());
  } finally { await p.close(); }
}));
