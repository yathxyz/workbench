import { ORIGIN, newDaemonPage } from '../daemon.mts';
import { idOf } from '../brain.mts';
import { withRecordService } from '../record-service.mts';
import { check, section, until } from '../shared.mts';

await section('Records refreshes its list when the open record is gone (N109)', () => withRecordService(async f => {
  // Only the two held notes are looked at here.
  f.forget(f.imported.id); f.forget(idOf(0x8157));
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
    f.forget(f.otherHeld.id);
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
    f.forget(f.held.id);
    await refresh(); await idle();
    const draft = () => p.evaluate(() => window.Ed.E.frames.find(x => x.root.matches('.held-note-frame .edwin-frame'))?.buffer.text ?? null);
    check('A deleted note\'s draft stays in the editor', await p.locator('.held-note-frame').isVisible() && (await draft())?.includes('Only here. '), await draft());
    check('with the message that the note is gone', await message.isVisible());
    const row = p.locator(`#records-list [data-record-id="${f.held.id}"]`);
    check('and the list has it for its draft only', (await rows()).join() === f.held.id && (await row.innerText()).includes('Unsaved draft'), await p.locator('#records-list').innerText());
  } finally { await p.close(); }
}));

/* A page of its own for a held note's draft, and what its owner does there. */
async function drafting() {
  const p = await newDaemonPage({ isolated: true });
  const frame = p.locator('.held-note-frame .edwin-frame');
  const button = (name: string) => p.getByRole('button', { name, exact: true });
  const open = (target?: Record<string, string>) => p.evaluate(target => window.__canvas.openView('records', target).catch(() => {}), target);
  const idle = () => p.locator('.records-split:not([aria-busy])').waitFor();
  const row = (id: string) => p.locator(`#records-list [data-record-id="${id}"]`);
  const message = p.locator('#records-detail').getByText('This record is gone', { exact: false });
  const shown = () => p.evaluate(() => window.Ed.E.frames.find(x => x.root.matches('.held-note-frame .edwin-frame'))?.buffer.text ?? null);
  const state = async () => ({ status: await p.locator('#records-status').textContent(), text: await shown() });
  const asks = () => p.evaluate(() => { const e = new Event('beforeunload', { cancelable: true }); dispatchEvent(e); return e.defaultPrevented; });
  const type = async (text: string) => {
    await frame.waitFor();
    await frame.locator('.ed-input').evaluate((box, text) => {
      const clipboardData = new DataTransfer(); clipboardData.setData('text/plain', text);
      box.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
    }, text);
    await p.waitForFunction(text => window.Ed.E.frames.some(x => x.root.matches('.held-note-frame .edwin-frame') && x.buffer.text.includes(text)), text);
  };
  const discard = async () => {
    await button('Discard draft').click({ timeout: 5000 });
    await p.getByRole('dialog', { name: 'Discard held note draft?' }).getByRole('button', { name: 'Discard draft', exact: true }).click();
  };
  const show = async (id: string) => { await open({ kind: 'held-note', id }); await p.locator(`#records-detail[data-record-id="${id}"]`).waitFor(); await frame.waitFor(); };
  await p.goto(ORIGIN + '/');
  await p.waitForFunction(() => window.__canvas?.BOOTED);
  return { p, button, open, idle, row, message, shown, state, asks, type, discard, show };
}

await section('The draft of a deleted note can be reached, copied and discarded (N109)', () => withRecordService(async f => {
  const { held, otherHeld } = f, { p, button, open, idle, row, message, shown, state, asks, type, discard, show } = await drafting();
  f.forget(f.imported.id); f.forget(idOf(0x8157));
  const reached = async () => { await idle(); return await message.isVisible() && (await shown())?.includes('Only here. ') === true; };
  try {
    await open({ kind: 'held-notes' });
    await row(held.id).click(); await type('Only here. ');
    await row(otherHeld.id).click(); await p.locator(`#records-detail[data-record-id="${otherHeld.id}"]`).waitFor();
    f.forget(held.id);
    await button('Refresh').click(); await idle();
    check('The list keeps a way to the draft of a deleted note', await row(held.id).count() === 1 && (await row(held.id).innerText()).includes('Unsaved draft'), await p.locator('#records-list').innerText());
    if (await row(held.id).count()) { await row(held.id).click(); check('which opens it', await reached(), await state()); await show(otherHeld.id); }
    await button('Back').click();
    check('Back shows it too', await reached(), await state());
    await show(otherHeld.id);
    await open({ kind: 'held-note', id: held.id });
    check('and so does a direct link', await reached(), await state());
    check('It holds back closing the page', await asks());
    await discard();
    check('until it is discarded', !await asks(), await state());
    check('The row goes with the draft, without a refresh', await row(held.id).count() === 0 && await row(otherHeld.id).count() === 1 && (await state()).status === '1 result', await p.locator('#records-list').innerText());
    await button('Refresh').click(); await idle();
    check('and does not come back', await row(held.id).count() === 0 && await row(otherHeld.id).count() === 1, await p.locator('#records-list').innerText());
  } finally { await p.close(); }
}));

