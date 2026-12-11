import fs from 'node:fs';
import path from 'node:path';
import { H, dpage } from '../daemon.mts';
import { withRecordService } from '../record-service.mts';
import { check, section, until } from '../shared.mts';

await section('Following Brain backlinks belongs to the chosen note frame', () => withRecordService(async brain => {
  const dir = fs.mkdtempSync(path.join(H.notesDir, 'backlink-headings-'));
  const filename = path.join(dir, 'notes.org'), file = path.relative(H.notesDir, filename);
  const first = brain.record.id, second = brain.imported.identifiers[0]!.value;
  const heading = (name: string, id: string) => `* ${name}\n:PROPERTIES:\n:ID: ${id}\n:END:\n${name} text\n`;
  const text = heading('First', first) + heading('Second', second);
  fs.writeFileSync(filename, text);
  const p = await dpage(true, { isolated: true });
  p.setDefaultTimeout(5000);
  try {
    await p.waitForFunction(() => window.__perf?.frame?.online);
    await p.clock.install();
    const reads: URL[] = [];
    p.on('request', r => {
      const url = new URL(r.url());
      if (/\/api\/brain\/(?:records|held-notes)(?:\/|$)/.test(url.pathname)) reads.push(url);
    });
    const visit = (pos: number) => p.evaluate(({ file, pos }) => window.__canvas.openView('editor', { kind: 'file', path: file, pos }), { file, pos });
    await visit(text.indexOf('First text'));
    const frame = p.locator('#ed-host .edwin-frame'), panel = p.locator('#ed-brain-links');
    await frame.locator('textarea').first().focus();
    await p.clock.runFor(500);
    check('Visiting a file does not look up an Org ID or show the backlinks panel', !await panel.isVisible() && !reads.length);
    await p.keyboard.press('Control+c'); await p.keyboard.press('w'); await p.keyboard.press('b');
    const row = panel.getByRole('button', { name: /Records café/ }); await row.waitFor();
    check('The note key follows its heading ID, renders inbound titles literally and stays in the text frame',
      reads.at(-1)?.searchParams.get('value') === first && !await panel.locator('img').count() &&
      await frame.evaluate(root => root.contains(document.activeElement)));
    const move = (pos: number) => frame.evaluate((root, n) => window.Ed.E.frames.find(f => f.root === root)!.setPoint(n), pos);
    await move(text.indexOf('Second text'));
    await panel.getByText('No incoming links.').waitFor();
    check('The same frame follows point into another heading without visiting a file or a record',
      reads.at(-1)?.searchParams.get('value') === second && !await row.count() && await frame.isVisible());
    await move(text.indexOf('First text')); await row.click();
    await p.locator('#records-detail').waitFor();
    check('Only the selected inbound record opens, and leaving Editor releases the follower',
      await p.locator('#records-detail').getAttribute('data-record-id') === brain.record.id && !await panel.isVisible());
    const calls = reads.length;
    await visit(text.indexOf('Second text'));
    await p.clock.runFor(500);
    check('Reopening Editor does not resume following without an explicit request', !await panel.isVisible() && reads.length === calls);

    const button = p.locator('#ed-brain-backlinks'), rows = panel.getByRole('button');
    const follow = async () => {
      await visit(text.indexOf('First text'));
      if (await panel.isVisible()) await button.click();
      await button.click();
      await rows.first().waitFor();
    };
    const inEditor = () => p.evaluate(() => document.body.dataset.view === 'editor');
    const link = brain.related.links[0]!;
    const replaceLinks = (...links: typeof link[]) => brain.related.links.splice(0, brain.related.links.length, ...links);
    const other = { ...link, id: brain.held.id, title: 'Second private backlink' };
    await section('A click rechecks incoming relationships even without a heading change', async () => {
      replaceLinks(link, other);
      await follow();
      replaceLinks({ ...link, forward: true }, { ...other, title: 'Current inbound title' });
      await row.click();
      check('A removed relationship does not open its still-readable record; all remaining titles are refreshed', await until(async () =>
        await inEditor() && !await row.count() && await panel.getByRole('button', { name: 'Current inbound title' }).isVisible() &&
        !await panel.getByText('Second private backlink').count(), 1500));
    });
    await section('Record refusal removes the previously disclosed titles', async () => {
      // The relationship is still listed, but the destination is no longer readable.
      const title = 'Previously visible destination';
      replaceLinks({ ...link, title, id: brain.hidden.id }, other);
      await follow();
      const [refusal] = await Promise.all([
        p.waitForResponse(r => r.url().endsWith(`/api/brain/records/${brain.hidden.id}`)),
        panel.getByRole('button', { name: title }).click(),
      ]);
      check('A hidden destination cannot open and its title does not remain selectable', !refusal.ok() &&
        await inEditor() && !(await panel.textContent())?.includes(title));
    });
    await section('Stationary backlinks expire without service events and on tab return', async () => {
      replaceLinks(link, other);
      await follow();
      replaceLinks(other);
      await p.clock.fastForward(61_000);
      check('A stationary heading drops an incoming title when its relationship disappears', await until(async () =>
        !await row.count() && await panel.getByRole('button', { name: other.title }).isVisible(), 1500));
      brain.setAvailable(false);
      try {
        await p.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
        check('Tab return clears all titles if Brain is unavailable', await until(async () =>
          await inEditor() && await panel.getByText(/unavailable/i).isVisible() &&
          !await panel.getByText(other.title).count() && !await panel.locator('strong').count(), 1500));
      } finally { brain.setAvailable(true); }
    });
    await section('Native buffer departures end the backlink opt-in before redisplay', async () => {
      replaceLinks(link);
      const another = path.join(dir, 'other.org');
      fs.writeFileSync(another, heading('Other note', second));
      for (const change of ['buffer', 'window'] as const) {
        await follow();
        const calls = reads.length;
        const gone = await frame.evaluate(async (root, { change, pos, file }) => {
          const { Ed, L } = window, f = Ed.E.frames.find(frame => frame.root === root)!;
          const a = f.buffer, resolved = await Ed.sync.call({ cmd: 'visit-id', args: [file], ctx: {} });
          if (resolved.error || resolved.value?.buf !== file) throw new Error('Second Org file did not resolve');
          const b = await Ed.sync.open(file);
          f.focus();
          if (change === 'buffer') {
            L.call('set-window-buffer', [f.sel, b]); L.call('set-window-buffer', [f.sel, a]);
          } else {
            const first = f.sel;
            L.call('split-window-right', []);
            const other = Ed.leaves(f.wroot).find(w => w !== first)!;
            L.call('set-window-buffer', [other, b]);
            Ed.selectWindow(other); Ed.selectWindow(first);
          }
          f.setPoint(pos);
          return document.getElementById('ed-brain-links')!.hidden;
        }, { change, pos: text.indexOf('Second text'), file: path.relative(H.notesDir, another) });
        await p.clock.runFor(500);
        check(`A synchronous ${change} round-trip suppresses the panel and subsequent Brain reads`, gone && reads.length === calls);
      }
    });
    for (const action of ['lookup', 'selection'] as const) await section(`A pending backlink ${action} cannot publish into a superseding visit`, async () => {
      replaceLinks(link);
      if (action === 'selection') await follow();
      else {
        await visit(text.indexOf('First text'));
        if (await panel.isVisible()) await button.click();
      }
      const byOrg = '**/api/brain/records/by-org-id?*', destination = `**/api/brain/records/${brain.imported.id}`;
      const hold = async (path: string) => {
        const gate = Promise.withResolvers<void>();
        await p.route(path, async route => { await gate.promise; await route.continue().catch(() => {}); });
        return gate.resolve;
      };
      const releaseLookup = await hold(byOrg), releaseTarget = await hold(destination);
      try {
        await Promise.all([p.waitForRequest(byOrg), (action === 'lookup' ? button : row).click()]);
        const started = p.waitForRequest(destination);
        const open = p.evaluate(id => window.__canvas.openView('records', { kind: 'brain', id }), brain.imported.id);
        await started;
        releaseLookup();
        check(`A newer navigation owns the screen before the ${action} has finished`,
          await until(async () => await inEditor() && !await panel.isVisible(), 1500));
        releaseTarget(); await open;
        check(`Late backlink ${action} does not take selection back from the new record`,
          await p.locator('#records-detail').getAttribute('data-record-id') === brain.imported.id && !await panel.textContent());
      } finally {
        releaseLookup(); releaseTarget(); await p.unroute(byOrg); await p.unroute(destination);
      }
    });
    await section('Markdown backlinks use the projected note identifier and inherit it at point', async () => {
      const md = path.join(dir, 'projected.md'), body = `---\nid: file-level-note\n---\nIntroduction\n# Heading {#${first}}\n## Child\nChild text`;
      fs.writeFileSync(md, body);
      await p.evaluate(file => window.__canvas.openView('editor', { kind: 'file', path: file, pos: 0 }), path.relative(H.notesDir, md));
      await button.click();
      await panel.getByRole('button', { name: brain.imported.title }).waitFor();
      check('YAML id addresses the Markdown file in Brain', reads.at(-1)?.pathname.endsWith('/by-markdown-id') &&
        reads.at(-1)?.searchParams.get('value') === 'file-level-note');
      await move(body.indexOf('Child text'));
      await panel.getByText('No incoming links.').waitFor();
      check('A child inherits the Markdown heading ID, never the identically spelled Org ID or record UUID',
        reads.at(-1)?.pathname.endsWith('/by-markdown-id') && reads.at(-1)?.searchParams.get('value') === first &&
        await panel.getByText(brain.imported.title, { exact: true }).isVisible());
    });
    await section('A heavily linked heading bounds the rendered incoming list', async () => {
      const many = Array.from({ length: 205 }, (_, i) => ({ ...link, title: `Incoming fixture ${i}`, id: `0194a000-0000-7000-8000-${i.toString(16).padStart(12, '0')}` }));
      replaceLinks(...many);
      await follow();
      check('An oversized heading shows a bounded list, with an explicit truncation notice', await rows.count() <= 51 &&
        /first 50|limited to 50|showing 50|more incoming/i.test(await panel.innerText()) && await panel.getByRole('button', { name: 'Incoming fixture 0', exact: true }).isVisible() &&
        !await panel.getByRole('button', { name: 'Incoming fixture 204', exact: true }).count());
    });
    await section('An older Edwin without synchronous buffer notifications declines the opt-in', async () => {
      if (await panel.isVisible()) await button.click();
      const calls = reads.length;
      await p.evaluate(() => { delete window.Ed.onSelectedBufferChange; });
      await button.click();
      await p.locator('#toast').filter({ hasText: /buffer-change notifications/ }).waitFor();
      await p.clock.runFor(500);
      check('An incompatible Edwin explains the unavailable follower without requesting record data',
        await inEditor() && !await panel.isVisible() && reads.length === calls);
    });
  } finally { await p.close(); fs.rmSync(dir, { recursive: true, force: true }); }
}));
