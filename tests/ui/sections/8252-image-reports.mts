import { newDaemonPage, ORIGIN } from '../daemon.mts';
import { check, section, until } from '../shared.mts';

await section('Edwin reports present native buffers, not names or saved copies', async () => {
  const p = await newDaemonPage({ isolated: true }); p.setDefaultTimeout(5000);
  const root = p.locator('#v-image'), reader = root.locator('.edwin-frame');
  const row = (text: string | RegExp) => reader.locator('.ln').filter({ hasText: text }).first();
  const choose = (label: string) => root.getByRole('button', { name: label, exact: true }).click();
  const command = async (id: string) => {
    await p.locator('#open-palette').click(); await p.locator('#pal-in').fill('>' + id);
    await p.locator(`#pal-list [data-command="${id}"]`).click();
  };
  const token = 'Register sample 8252 [[id:report-not-a-link]]';
  try {
    await p.goto(ORIGIN + '/'); await p.waitForFunction(() => window.__canvas?.BOOTED && window.__perf?.frame?.online);
    const source = await p.evaluateHandle(async token => {
      const { Ed, L } = window;
      await window.__canvas.openView('editor', { kind: 'scratch', id: 'report-subject-8252' });
      const frame = window.__canvas.ED.frame!, buffer = frame.buffer;
      buffer.text = 'heading\nsecond marked line\nlast line\n'; frame.focus(); frame.setPoint(11);
      L.evalText('(evil-set-marker #\\a)'); L.call('evil-set-register', ['z', token]);
      L.set('report-fixture-variable', 'Native variable help 8252');
      L.call('describe-variable', [L.intern('report-fixture-variable')]);
      const help = frame.buffer; L.call('quit-window');
      Ed.message('Image log 8252');
      return { buffer, frame, window: frame.sel, point: frame.point(), help };
    }, token);
    await p.locator('#v-editor .ln').filter({ hasText: 'second marked line' }).waitFor();
    await command('wb-image-marks');
    await row(/a\s+2\s+3\s+second marked line/).waitFor();
    check('Marks use the visible source text and leave its original selected window, point and contents alone',
      await source.evaluate(({ buffer, frame, window: win, point }) => frame.sel === win && frame.buffer === buffer &&
        window.Ed.leaves(frame.wroot).length === 1 && buffer.pt === point && point === 11 && buffer.text === 'heading\nsecond marked line\nlast line\n') &&
      await reader.evaluate(el => window.Ed.E.frame?.root === el && el.contains(document.activeElement)));

    await choose('Registers'); await row(token).waitFor();
    check('The real named register retains its letter, type and literal contents', /c\s+"z\s+Register sample 8252/.test(await row(token).innerText()) &&
      await row(token).locator('a,button,input').count() === 0);
    const updated = 'Replacement register 8252';
    const split = await p.evaluateHandle(value => {
      const { Ed, L } = window, f = Ed.E.frame!, buffer = f.buffer;
      L.call('split-window-below');
      const other = Ed.leaves(f.wroot).find(w => w !== f.sel)!;
      L.call('evil-set-register', ['z', value]);
      return { other, buffer, version: buffer.ver };
    }, updated);
    await choose('Registers');
    check('Refreshing cannot rewrite the report in a second Edwin window, even in the same frame',
      await split.evaluate(({ other, buffer, version }) => window.Ed.leaves(window.Ed.E.frame!.wroot).includes(other) &&
        other.buffer === buffer && buffer.ver === version) && await row(token).isVisible());
    await p.evaluate(() => window.L.call('delete-other-windows'));
    await choose('Registers');
    check('Refreshing Registers in its own presentation replaces the old value with the current register',
      await until(() => row(updated).isVisible(), 2000) && !await row(token).count());
    await choose('Help'); await row('Native variable help 8252').waitFor();
    check('Opening Help reuses the actual native describe-variable result, not a rebuilt or default help topic',
      await source.evaluate(({ help }) => window.Ed.E.current === help && window.Ed.E.frame?.buffer === help));
    await choose('Buffers'); await row('report-subject-8252').waitFor();
    check('The buffer list is the local image inventory with sizes and modes', /\d+\s+Fundamental/i.test(await row('report-subject-8252').innerText()));
    await p.evaluate(() => { window.L.call('get-buffer-create', ['new-inventory-entry-8252']); });
    await choose('Buffers');
    check('Refreshing Buffers in its own presentation shows changes to the local image inventory',
      await until(() => row('new-inventory-entry-8252').isVisible(), 2000));
    await choose('Messages'); await row('Image log 8252').waitFor();
    await choose('Help'); await row('Native variable help 8252').waitFor();
    await p.keyboard.press('q'); await reader.waitFor({ state: 'detached' });
    check('Native quit-window closes a report instead of selecting a private buffer', await root.isVisible() && await root.evaluate(el => el === document.activeElement));

    await p.evaluate(() => window.__canvas.openView('outline'));
    await command('wb-image-marks');
    await p.locator('#toast').filter({ hasText: 'visible Edwin text frame' }).waitFor();
    check('An unrelated pane cannot borrow the previous frame for marks', await p.locator('body').getAttribute('data-view') === 'outline');
    await p.evaluate(() => window.__canvas.openView('editor'));
    await p.locator('#v-editor .ln').filter({ hasText: 'second marked line' }).waitFor();
    check('Returning to Editor selects the same subject and point', await source.evaluate(({ buffer, point }) => {
      const f = window.__canvas.ED.frame; return f?.buffer === buffer && f.point() === point;
    }));

    const draft = await p.evaluateHandle(() => {
      const { L } = window;
      L.evalText('(with-current-buffer "*Registers*" (rename-buffer "Archived register report 8252"))');
      const b = L.call('get-buffer-create', ['*Registers*']) as EdwinBuffer & { readOnly: boolean };
      b.text = 'Private register draft 8252'; b.mode = 'special-mode'; b.readOnly = true; return b;
    });
    await command('wb-image-registers');
    await p.locator('#toast').filter({ hasText: '*Registers* is not the recognized Edwin report' }).waitFor();
    check('A name-based producer refuses an occupied output slot even when its earlier report is still live',
      await draft.evaluate(b => b.text === 'Private register draft 8252' && window.Ed.E.frame?.buffer !== b) &&
      await p.locator('body').getAttribute('data-view') === 'editor');

    const log = await p.evaluateHandle(() => {
      const { L } = window, b = L.call('get-buffer', ['*Messages*']) as EdwinBuffer;
      L.evalText('(with-current-buffer "*Messages*" (rename-buffer "Retained messages 8252"))');
      return b;
    });
    await command('wb-image-messages');
    check('Messages opens the original renamed message log by identity',
      await until(() => row('Image log 8252').isVisible(), 2000) && await log.evaluate(b => window.Ed.E.frame?.buffer === b));
    await command('wb-image-buffers');
    check('A renamed message log remains available as the subject of a native producer',
      await until(() => row('Retained messages 8252').isVisible(), 2000));

    const privateText = 'Unrelated private draft named like native help';
    const collision = await source.evaluateHandle(({ help }, text) => {
      const { L } = window; L.call('%with-current-buffer', [help, () => L.call('rename-buffer', ['Retained help 8252'])]);
      const fake = L.call('get-buffer-create', ['*Help*']) as EdwinBuffer & { readOnly: boolean };
      fake.text = text; fake.mode = 'special-mode'; fake.readOnly = true; return fake;
    }, privateText);
    await command('wb-image-help');
    check('Help preserves the native topic in its renamed buffer even when a private draft holds the old name',
      await until(() => row('Native variable help 8252').isVisible(), 2000) &&
      await source.evaluate(({ help }) => window.Ed.E.frame?.buffer === help) && await collision.evaluate((b, text) => b.text === text, privateText));
    await p.evaluate(() => window.__canvas.openView('editor'));
    await source.evaluate(({ help }) => { window.L.call('kill-buffer', [help]); });
    await command('wb-image-help'); await p.locator('#toast').filter({ hasText: 'not the recognized Edwin report' }).waitFor();
    check('A same-named read-only special buffer is neither displayed nor overwritten',
      await collision.evaluate((b, text) => b.text === text && window.Ed.E.current !== b, privateText) &&
      await p.locator('body').getAttribute('data-view') === 'editor' && !await reader.count());
    check('A generic view request cannot select a private local buffer by name', await p.evaluate(async () => {
      try { await window.__canvas.openView('image', { kind: 'buffer', id: '*Help*' }); return false; }
      catch { return document.body.dataset.view === 'editor'; }
    }));
    check('Neither report contents nor private drafts entered the board or its saved view state', await p.evaluate(([sample, text]) => {
      const state = [JSON.stringify(window.__canvas.S), ...Object.entries(localStorage)
        .filter(([key]) => key.startsWith('wb-board:v1:')).map(([, value]) => value)];
      return state.every(value => !value.includes(sample) && !value.includes(text));
    }, [token, privateText]));
  } finally { await p.close(); }
});
