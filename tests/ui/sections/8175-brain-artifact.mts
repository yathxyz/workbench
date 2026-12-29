import fs from 'node:fs';
import path from 'node:path';
import type { Page } from 'playwright-core';
import { TASK_LIST } from '../brain.mts';
import { dpage, tidied } from '../daemon.mts';
import { withRecordService } from '../record-service.mts';
import { artifactContent, artifactFrame, check, section, TMP, until } from '../shared.mts';

const JOURNAL = /\/api\/brain\/find\?has=journal&/;
const PAGE = '<meta name="wb-capabilities" content="brain"><p class="day">Daily page</p>';

await section('An artifact reads the agenda, journal and due cards only as declared and granted', async () => {
  const made: string[] = [];
  const file = path.join(TMP, 'daily-page.html');
  fs.writeFileSync(file, PAGE);
  const frameOf = async (p: Page, id: string) => {
    const frame = p.locator(`.node[data-id="${id}"] .art-frame`);
    await artifactContent(frame).locator('.day').waitFor({ state: 'attached' });
    return artifactFrame(frame);
  };
  const create = async (p: Page, name: string, html: string, capabilities?: Record<string, object>) => {
    const id = await p.evaluate(async ([name, html, caps]) =>
      (await window.__canvas.newArtifact(name, html, caps)).id as string, [name, html, capabilities] as const);
    made.push(id); return id;
  };
  const remove = async (p: Page) => {
    await p.evaluate(ids => { for (const id of ids) window.__canvas.removeNode(id); }, made.splice(0));
    await tidied(p);
  };
  await withRecordService(async f => {
    const p = await dpage(true, { isolated: true });
    const reads = () => f.log.filter(r => r.query.get('has') === 'journal' || r.path === '/v1/due' || TASK_LIST.test(`${r.path}?${r.query}`)).length;
    try {
      await p.evaluate(async path => { await window.__canvas.AGENT_TOOLS.find((t: AgentTool) => t.name === 'artifact_from_file').run({ path }); }, file);
      const id = await p.evaluate(file => Object.values<BoardNode>(window.__canvas.S.nodes).find(n => n.kind === 'artifact' && n.file === file)!.id, file);
      made.push(id);
      const page = await frameOf(p, id);
      check('A page made from a file declares exactly the capabilities its tag names',
        JSON.stringify(await p.evaluate(id => window.__canvas.S.nodes[id].capabilities, id)) === '{"brain":{}}' &&
        await page.evaluate(async () => await wb.use('db') === null));
      check('The brain capability has three read methods and nothing else',
        await page.evaluate(async () => Object.keys(await wb.use('brain')).sort().join()) === 'agenda,due,journal');

      const agenda = () => page.evaluate(async from => {
        try { return (await (await wb.use('brain')).agenda({ from, days: 2 })).dated[from][0].title as string; } catch (e) { return e.code as string; }
      }, f.today);
      const asked = agenda();
      await p.locator('#grant-review:enabled').waitFor();
      check('Nothing is read from second-brain while the owner has not decided', reads() === 0);
      await p.click('#grant-review');
      check('The request says that the page reads the agenda, journal and due flashcards',
        /read your agenda, journal and due flashcards/.test(await p.locator('#grant-action').textContent() ?? ''));
      await p.click('#grant-deny');
      check('Without the grant the page gets nothing', await asked === 'not_granted' && await agenda() === 'not_granted' && reads() === 0);

      const manage = async (button: string) => {
        await p.evaluate(id => { const C = window.__canvas; C.jumpNode(C.S.nodes[id], 1); }, id);
        await p.locator(`.node[data-id="${id}"] button[title="Permissions: what this page may use"]`).click();
        await p.getByRole('dialog', { name: 'Artifact permissions', exact: true }).getByRole('button', { name: button, exact: true }).click();
      };
      await manage('Allow brain');
      const day = await page.evaluate(async date => {
        const brain = await wb.use('brain');
        return { journal: await brain.journal({ date }), range: await brain.journal({ date, to: date }), due: await brain.due(), one: await brain.due({ limit: 1 }) };
      }, f.today);
      check('With the grant the page gets the agenda, the journal text and the due cards', await agenda() === f.now.body.title &&
        day.journal.length === 1 && day.journal[0].body.text === 'Fixture journal text.' && day.range.length === 1 &&
        day.due.counts.new === 1 && day.due.cards[0].front === 'Fixture question' && day.one.cards.length === 1, JSON.stringify(day));

      const before = reads();
      const refused = await page.evaluate(async today => {
        const brain = await wb.use('brain');
        return Promise.all([brain.agenda({ from: today, days: 367 }), brain.agenda({ from: 'today', days: 1 }), brain.journal({ date: '2026-12-1' }),
          brain.journal({ date: today, to: '' }), brain.due({ limit: 101 }), brain.due({ limit: '1' })].map(call => call.then(() => 'answered', (e: { code: string }) => e.code)));
      }, f.today);
      check('Arguments out of bounds are refused before any read', refused.every(code => code === 'invalid_request') && reads() === before, refused);

      let release!: () => void, held = false;
      const hold = new Promise<void>(resolve => { release = resolve; });
      await p.route(JOURNAL, async route => { held = true; await hold; await route.continue().catch(() => {}); });
      const stopped = p.waitForEvent('requestfailed', r => JOURNAL.test(r.url()));
      const reading = page.evaluate(async date => (await wb.use('brain')).journal({ date }).then(() => 'answered', (e: { code: string }) => e.code), f.today);
      await until(() => held, 5000);
      await manage('Revoke brain');
      check('Revoking during a read cancels it and the page gets nothing', await reading === 'not_granted' && !!await stopped);
      release();
      await p.unroute(JOURNAL);

      const plain = await frameOf(p, await create(p, 'No brain declaration', '<p class="day">Plain page</p>'));
      check('A page that does not declare brain cannot use it or ask for it', await plain.evaluate(async () => {
        const permissions = await wb.use('permissions');
        return await wb.use('brain') === null && await permissions.state('brain') === 'denied' && (await permissions.request('brain')).brain === 'denied';
      }) && await p.locator('#grant-review').isDisabled());

      const writer = await create(p, 'Self publisher', '<p class="day">First</p>', { artifact: {} });
      const first = await p.evaluate(id => window.__canvas.S.nodes[id].head, writer);
      void (await frameOf(p, writer)).evaluate(async html => { await (await wb.use('artifact')).publish(html); }, PAGE).catch(() => {});
      await p.locator('#grant-review:enabled').waitFor();
      await p.click('#grant-review'); await p.click('#grant-allow');
      await p.waitForFunction(({ id, first }) => window.__canvas.S.nodes[id].head !== first, { id: writer, first });
      check('A page that publishes itself cannot declare more for itself',
        JSON.stringify(await p.evaluate(id => window.__canvas.S.nodes[id].capabilities, writer)) === '{"artifact":{}}');
      check('The fixture saw only the reads it knows', f.misses.length === 0, f.misses);
    } finally {
      try { await remove(p); } finally { await p.close(); }
    }
  });

  const p = await dpage(true, { isolated: true });
  try {
    const page = await frameOf(p, await create(p, 'Daily page without second-brain', PAGE));
    check('Without a configured second-brain the capability resolves null', await page.evaluate(async () => await wb.use('brain') === null));
  } finally {
    try { await remove(p); } finally { await p.close(); fs.rmSync(file, { force: true }); }
  }
});
