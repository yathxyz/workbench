import fs from 'node:fs';
import path from 'node:path';
import { dpage, H } from '../daemon.mts';
import { check, section, until } from '../shared.mts';

await section('A parked tab follows edits in the other group without pinning its replica', async () => {
  const p = await dpage(true, { isolated: true }); p.setDefaultTimeout(6000);
  const folder = fs.mkdtempSync(path.join(H.notesDir, 'layout-parked-point-'));
  const file = `${path.basename(folder)}/shared.md`, disk = path.join(H.notesDir, file);
  const body = 'Introduction\n\nHere is the destination word.\n\nConclusion\n';
  const first = 'Added in the left group: ', second = 'Added before the last viewer closes: ';
  const typed = 'Reached ';
  const selector = '#v-editor-layout .layout-groups .layout-group';
  const left = p.locator(selector).nth(0), right = p.locator(selector).nth(1);
  const panel = '[role="tabpanel"]:not([hidden])';
  const command = (name: string) => p.locator('#v-editor-layout').getByRole('button', { name, exact: true });
  const fileTab = right.getByRole('tab', { name: file, exact: true });
  const scratchTab = right.getByRole('tab', { name: /scratch/ });
  const point = (index: number, pos?: number) => p.evaluate(({ index, pos, selector, panel }) => {
    const group = document.querySelectorAll(selector)[index];
    const active = group.querySelector(panel);
    const f = window.Ed.E.frames.find(frame => active?.contains(frame.root));
    if (!f) throw new Error('The active group has no Edwin frame');
    if (pos !== undefined) f.setPoint(pos);
    return { file: f.buffer.id, pos: f.point(), word: f.buffer.rope.slice(f.point(), f.point() + 'destination'.length) };
  }, { index, pos, selector, panel });
  const prepend = async (text: string) => {
    await left.locator(`${panel} .edwin-frame textarea`).focus();
    await point(0, 0);
    await p.keyboard.press('i'); await p.keyboard.type(text); await p.keyboard.press('Escape');
  };
  try {
    fs.writeFileSync(disk, body);
    await p.bringToFront();
    await p.waitForFunction(() => window.__perf?.frame?.online);
    await p.evaluate(file => window.__canvas.openView('editor-layout', { kind: 'file', path: file }), file);
    await command('Split right').click();
    await right.locator(`${panel} .edwin-frame textarea`).focus();
    const original = body.indexOf('destination');
    await point(1, original);
    await command('New tab').click();
    await scratchTab.and(right.getByRole('tab', { selected: true })).waitFor();
    check('The right file tab parks with no frame while the left keeps the shared replica live',
      await right.locator('[role="tabpanel"][hidden] .edwin-frame').count() === 0 && (await point(0)).file === file);
    await prepend(first);
    const afterFirst = first + body;
    if (!await until(() => fs.readFileSync(disk, 'utf8') === afterFirst, 5000)) throw new Error(`Left typing did not reach disk: ${fs.readFileSync(disk, 'utf8')}`);

    await fileTab.click();
    const input = right.locator(`${panel} .edwin-frame textarea`);
    await input.waitFor();
    const resumed = await point(1);
    check('The parked point follows the original word through typing in the left group',
      resumed.file === file && resumed.pos === afterFirst.indexOf('destination') && resumed.word === 'destination', resumed);
    // Do not move point before typing: the text on disk diagnoses where the restored caret actually landed.
    await input.focus();
    await p.keyboard.press('i'); await p.keyboard.type(typed); await p.keyboard.press('Escape');
    const reached = afterFirst.replace('destination', typed + 'destination');
    await until(() => fs.readFileSync(disk, 'utf8').includes(typed), 5000);
    const onDisk = fs.readFileSync(disk, 'utf8');
    check('Typing into the resumed tab reaches the word rather than its old offset', onDisk === reached, { expected: reached, actual: onDisk });

    await point(1, onDisk.indexOf('destination'));
    await scratchTab.click();
    await prepend(second);
    const afterSecond = second + onDisk;
    if (!await until(() => fs.readFileSync(disk, 'utf8') === afterSecond, 5000)) throw new Error(`Second edit did not reach disk: ${fs.readFileSync(disk, 'utf8')}`);
    await command('Close tab').click();
    check('The parked tab does not pin the replica when the last viewing frame closes',
      await until(() => p.evaluate(file => !window.Ed.sync.buffers.has(file), file), 3000));

    await p.reload();
    await p.waitForFunction(() => window.__canvas?.BOOTED && window.__perf?.frame?.online);
    await p.evaluate(() => window.__canvas.openView('editor-layout'));
    await fileTab.click(); await input.waitFor();
    const cold = await point(1), expected = afterSecond.indexOf('destination');
    check('After the live replica has closed, cold restore uses the last updated integer position',
      cold.file === file && cold.pos === expected && cold.word === 'destination', { expected, cold });
  } finally { await p.close(); fs.rmSync(folder, { recursive: true, force: true }); }
});
