import type { BrowserContext, Page } from 'playwright-core';
import { ORIGIN, newDaemonContext } from '../daemon.mts';
import { withRecordService } from '../record-service.mts';
import { check, section, sleep, watchErrors } from '../shared.mts';

const open = (p: Page, view: string, target?: Record<string, string>) => p.evaluate(([view, target]) => window.__canvas.openView(view, target), [view, target] as const);
/* Closes the tab as its owner would: what the browser asks, or 'closed'. */
async function closeTab(p: Page): Promise<string> {
  const outcome = Promise.race([
    p.waitForEvent('dialog', { timeout: 0 }).then(async d => { const type = d.type(); await d.dismiss(); return type; }),
    p.waitForEvent('close', { timeout: 0 }).then(() => 'closed'),
  ]);
  await p.close({ runBeforeUnload: true });
  return outcome;
}
/* A page of a context made here: Playwright closes one that owns its context without asking. */
async function booted(context: BrowserContext): Promise<Page> {
  const p = await context.newPage();
  watchErrors(p);
  await p.goto(ORIGIN + '/');
  await p.waitForFunction(() => window.__canvas?.BOOTED && window.__perf?.frame?.online);
  return p;
}
async function openNote(p: Page, id: string) {
  await open(p, 'records', { kind: 'held-note', id });
  await p.locator('.held-note-frame .edwin-frame').waitFor();
  await p.locator('.held-note-frame .ed-input').click({ force: true }); // The browser asks only on a page that was used.
}
const type = (p: Page, text: string) => p.locator('.held-note-frame .ed-input').evaluate((box, text) => {
  const clipboardData = new DataTransfer(); clipboardData.setData('text/plain', text);
  box.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
}, text);

await section('The browser asks before a held note\'s draft or a task form is lost (N105)', () => withRecordService(async f => {
  const context = await newDaemonContext();
  try {
    const p = await booted(context);
    await openNote(p, f.held.id);
    await type(p, 'Draft words. ');
    await p.locator('.held-note-status').getByText('Unsaved draft', { exact: true }).waitFor();
    await open(p, 'records', { kind: 'brain', id: f.record.id });
    check('Closing the tab asks while a note left behind has a draft', await closeTab(p) === 'beforeunload');

    if (!p.isClosed()) {
      await openNote(p, f.held.id);
      const note: string = f.held.body.text;
      check('The draft is still there after the question', await p.evaluate(() => window.Ed.E.frames.find(x => x.root.matches('.held-note-frame .edwin-frame'))?.buffer.text) !== note);
      // Edwind began a new image: the page has to load again, and waits for the draft.
      await p.evaluate(() => { (window as { stillHere?: boolean }).stillHere = true; (window.Ed.sync as unknown as { emit(ev: string, o: unknown): void }).emit('epoch', { epoch: 'new', was: 'old' }); });
      await sleep(2500);
      const here = () => p.evaluate(() => (window as { stillHere?: boolean }).stillHere === true).catch(() => false);
      check('The page does not load itself again over a draft', await here());
      if (await here()) {
        await p.getByRole('button', { name: 'Save held note', exact: true }).click();
        await p.waitForFunction(() => !(window as { stillHere?: boolean }).stillHere);
        check('and does so once the draft is saved', f.held.body.text.includes('Draft words. '));
      }
    }

    const q = await booted(context);
    await openNote(q, f.otherHeld.id);
    await open(q, 'tasks');
    await q.getByRole('button', { name: 'New…', exact: true }).click();
    await q.locator('#tk-brain-editor').waitFor();
    check('Closing the tab asks nothing while an untouched form is open', await closeTab(q) === 'closed');

    const r = await booted(context);
    await open(r, 'tasks');
    await r.getByRole('button', { name: 'New…', exact: true }).click();
    await r.locator('#tk-brain-editor').getByLabel('Title', { exact: true }).pressSequentially('Not saved yet');
    check('Closing the tab asks while a task form has text', await closeTab(r) === 'beforeunload');
    if (!r.isClosed()) {
      await open(r, 'canvas');
      check('also from another view', await closeTab(r) === 'beforeunload');
      await open(r, 'tasks');
      await r.locator('#tk-brain-editor').waitFor();
      await r.keyboard.press('Escape');
      await r.locator('#tk-brain-editor').waitFor({ state: 'hidden' });
      const after = await closeTab(r);
      check('and no more once the form is closed', after === 'closed', after);
    }
  } finally { await context.close(); }
}));
