import { ORIGIN, newDaemonPage } from '../daemon.mts';
import { withRecordService } from '../record-service.mts';
import { check, section } from '../shared.mts';

await section('A held note\'s own save is no conflict with itself (N108)', () => withRecordService(async f => {
  const p = await newDaemonPage({ isolated: true });
  const { held, otherHeld } = f, path = `${ORIGIN}/api/brain/held-notes/${held.id}`;
  const frame = p.locator('.held-note-frame .edwin-frame'), input = frame.locator('.ed-input');
  const save = p.getByRole('button', { name: 'Save held note', exact: true });
  const conflict = p.locator('.held-note-conflict'), status = p.locator('.held-note-status');
  const open = async (id: string) => {
    await p.evaluate(id => window.__canvas.openView('records', { kind: 'held-note', id }), id);
    await frame.waitFor();
  };
  const body = () => frame.evaluate(root => window.Ed.E.frames.find(x => x.root === root)!.buffer.text);
  const append = async (text: string) => {
    await frame.evaluate(root => { const x = window.Ed.E.frames.find(x => x.root === root)!; x.focus(); x.setPoint(x.buffer.rope.length); });
    await input.evaluate((box, text) => {
      const clipboardData = new DataTransfer(); clipboardData.setData('text/plain', text);
      box.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
    }, text);
    await p.waitForFunction(text => window.Ed.E.frames.some(x => x.root.matches('.held-note-frame .edwin-frame') && x.buffer.text.endsWith(text)), text);
  };
  /* Saves, and holds back Brain's answer until it is asked for; Brain has the text by then. */
  async function saving() {
    const stored = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    await p.route(path, async route => {
      const response = await route.fetch(); stored.resolve();
      await release.promise; await route.fulfill({ response });
    }, { times: 1 });
    const answered = p.waitForResponse(r => r.url() === path && r.request().method() === 'PATCH');
    answered.catch(() => {}); // A Save that cannot be pressed fails below, and not twice.
    await save.click(); await stored.promise;
    return async () => { release.resolve(); await (await answered).finished(); };
  }
  try {
    await p.goto(ORIGIN + '/');
    await p.waitForFunction(() => window.__canvas?.BOOTED);
    await open(held.id);
    await append('First line.\n');
    let answer = await saving();
    const reread = p.waitForResponse(r => r.url() === `${ORIGIN}/api/brain/records/${held.id}`);
    await p.getByRole('button', { name: 'Refresh', exact: true }).click();
    await (await reread).finished();
    await p.locator('.records-split:not([aria-busy])').waitFor();
    check('A refresh while the save is under way shows no conflict', !await conflict.isVisible(), await status.textContent());
    await answer();
    await status.getByText('Held note saved.', { exact: true }).waitFor();
    check('and the note is saved', held.body.endsWith('First line.\n') && !await conflict.isVisible() && await save.isDisabled());

    // Typed on after Save, and gone to another note before the answer came.
    await append('Second line.\n');
    answer = await saving();
    await append('Third line.\n');
    await open(otherHeld.id);
    await answer();
    await open(held.id);
    check('The words typed after Save are still there', (await body()).endsWith('Second line.\nThird line.\n'), await body());
    check('The save that ended while away is no conflict', !await conflict.isVisible() && await save.isEnabled(), await status.textContent());
    if (await save.isEnabled()) {
      await save.click(); await status.getByText('Held note saved.', { exact: true }).waitFor();
      check('and the rest saves on top of it', held.body.endsWith('Second line.\nThird line.\n'), held.body);
    }

    // Back at the note before the answer comes.
    await append('Fourth line.\n');
    answer = await saving();
    await append('Fifth line.\n');
    await open(otherHeld.id); await open(held.id);
    check('Coming back before the answer shows no conflict either', !await conflict.isVisible() && await save.isDisabled(), await status.textContent());
    await answer();
    await p.waitForFunction(() => !document.querySelector<HTMLButtonElement>('.held-note-actions button')!.disabled).catch(() => {});
    check('and the answer lets the rest be saved', !await conflict.isVisible() && await save.isEnabled() && (await body()).endsWith('Fifth line.\n'), await status.textContent());

    // What somebody else wrote is a conflict as before.
    f.externalNote(held.id, 'Written elsewhere.\n');
    await p.getByRole('button', { name: 'Refresh', exact: true }).click();
    await conflict.waitFor();
    check('A change made elsewhere is still a conflict', await conflict.locator('pre').textContent() === 'Written elsewhere.\n' && (await body()).endsWith('Fifth line.\n'));
  } finally { await p.close(); }
}));