await section('The row of a draft goes when the draft is saved (N109)', () => withRecordService(async f => {
  const { held, otherHeld } = f, { p, button, open, idle, row, type, show } = await drafting();
  const release = Promise.withResolvers<void>();
  try {
    // second-brain has the note, but its list does not give it.
    await p.route(url => url.pathname.endsWith('/api/brain/find') && url.searchParams.get('tag') === 'note', async route => {
      const response = await route.fetch(), body = await response.json();
      await route.fulfill({ response, json: { found: body.found.filter((x: { id: string }) => x.id !== held.id) } });
    });
    await open({ kind: 'held-notes' }); await row(otherHeld.id).waitFor();
    await show(held.id); await type('Saved. ');
    await button('Refresh').click(); await idle();
    check('A draft has a row when the list does not give its note', await row(held.id).count() === 1);
    await button('Save held note').click();
    await p.locator('.held-note-status').getByText('Held note saved.', { exact: true }).waitFor();
    check('The row goes once the draft is saved', await row(held.id).count() === 0 && await row(otherHeld.id).count() === 1, await p.locator('#records-list').innerText());

    await type('Saved later. ');
    await button('Refresh').click(); await idle();
    await p.route('**/api/brain/save', async route => { const response = await route.fetch(); await release.promise; await route.fulfill({ response }); }, { times: 1 });
    await button('Save held note').click();
    await show(otherHeld.id);
    check('It stays while the save is under way', await row(held.id).count() === 1);
    release.resolve();
    check('and goes when the save ends behind another note', !!await until(async () => await row(held.id).count() === 0, 3000), await p.locator('#records-list').innerText());
  } finally { release.resolve(); await p.close(); }
}));

await section('A draft whose latest revision is not known can be discarded (N109)', () => withRecordService(async f => {
  const { held } = f, { p, button, asks, type, discard, show } = await drafting();
  try {
    // second-brain refuses a save over a newer revision, and the note is deleted before it can be read again.
    await show(held.id); await type('Mine. ');
    f.edit(held.id, { text: 'Theirs.' });
    await p.route('**/api/brain/save', async route => { const response = await route.fetch(); f.forget(held.id); await route.fulfill({ response }); }, { times: 1 });
    await button('Save held note').click();
    await p.locator('.held-note-status').getByText('second-brain did not confirm the latest revision', { exact: false }).waitFor();
    check('A draft whose latest revision is not known cannot be saved', await button('Save held note').isDisabled());
    check('but can be discarded', await button('Discard draft').isEnabled());
    if (await button('Discard draft').isEnabled()) { await discard(); check('and then holds back nothing', !await asks()); }
  } finally { await p.close(); }
}));

await section('A save that ends late does not bring a deleted note back (N109)', () => withRecordService(async f => {
  const { held } = f, { p, button, message, type, show } = await drafting();
  const stored = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  try {
    await show(held.id); await type('Saved, then deleted. ');
    await p.route('**/api/brain/save', async route => { const response = await route.fetch(); stored.resolve(); await release.promise; await route.fulfill({ response }); }, { times: 1 });
    await button('Save held note').click(); await stored.promise;
    f.forget(held.id);
    await button('Refresh').click();
    await message.waitFor();
    release.resolve();
    await p.locator('.held-note-status').getByText('Held note saved.', { exact: true }).waitFor();
    check('The page still says that the note is gone', await message.isVisible(), await p.locator('#records-detail').innerText());
  } finally { release.resolve(); await p.close(); }
}));
