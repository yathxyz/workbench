import fs from 'node:fs';
import { check, section, TMP, until } from '../shared.mts';
import { H } from '../daemon.mts';
import { acpIdle, gatedPage } from '../acp.mts';

await section('Reader settings change only the reviewed incarnation and offered value', async () => {
  const { P, g } = await gatedPage(), sid = 'reader_settings_8230';
  P.setDefaultTimeout(5000);
  const api = (suffix: string, method: string, body?: object) => fetch(H.api + '/v1/sessions' + suffix, {
    method, headers: { Authorization: 'Bearer ' + fs.readFileSync(H.apiTokenFiles.near, 'utf8').trim(), 'Content-Type': 'application/json' },
    body: body && JSON.stringify(body),
  });
  try {
    const created = await api('', 'POST', { sid, cwd: TMP, agent: 'config' });
    if (!created.ok) throw new Error(await created.text());
    await P.waitForFunction(sid => window.__canvas.SESS[sid]?.acp?.activity === 'none' && window.__canvas.FR.online, sid);
    await P.evaluate(sid => window.__canvas.openView('agents', { kind: 'session', sid }), sid);
    if (!await acpIdle(P, '$agents', 5000)) throw new Error('Config agent did not finish setup');
    const input = P.locator('#mesh-detail .ag-reader .ed-input');
    const choose = async () => {
      await input.focus(); await P.keyboard.press('Control+c'); await P.keyboard.press('o');
      const d = P.getByRole('dialog', { name: 'Change agent setting' }); await d.waitFor(); return d;
    };
    const d = await choose(), epoch = await P.evaluate(sid => window.__canvas.SESS[sid].createdAt, sid);
    const pick = d.getByRole('combobox');
    await pick.selectOption({ label: await pick.locator('option').filter({ hasText: /\(large\)/ }).innerText() });
    const apply = d.getByRole('button', { name: 'Apply' });
    const sent = () => g.sent.filter(m => m?.t === 'set_config_option');
    await apply.evaluate(el => (el as HTMLButtonElement).click());
    check('A named command and synthetic Apply cannot change a session setting', await d.isVisible() && sent().length === 0);
    await apply.click();
    await P.waitForFunction(() => window.__canvas.live.$agents.backend.session.configOptions.some((o: {id: string; currentValue: unknown}) => o.id === 'model' && o.currentValue === 'large'));
    check('Only native Apply sends the typed offered option to the reviewed epoch', sent().length === 1 && sent()[0].configId === 'model' && sent()[0].value === 'large' && sent()[0].epoch === epoch);
    const composer = P.locator('#mesh-detail .ag-in textarea');
    await composer.fill('slow'); await composer.press('Enter');
    await P.locator('#mesh-detail .ag-row .stop:visible').waitFor();
    await input.focus(); await P.keyboard.press('Control+c'); await P.keyboard.press('k');
    const cancelled = await until(() => g.sent.find(m => m?.t === 'cancel'), 5000);
    check('The reader stops the displayed turn, not the process', cancelled?.epoch === epoch &&
      !!await acpIdle(P, '$agents', 5000) && !g.sent.some(m => m?.t === 'kill'));
    await input.focus(); await P.keyboard.press('Control+c'); await P.keyboard.press('v');
    check('Revive on a live session does not send a restart', !g.sent.some(m => m?.t === 'revive'));
    const stale = await choose();
    const ended = await api('/' + sid + '?forget=true', 'DELETE'); if (!ended.ok) throw new Error(await ended.text());
    if (!await until(() => P.evaluate(sid => !window.__canvas.SESS[sid]?.alive, sid))) throw new Error('Session did not end');
    await stale.getByRole('button', { name: 'Apply' }).click();
    check('A setting reviewed before the session ended sends nothing afterward', sent().length === 1 && !await stale.isVisible());
  } finally { await P.close(); await api('/' + sid + '?forget=true', 'DELETE'); }
});
