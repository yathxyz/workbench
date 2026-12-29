import type { Request } from 'playwright-core';
import { ORIGIN, newDaemonPage } from '../daemon.mts';
import { withRecordService } from '../record-service.mts';
import { check, section } from '../shared.mts';

await section('Workbench held note drafts, strict saves and conflicts', () => withRecordService(async f => {
  const p = await newDaemonPage({ isolated: true });
  const { held, otherHeld } = f;
  const saveURL = ORIGIN + '/api/brain/save', saves = (id: string) => (r: Request) => r.url() === saveURL && r.postDataJSON().ref === id;
  const answered = (id: string) => p.waitForResponse(r => saves(id)(r.request()));
  /* How often second-brain took a save of one of them from Workbench. */
  const taken = () => [held, otherHeld].flatMap(note => [note, ...note.versions]).filter(note => note.changed_by === 'owner').length;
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
    // Keep second-brain configured, but give Workbench only the package's local command runtime.
    await p.route('**/api/info', async route => {
      const response = await route.fetch();
      await route.fulfill({ response, json: { ...await response.json(), edit: false } });
    });
    await p.goto(ORIGIN + '/');
    await p.waitForFunction(() => window.__canvas?.BOOTED);
    await open(held.id);
    const literal = '<img data-held-literal src="/do-not-open-held-note">\n(display "never evaluate held text")\n';
    const draftA = held.body.text + literal, draftB = otherHeld.body.text + 'Draft unique to the second note.\n';
    check('Held note body opens in a local Edwin frame with no file editing connection',
      await body() === held.body.text && await save.isDisabled() && editSockets.length === 0);
    await append(literal); await waitBody(draftA);
    const retired = await frame.evaluateHandle(root => window.Ed.E.frames.find(frame => frame.root === root)!.buffer);
    await open(otherHeld.id);
    check('A second held note starts with its own body, not the previous draft', await body() === otherHeld.body.text);
    check('Retargeting retires the edited Edwin buffer after parking its draft',
      await retired.evaluate(b => !window.Ed.E.buffers.includes(b)));
    await retired.dispose();
    await append('Draft unique to the second note.\n'); await waitBody(draftB);
    await open(held.id);
    const [refresh] = await Promise.all([
      p.waitForResponse(r => r.url().startsWith(`${ORIGIN}/api/brain/show/${held.id}?`)),
      p.getByRole('button', { name: 'Refresh', exact: true }).click(),
    ]);
    await refresh.finished();
    check('Retarget and refresh recover the original draft without saving or interpreting its text',
      await body() === draftA && !await editor.locator('[data-held-literal]').count() && !f.saves.length &&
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
    f.edit(held.id, { text: remote });
    const [stale] = await Promise.all([answered(held.id), save.click()]);
    await conflict.waitFor({ state: 'visible' });
    check('A stale save shows both the unchanged draft and the current server body, with no overwrite',
      stale.status() === 409 && held.body.text === remote && await body() === draftA &&
      await conflict.locator('pre').textContent() === remote && await save.isDisabled() && taken() === 0);
    await conflict.getByRole('button', { name: 'Keep draft on latest revision' }).click();
    const latest = held.change;
    check('Keeping a draft on the latest revision does not write until Save is requested',
      !await conflict.isVisible() && await save.isEnabled() && held.body.text === remote && f.saves.length === 1);

    // A native buffer switch within the same frame must not make its C-x C-s
    // save either the unrelated buffer or the draft underneath it.
    await input.focus();
    await p.evaluate(() => {
      const local = window.L.call('get-buffer-create', [' *unrelated 8160*']) as EdwinBuffer;
      local.text = 'Not the held note';
      window.L.call('switch-to-buffer', [local]);
    });
    await p.keyboard.press('Control+x'); await p.keyboard.press('Control+s');
    await p.waitForFunction(() => !window.Ed.E.pendingKeys);
    check('C-x C-s in a displaced held frame does not save the selected buffer or the parked draft',
      requests.filter(r => r === 'POST /api/brain/save').length === 1 &&
      !((await frame.locator('.ed-echo').textContent()) ?? '').includes('File to save in'));
    await open(otherHeld.id); await open(held.id);
    check('Editor recovers the held draft after an ordinary native buffer switch', await body() === draftA);
    await input.focus();
    const [saved] = await Promise.all([answered(held.id), (async () => {
      await p.keyboard.press('Control+x'); await p.keyboard.press('Control+s');
    })()]);
    await status.filter({ hasText: /^Held note saved\.$/ }).waitFor();
    check('Frame-local C-x C-s saves just the literal draft text on top of the version that was read',
      saved.ok() && held.body.text === draftA && taken() === 1 && await save.isDisabled() && saved.request().postData() === JSON.stringify({ ref: held.id, base: latest, set: { text: draftA } }), saved.request().postData());

    await open(otherHeld.id); await waitBody(draftB);
    f.setAvailable(false);
    const [failed] = await Promise.all([answered(otherHeld.id), save.click()]);
    await status.filter({ hasText: /^Held note could not be saved\. Your draft was kept\.$/ }).waitFor();
    check('Unavailable writes leave the second draft intact and the other saved note unchanged',
      !failed.ok() && await body() === draftB && otherHeld.body.text !== draftB && held.body.text === draftA);
    f.setAvailable(true);
    f.refusing.request = (method: string) => method === 'POST' ? 'this looks like a key or a token; nothing was saved' : undefined;
    await Promise.all([answered(otherHeld.id), save.click()]);
    await status.filter({ hasText: /^Held note could not be saved: this looks like a key or a token; nothing was saved\. Your draft was kept\.$/ }).waitFor();
    check('A save that second-brain refuses shows its reason and keeps the draft', await body() === draftB && await save.isEnabled());
    f.refusing.request = undefined;
    const delivered = Promise.withResolvers<void>();
    await p.route(saveURL, async route => {
      try {
        const response = await route.fetch(); // Commit before the reply reaches the browser.
        delivered.resolve();
        await release.promise;
        await route.fulfill({ response });
      } catch (error) { delivered.reject(error); throw error; }
    });
    const late = answered(otherHeld.id);
    await Promise.all([p.waitForRequest(saves(otherHeld.id)), save.click()]);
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
      await status.textContent() === 'Unsaved draft' && otherHeld.body.text === draftB && taken() === 2);
    await open(otherHeld.id);
    await status.filter({ hasText: /^(Held note saved\.)?$/ }).waitFor({ state: 'attached' });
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
      await save.isDisabled() && held.body.text === draftA && taken() === 2);

    const theirs = 'Another wrote this right after.\n', gate = Promise.withResolvers<void>();
    await p.unroute(saveURL);
    await p.route(saveURL, async route => {
      const response = await route.fetch();
      f.edit(held.id, { text: theirs });
      await gate.promise; await route.fulfill({ response });
    }, { times: 1 });
    await append('Saved. '); await waitBody(draftA + 'Saved. ');
    const reply = answered(held.id);
    await Promise.all([p.waitForRequest(saves(held.id)), save.click()]);
    await append('Typed later. '); await waitBody(draftA + 'Saved. Typed later. ');
    gate.resolve(); await (await reply).finished();
    await conflict.waitFor({ state: 'visible' });
    check('What is typed while a save is under way does not go over what another wrote right after it',
      await body() === draftA + 'Saved. Typed later. ' && await conflict.locator('pre').textContent() === theirs && await save.isDisabled() && held.body.text === theirs);
  } finally { release.resolve(); await p.close(); }
}));
