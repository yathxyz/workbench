import { ORIGIN, newDaemonPage } from '../daemon.mts';
import { idOf } from '../brain.mts';
import { withRecordService } from '../record-service.mts';
import { check, section } from '../shared.mts';

await section('A note that is an HTML page is shown to read, with the reason (N110)', () => withRecordService(async f => {
  const p = await newDaemonPage({ isolated: true });
  const { held, otherHeld } = f, detail = p.locator('#records-detail');
  const open = (kind: string, id?: string) => p.evaluate(([kind, id]) => window.__canvas.openView('records', id ? { kind, id } : { kind }), [kind, id] as const);
  const row = p.locator(`#records-list [data-record-id="${held.id}"]`);
  const reason = detail.getByText('This is an HTML page', { exact: false });
  f.forget(f.imported.id); f.forget(idOf(0x8157));
  f.edit(held.id, { format: 'html', text: '<!doctype html><title>Not on it</title><style>p { color: red }</style><h1>Travel</h1>\n\n<p>Boots &amp; a map</p><script>window.__xss = 1</script>' });
  try {
    await p.goto(ORIGIN + '/');
    await p.waitForFunction(() => window.__canvas?.BOOTED);
    await open('held-notes');
    await p.locator('#records-list button').first().waitFor();
    check('It is in the list of held notes that Brain gives', await row.count() === 1 && await p.locator('#records-status').textContent() === '2 results', await p.locator('#records-status').textContent());
    await row.click();
    await p.locator(`#records-detail[data-record-id="${held.id}"]`).waitFor();
    const words = await detail.locator('#records-body').textContent();
    check('The words on it are shown, and none of it is run', words === 'Travel\n\nBoots & a map' && !await p.evaluate(() => window.__xss), words);
    check('with the reason why it cannot be edited here', await reason.isVisible(), await detail.innerText());
    check('and no editor', !await detail.locator('.held-note-editor').isVisible());
    await open('brain', held.id);
    await p.locator('#records-held-notes[aria-pressed="false"]').waitFor();
    check('Reading it as a record offers no Edit', !await detail.getByRole('button', { name: 'Edit the text' }).count() && await reason.isVisible());

    const yours = detail.getByText('You confirmed this', { exact: false });
    await open('brain', f.record.id); await yours.waitFor();
    check('A record that the owner confirmed offers no Edit either, and says why', !await detail.getByRole('button', { name: 'Edit the text' }).count() && !await reason.isVisible());
    await open('held-note', f.record.id); await p.locator('#records-held-notes[aria-pressed="true"]').waitFor();
    check('nor does a direct link to edit it', await yours.isVisible() && !await detail.locator('.held-note-editor').isVisible());
    await open('brain', f.related.id); await detail.getByRole('button', { name: 'Edit the text' }).click();
    await detail.locator('.held-note-frame .edwin-frame').waitFor();
    check('Any other record is edited here, not only a note', await detail.getAttribute('data-record-id') === f.related.id && !await yours.count());

    await open('held-note', otherHeld.id);
    await detail.locator('.held-note-frame .edwin-frame').waitFor();
    check('Another held note is edited as before', !await reason.isVisible() && await detail.locator('.held-note-editor').isVisible());

    // A draft begun before the note became a page.
    await detail.locator('.ed-input').evaluate(box => {
      const clipboardData = new DataTransfer(); clipboardData.setData('text/plain', 'Begun before. ');
      box.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
    });
    await detail.getByText('Unsaved draft', { exact: true }).waitFor();
    f.edit(otherHeld.id, { format: 'html', text: '<p>Now a page.</p>' });
    await p.getByRole('button', { name: 'Refresh', exact: true }).click();
    await reason.waitFor();
    check('A draft begun before stays to be copied', await p.evaluate(() => window.Ed.E.frames.some(x => x.root.matches('.held-note-frame .edwin-frame') && x.buffer.text.includes('Begun before. '))) &&
      await detail.locator('.held-note-frame').isVisible());
  } finally { await p.close(); }
}));
