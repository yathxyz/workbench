import type { Page } from 'playwright-core';
import { ORIGIN, newDaemonPage, tidied } from '../daemon.mts';
import { withRecordService } from '../record-service.mts';
import { check, section, sleep, until } from '../shared.mts';

const open = (p: Page, view: string) => p.evaluate(view => window.__canvas.openView(view), view);
const editor = (p: Page) => p.locator('#tk-brain-editor');
const field = (p: Page, name: string) => editor(p).getByLabel(name, { exact: true });
const save = (p: Page) => editor(p).getByRole('button', { name: 'Save', exact: true }).click();
const newTask = (p: Page) => p.getByRole('button', { name: 'New…', exact: true }).click();
const online = (p: Page) => p.locator('#tk-brain .tk-card').first().waitFor();
/* What the form shows once Tasks is back, null without a form. */
const form = async (p: Page) => await editor(p).isVisible() ? { title: await field(p, 'Title').inputValue(), body: await field(p, 'Body').inputValue() } : null;

await section('A task form keeps its text through a change of the view (N103)', () => withRecordService(async f => {
  const p = await newDaemonPage({ isolated: true });
  const cards: string[] = [];
  try {
    await p.goto(ORIGIN + '/');
    await p.waitForFunction(() => window.__canvas?.BOOTED);
    for (const name of ['First stop', 'Second stop']) {
      cards.push(await p.evaluate(name => window.__canvas.addNode({ kind: 'frame', name, x: 6000, y: 6000, w: 300, h: 200, in: null }).id, name));
    }
    await open(p, 'tasks'); await online(p);
    await newTask(p);
    await field(p, 'Title').fill('Order the gravel'); await field(p, 'Body').fill('Two tonnes,\nby Friday.');
    await open(p, 'canvas');
    check('The form does not stay over another view', !await editor(p).isVisible());
    await open(p, 'tasks');
    const back = await form(p);
    check('A new task\'s form is there again with its text', back?.title === 'Order the gravel' && back.body === 'Two tonnes,\nby Friday.', back);
    if (back) await p.keyboard.press('Escape');

    // The browser's Back, to an entry that names a card.
    await open(p, 'canvas');
    for (const id of cards) await p.evaluate(id => { const C = window.__canvas; C.goAddr(C.addrOf(C.S.nodes[id])); }, id);
    await open(p, 'tasks'); await online(p);
    await newTask(p);
    await field(p, 'Title').fill('Typed before Back');
    await p.goBack();
    check('The browser\'s Back leaves Tasks for the card', await until(() => p.evaluate(() => document.body.dataset.view === 'canvas')));
    await open(p, 'tasks');
    const afterBack = await form(p);
    check('The form is there again after the browser\'s Back', afterBack?.title === 'Typed before Back', afterBack);
    if (afterBack) await p.keyboard.press('Escape');

    // An agent opens another view while the owner edits a stored task.
    await p.locator(`#tk-brain .tk-card[data-task-id="${f.next.id}"]`).click(); await p.keyboard.press('e');
    await field(p, 'Body').fill('The owner was here.');
    const revision = f.next.revision;
    await p.evaluate(() => window.__canvas.AGENT_TOOLS.find((t: AgentTool) => t.name === 'open_view').run({ view: 'canvas' }));
    await open(p, 'tasks');
    const edited = await form(p);
    check('The form of a stored task is there again after an agent opened another view', edited?.body === 'The owner was here.' && edited.title === f.next.title, edited);
    if (edited) {
      await online(p);
      await save(p); await editor(p).waitFor({ state: 'hidden' });
      check('and saves against the revision that was edited', f.writes.at(-1)?.body.expect_revision === revision && f.tasks.get(f.next.id)?.body === 'The owner was here.', f.writes.at(-1));
    }

    await newTask(p);
    await open(p, 'canvas'); await open(p, 'tasks');
    check('A form without any text is not brought back', !await editor(p).isVisible());

    await newTask(p); await field(p, 'Title').fill('Given up');
    await p.keyboard.press('Escape'); await editor(p).waitFor({ state: 'hidden' });
    await open(p, 'canvas'); await open(p, 'tasks');
    check('A form the owner closed stays closed', !await editor(p).isVisible());

    // The view changes while the save is under way.
    for (const refused of [false, true]) {
      const release = Promise.withResolvers<void>(), url = ORIGIN + '/api/brain/tasks';
      await p.route(url, async route => { await release.promise; await route.continue(); });
      try {
        await newTask(p);
        await field(p, 'Title').fill(refused ? 'Refused while away' : 'Saved while away');
        if (refused) await field(p, 'Scheduled').fill('not a date');
        const sent = p.waitForRequest(r => r.url() === url && r.method() === 'POST');
        const answered = p.waitForResponse(r => r.url() === url && r.request().method() === 'POST');
        await save(p); await sent;
        await open(p, 'canvas');
        release.resolve(); await (await answered).finished();
        await sleep(300);
        await open(p, 'tasks');
        const kept = await form(p);
        if (refused) {
          check('A save refused while away leaves the form with its text and the reason', kept?.title === 'Refused while away' &&
            await editor(p).locator('.tk-form-message').textContent() === 'invalid task date' && await editor(p).locator('form:not([inert])').count() === 1, kept);
          if (kept) await p.keyboard.press('Escape');
        } else check('A form saved while away is not brought back', !kept, kept);
      } finally { release.resolve(); await p.unroute(url); }
    }
  } finally {
    await p.evaluate(async cards => { await window.__canvas.openView('canvas'); for (const id of cards) window.__canvas.removeNode(id); }, cards);
    await tidied(p); await p.close();
  }
}));

await section('Quick capture keeps its line when another task is saved (N104)', () => withRecordService(async () => {
  const p = await newDaemonPage({ isolated: true });
  const quick = p.locator('#tk-brain-quick');
  try {
    await p.goto(ORIGIN + '/');
    await p.waitForFunction(() => window.__canvas?.BOOTED);
    await open(p, 'tasks'); await online(p);
    await quick.fill('Half a thought');
    await newTask(p);
    await field(p, 'Title').fill('Another task');
    await save(p); await editor(p).waitFor({ state: 'hidden' });
    check('Saving the New… form leaves the line in quick capture', await quick.inputValue() === 'Half a thought', await quick.inputValue());

    await quick.fill('Doubtful date -- due:someday'); await quick.press('Enter');
    await editor(p).waitFor();
    await save(p); await editor(p).waitFor({ state: 'hidden' });
    check('Saving the form that quick capture opened clears its line', await quick.inputValue() === '', await quick.inputValue());
  } finally { await p.close(); }
}));
