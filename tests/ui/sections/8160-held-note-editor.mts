import { ORIGIN, newDaemonPage } from '../daemon.mts';
import { withRecordService } from '../record-service.mts';
import { check, section } from '../shared.mts';

await section('Workbench held note drafts, strict saves and conflicts', () => withRecordService(async f => {
  const p = await newDaemonPage({ isolated: true });
  p.setDefaultTimeout(5000);
  const { held, otherHeld } = f;
  const heldPath = (id: string) => `${ORIGIN}/api/brain/held-notes/${id}`;
  const patch = (id: string) => p.waitForResponse(r => r.url() === heldPath(id) && r.request().method() === 'PATCH');
  const detail = p.locator('#records-detail');
  const editor = detail.locator('.held-note-editor');
  const frame = editor.locator('.held-note-frame .edwin-frame');
  const input = frame.getByRole('textbox', { name: 'Held note body' });
  const save = editor.getByRole('button', { name: 'Save held note', exact: true });
  const status = editor.locator('.held-note-status');
  const conflict = editor.locator('.held-note-conflict');
  const open = async (id: string) => {
    await p.evaluate(id => window.__canvas.openView('records', { kind: 'held-note', id }), id);
    await frame.waitFor({ state: 'visible' });
  };
  const body = () => frame.evaluate(root => window.Ed.E.frames.find(frame => frame.root === root)!.buffer.text);
  const waitBody = (text: string) => p.waitForFunction(text => {
    return window.Ed.E.frames.some(frame => frame.root.matches('.held-note-frame .edwin-frame') && frame.buffer.text === text);
  }, text);
  async function append(text: string) {
    await input.focus();
    await frame.evaluate(root => {
      const frame = window.Ed.E.frames.find(frame => frame.root === root)!;
      frame.setPoint(frame.buffer.rope.length);
    });
    await input.evaluate((box, text) => {
      const clipboardData = new DataTransfer(); clipboardData.setData('text/plain', text);
      box.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
    }, text);
  }
  const release = Promise.withResolvers<void>();
  const requests: string[] = [], editSockets: string[] = [];
  p.on('request', r => requests.push(r.method() + ' ' + new URL(r.url()).pathname));
  p.on('websocket', ws => { if (new URL(ws.url()).pathname.endsWith('/edit')) editSockets.push(ws.url()); });
  try {
    // Keep Brain configured, but give Workbench only the package's local command runtime.
    await p.route('**/api/info', async route => {
      const response = await route.fetch();
      await route.fulfill({ response, json: { ...await response.json(), edit: false } });
    });
    await p.goto(ORIGIN + '/');
    await p.waitForFunction(() => window.__canvas?.BOOTED);
    await open(held.id);
    const literal = '<img data-held-literal src="/do-not-open-held-note">\n(display "never evaluate held text")\n';
    const draftA = held.body + literal, draftB = otherHeld.body + 'Draft unique to the second note.\n';
    check('Held note body opens in a local Edwin frame with no file editing connection',
      await body() === held.body && await save.isDisabled() && editSockets.length === 0);
    await append(literal); await waitBody(draftA);
    const retired = await frame.evaluateHandle(root => window.Ed.E.frames.find(frame => frame.root === root)!.buffer);
    await open(otherHeld.id);
    check('A second held note starts with its own body, not the previous draft', await body() === otherHeld.body);
    check('Retargeting retires the edited Edwin buffer after parking its draft',
      await retired.evaluate(b => !window.Ed.E.buffers.includes(b)));
    await retired.dispose();
    await append('Draft unique to the second note.\n'); await waitBody(draftB);
    await open(held.id);
    const [refresh] = await Promise.all([
      p.waitForResponse(r => r.url() === `${ORIGIN}/api/brain/records/${held.id}` && r.request().method() === 'GET'),
      p.getByRole('button', { name: 'Refresh', exact: true }).click(),
    ]);
    await refresh.finished();
    check('Retarget and refresh recover the original draft without saving or interpreting its text',
      await body() === draftA && !await editor.locator('[data-held-literal]').count() && !f.noteWrites.length &&
      !requests.some(r => r.endsWith('/do-not-open-held-note')));
    await input.focus();
    const refused = await p.evaluate(async () => {
      const refuses = async (command: string, args: string[], message: string) => {
        try { await window.L.call(command, args); }
        catch (error) { return error instanceof Error && error.message.includes(message); }
        return false;
      };
      return await refuses('eval-last-sexp', [], 'plain text') &&
        await refuses('save-buffer', [], 'does not visit a file') &&
        await refuses('write-file', ['held-note-editor-probe.txt'], 'does not visit a file');
    });
    check('Native eval and file-write commands cannot execute or export the held buffer', refused);

    const remote = 'The server edited this independently.\n';
    f.externalNote(held.id, remote);
    const [stale] = await Promise.all([patch(held.id), save.click()]);
    await conflict.waitFor({ state: 'visible' });
    check('A stale save shows both the unchanged draft and the current server body, with no overwrite',
      stale.status() === 409 && held.body === remote && await body() === draftA &&
      await conflict.locator('pre').textContent() === remote && await save.isDisabled() && f.noteWrites.length === 0);
    await conflict.getByRole('button', { name: 'Keep draft on latest revision' }).click();
    const latestRevision = held.revision;
    check('Keeping a draft on the latest revision does not write until Save is requested',
      !await conflict.isVisible() && await save.isEnabled() && held.body === remote && f.noteWrites.length === 0);

    // A native buffer switch within the same frame must not make its C-x C-s
    // save either the unrelated buffer or the draft underneath it.
    await input.focus();
    const patchesBeforeSwitch = requests.filter(r => r.startsWith('PATCH /api/brain/held-notes/')).length;
    await p.evaluate(() => {
      const local = window.L.call('get-buffer-create', [' *unrelated 8160*']) as EdwinBuffer;
      local.text = 'Not the held note';
      window.L.call('switch-to-buffer', [local]);
    });
    await p.keyboard.press('Control+x'); await p.keyboard.press('Control+s');
    await p.waitForFunction(() => !window.Ed.E.pendingKeys);
    check('C-x C-s in a displaced held frame does not save the selected buffer or the parked draft',
      !f.noteWrites.length && requests.filter(r => r.startsWith('PATCH /api/brain/held-notes/')).length === patchesBeforeSwitch &&
      !((await frame.locator('.ed-echo').textContent()) ?? '').includes('File to save in'));
    await open(otherHeld.id); await open(held.id);
    check('Editor recovers the held draft after an ordinary native buffer switch', await body() === draftA);
    await input.focus();
    const [saved] = await Promise.all([patch(held.id), (async () => {
      await p.keyboard.press('Control+x'); await p.keyboard.press('Control+s');
    })()]);
    await status.filter({ hasText: /^Held note saved\.$/ }).waitFor();
    const payload = saved.request().postDataJSON();
    check('Frame-local C-x C-s saves just the literal draft body against its confirmed revision',
      saved.ok() && held.body === draftA && f.noteWrites.length === 1 && f.noteWrites[0]?.id === held.id &&
      Object.keys(payload).length === 2 && payload.body === draftA && payload.expect_revision === latestRevision && await save.isDisabled());

    await open(otherHeld.id); await waitBody(draftB);
    f.setNoteWritesAvailable(false);
    const [failed] = await Promise.all([patch(otherHeld.id), save.click()]);
    await status.filter({ hasText: /^Held note could not be saved\. Your draft was kept\.$/ }).waitFor();
    check('Unavailable writes leave the second draft intact and the other saved note unchanged',
      !failed.ok() && await body() === draftB && otherHeld.body !== draftB && held.body === draftA);
    f.setNoteWritesAvailable(true);
    const delivered = Promise.withResolvers<void>();
    await p.route(heldPath(otherHeld.id), async route => {
      try {
        const response = await route.fetch({ timeout: 5000 }); // Commit before the reply reaches the browser.
        delivered.resolve();
        await release.promise;
        await route.fulfill({ response });
      } catch (error) { delivered.reject(error); throw error; }
    });
    const late = patch(otherHeld.id);
    await Promise.all([p.waitForRequest(r => r.url() === heldPath(otherHeld.id) && r.method() === 'PATCH'), save.click()]);
    await delivered.promise;
    await open(held.id);
    const laterA = draftA + 'Draft after another note starts saving.\n';
    await append('Draft after another note starts saving.\n'); await waitBody(laterA);
    await p.evaluate(() => window.__canvas.openView('canvas'));
    await frame.waitFor({ state: 'hidden' });
    await open(held.id); await waitBody(laterA);
    release.resolve(); await (await late).finished();
    check('A save reply delivered after retarget and hide never replaces the visible selection or draft',
      await detail.getAttribute('data-record-id') === held.id && await body() === laterA &&
      await status.textContent() === 'Unsaved draft' && otherHeld.body === draftB &&
      f.noteWrites.filter(write => write.id === otherHeld.id).length === 2);
    await open(otherHeld.id);
    check('After retargeting back, the second note reconciles with the committed body and is clean',
      await body() === draftB && await save.isDisabled() && !await conflict.isVisible());

    await open(held.id); await waitBody(laterA);
    const discard = editor.getByRole('button', { name: 'Discard draft', exact: true });
    const confirm = p.getByRole('dialog', { name: 'Discard held note draft?' });
    await discard.click();
    await confirm.getByRole('button', { name: 'Cancel' }).click();
    check('Cancelling discard keeps the newer local draft', await body() === laterA);
    await discard.click();
    await confirm.getByRole('button', { name: 'Discard draft' }).click();
    await waitBody(draftA);
    check('Confirmed discard restores the saved body without issuing another write',
      await save.isDisabled() && held.body === draftA && f.noteWrites.length === 3);
  } finally { release.resolve(); await p.close(); }
}));
