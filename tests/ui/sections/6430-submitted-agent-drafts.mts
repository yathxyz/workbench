import fs from 'node:fs';
import { check, section, TMP, until } from '../shared.mts';
import { H, sessions } from '../daemon.mts';
import { acpIdle, gatedPage } from '../acp.mts';

await section('Agents retains unacknowledged submissions across detach and reconnect', async () => {
  const { P: p, g } = await gatedPage(), sid = 'submitted_draft_6430', text = 'Approve the sample invoice';
  p.setDefaultTimeout(5000);
  const draft = p.locator('#mesh-detail .ag-in textarea');
  const api = (path: string, method: string, body?: unknown) => fetch(H.api + '/v1' + path, {
    method, headers: { Authorization: 'Bearer ' + fs.readFileSync(H.apiTokenFiles.near, 'utf8').trim(), 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const find = async () => (await sessions()).find(s => s.sid === sid);
  const openTarget = async () => {
    await p.waitForFunction(sid => Object.hasOwn(window.__canvas.SESS, sid), sid);
    await p.evaluate(sid => window.__canvas.openView('agents', { kind: 'session', sid }), sid);
  };
  const opened = async () => {
    await openTarget();
    if (!await acpIdle(p, '$agents', 5000)) throw new Error('No idle composer');
  };
  const hide = () => p.evaluate(() => window.__canvas.openView('canvas'));
  const prompts = () => g.sent.filter(m => m?.t === 'prompt');
  const submit = async (value: string) => {
    const index = prompts().length;
    await draft.fill(value); await draft.press('Enter');
    const sent = await until(() => prompts()[index], 3500);
    if (!sent) throw new Error('Composer did not submit');
    return sent;
  };
  const finished = async (after: number) => {
    if (!await until(async () => { const s = await find(); return s?.acp?.activity === 'none' && s.acp.headSeq > after; }, 5000)) {
      throw new Error('Fixture prompt did not finish in the hub: ' + JSON.stringify({
        session: await find(), error: g.recv.findLast(m => m?.t === 'error'),
      }));
    }
  };
  try {
    const started = await api('/sessions', 'POST', { sid, agent: 'stub', cwd: TMP });
    if (!started.ok) throw new Error(`Start fixture: ${started.status} ${await started.text()}`);
    await opened();
    g.drop = m => m?.t === 'prompt';
    await submit(text); await hide();
    const after = (await find())!.acp!.headSeq;
    const external = await api(`/sessions/${sid}/prompt`, 'POST', { text });
    if (!external.ok) throw new Error(`Unrelated prompt: ${external.status} ${await external.text()}`);
    await finished(after); await opened();
    check('Detach keeps the local submitted text and does not resend or clear it for a different identical prompt in replay',
      await draft.inputValue() === text && prompts().length === 1, await draft.inputValue());

    await p.getByRole('button', { name: 'Discard draft', exact: true }).click();
    const rejected = await submit('Retain when rejected');
    g.socks.at(-1)!.ws.send(JSON.stringify({ t: 'error', rid: rejected.rid, code: 'busy', error: 'a turn is running' }));
    if (!await acpIdle(p, '$agents', 3500)) throw new Error('Rejected draft did not become editable');
    await hide(); await opened();
    check('Rejection keeps the draft on reopen without resending it', await draft.inputValue() === 'Retain when rejected' && prompts().length === 2);

    g.drop = () => false; g.hold = true;
    const beforeEcho = (await find())!.acp!.headSeq;
    await submit('Clear only for my replayed echo');
    await finished(beforeEcho); await hide(); await openTarget();
    const awaitingEcho = await draft.inputValue();
    g.release();
    if (!await acpIdle(p, '$agents', 5000)) throw new Error('Did not replay submitted prompt');
    check('A definite journal echo received on reopen clears the submitted text without resending',
      awaitingEcho === '' && await draft.inputValue() === '' && prompts().length === 3,
      { awaitingEcho, replayed: await draft.inputValue() });

    g.hold = true;
    const beforeClose = (await find())!.acp!.headSeq;
    await submit('Old submission whose socket closed'); await finished(beforeClose);
    await g.socks.at(-1)!.ws.close({ code: 1000 });
    const reconnect = p.getByRole('button', { name: 'Reconnect', exact: true });
    await reconnect.waitFor();
    const afterClose = await draft.inputValue();
    await p.getByRole('button', { name: 'Discard draft', exact: true }).click();
    await draft.fill('Newer draft'); g.release(); await reconnect.click();
    if (!await acpIdle(p, '$agents', 5000)) throw new Error('Did not reconnect');
    await hide(); await opened();
    check('Connection loss retains the text and the eventual echo does not erase a newer draft',
      afterClose === 'Old submission whose socket closed' && await draft.inputValue() === 'Newer draft' && prompts().length === 4,
      { afterClose, reopened: await draft.inputValue(), sent: prompts().length });

    const epoch = (await find())!.createdAt;
    g.drop = m => m?.t === 'prompt';
    await submit('Do not restore into a replacement'); await hide();
    await api(`/sessions/${sid}?forget=true`, 'DELETE');
    const replaced = await api('/sessions', 'POST', { sid, agent: 'stub', cwd: TMP });
    if (!replaced.ok) throw new Error(`Replace fixture: ${replaced.status} ${await replaced.text()}`);
    await p.waitForFunction(({ sid, epoch }) => window.__canvas.SESS[sid]?.createdAt > epoch, { sid, epoch });
    await opened();
    check('A replacement incarnation does not inherit the unacknowledged submission', await draft.inputValue() === '' && prompts().length === 5);
  } finally { await p.close(); await api(`/sessions/${sid}?forget=true`, 'DELETE'); }
});
