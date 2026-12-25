import { ORIGIN, newDaemonPage } from '../daemon.mts';
import { withRecordService } from '../record-service.mts';
import { check, section } from '../shared.mts';

await section('A note that is an HTML page is shown to read, with the reason (N110)', () => withRecordService(async f => {
  const p = await newDaemonPage({ isolated: true });
  const { held, otherHeld } = f, detail = p.locator('#records-detail');
  const open = (kind: string, id?: string) => p.evaluate(([kind, id]) => window.__canvas.openView('records', id ? { kind, id } : { kind }), [kind, id] as const);
  const row = p.locator(`#records-list [data-record-id="${held.id}"]`);
  const reason = detail.getByText('This note is an HTML page', { exact: false });
  f.makePage(held.id, 'The text Brain read from the page.');
  try {
    await p.goto(ORIGIN + '/');
    await p.waitForFunction(() => window.__canvas?.BOOTED);
    await open('held-notes');
    await p.locator('#records-list button').first().waitFor();
    check('It is in the list of held notes that Brain gives', await row.count() === 1 && await p.locator('#records-status').textContent() === '2 results', await p.locator('#records-status').textContent());
    await row.click();
    await p.locator(`#records-detail[data-record-id="${held.id}"]`).waitFor();
    check('Its text is shown', await detail.locator('#records-body').textContent().catch(() => null) === held.body);
    check('with the reason why it cannot be edited here', await reason.isVisible(), await detail.innerText());
    check('and no editor', !await detail.locator('.held-note-editor').isVisible());
    await open('brain', held.id);
    await p.locator('#records-held-notes[aria-pressed="false"]').waitFor();
    check('Reading it as a record offers no Edit', !await detail.getByRole('button', { name: 'Edit held note' }).count() && await reason.isVisible());
    const answer = await p.evaluate(async ([id, revision]) => {
      const r = await fetch(`/api/brain/held-notes/${id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ body: 'changed', expect_revision: revision }) });
      return { status: r.status, text: await r.text() };
    }, [held.id, held.revision] as const);
    check('Workbench does not send Brain such a save, and says why', answer.status === 400 && answer.text.includes('HTML page') && !f.noteWrites.length, answer);

    await open('held-note', otherHeld.id);
    await detail.locator('.held-note-frame .edwin-frame').waitFor();
    check('Another held note is edited as before', !await reason.isVisible() && await detail.locator('.held-note-editor').isVisible());

    // A draft begun before the note became a page.
    await detail.locator('.ed-input').evaluate(box => {
      const clipboardData = new DataTransfer(); clipboardData.setData('text/plain', 'Begun before. ');
      box.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
    });
    await detail.getByText('Unsaved draft', { exact: true }).waitFor();
    f.makePage(otherHeld.id, 'Now a page.');
    await p.getByRole('button', { name: 'Refresh', exact: true }).click();
    await reason.waitFor();
    check('A draft begun before stays to be copied', await p.evaluate(() => window.Ed.E.frames.some(x => x.root.matches('.held-note-frame .edwin-frame') && x.buffer.text.includes('Begun before. '))) &&
      await detail.locator('.held-note-frame').isVisible());
  } finally { await p.close(); }
}));
