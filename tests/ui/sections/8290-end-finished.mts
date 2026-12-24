import fs from 'node:fs';
import { H, dpage, sessions } from '../daemon.mts';
import { check, section, shot, TMP, until } from '../shared.mts';

await section('N89 end a finished session from its row', async () => {
  const page = await dpage(true, { isolated: true }), sid = 'end_finished';
  const send = async (path: string, method: string, body?: object) => {
    const r = await fetch(H.api + '/v1' + path, { method, headers: { Authorization: 'Bearer ' + fs.readFileSync(H.apiTokenFiles.near, 'utf8').trim(), 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${await r.text()}`);
  };
  const report = (hook: string, more = {}) => send('/events', 'POST', { harness: 'claude', wbSession: sid, payload: { session_id: 'end-finished', hook_event_name: hook, cwd: TMP, ...more } });
  const hub = async () => (await sessions()).find(s => s.sid === sid);
  // Its row is named by the hub's id until a harness reports it.
  const id = () => page.evaluate(sid => window.__canvas.meshFlat().find((r: MeshRow) => r.sess?.sid === sid)?.id, sid);
  const state = () => page.evaluate(sid => window.__canvas.meshFlat().find((r: MeshRow) => r.sess?.sid === sid)?.status.state, sid);
  const end = async () => page.locator(`#mesh-list .mesh-row[data-id="${await id()}"] .mesh-end`);
  const offered = async (when: string, want: boolean) => {
    const reached = await until(async () => await state() === when && await (await end()).isVisible() === want, 10000);
    return { ok: !!reached, state: await state(), offered: await (await end()).isVisible() };
  };
  try {
    await send('/sessions', 'POST', { sid, agent: 'stub', cwd: TMP });
    await page.evaluate(() => window.__canvas.meshOpen());
    const seen = { fresh: await offered('idle', false) } as Record<string, Awaited<ReturnType<typeof offered>>>;
    await until(async () => { const s = await hub(); return s?.acp?.agentSessionId && s.acp.activity === 'none'; }, 15000);
    await send(`/sessions/${sid}/prompt`, 'POST', { text: 'perm' });
    seen.asks = await offered('needs_you', false);
    await send(`/sessions/${sid}/cancel`, 'POST');
    seen.over = await offered('turn_ended', true);
    await report('UserPromptSubmit', { prompt: 'go on' });
    seen.reported = await offered('working', false);
    await report('Stop', { last_assistant_message: 'All done.' });
    seen.stopped = await offered('turn_ended', true);
    // Grouping and back draws the rows at once.
    const left = await page.evaluate(([id, sid]) => {
      const C = window.__canvas, o = C.OBS[id!], s = C.SESS[sid!], was = s.state, shown = () => { window.L.call('wb-agents-group'); window.L.call('wb-agents-group'); return !document.querySelector<HTMLElement>(`#mesh-list .mesh-row[data-id="${id}"] .mesh-end`)!.hidden; };
      o.status!.left = true; const during = shown(); delete o.status!.left;
      s.state = 'running'; const ahead = shown(); s.state = was;
      return [during, ahead, shown()];
    }, [await id(), sid]);
    check('N89: End is offered only once the turn is over and nothing of the session runs or waits',
      Object.values(seen).every(s => s.ok) && left.join() === 'false,false,true', JSON.stringify({ seen, left }));
    await shot(page, 'end-finished');

    const dialog = page.locator('dialog.host-confirm:modal');
    await (await end()).click();
    await dialog.waitFor({ timeout: 10000 });
    const asked = await dialog.textContent();
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached' });
    const kept = (await hub())?.alive;
    await (await end()).click();
    await dialog.getByRole('button', { name: 'End session', exact: true }).click({ timeout: 10000 });
    const over = await until(async () => { const s = await hub(); return s && !s.alive && s; }, 15000);
    const gone = await until(async () => !await (await end()).isVisible(), 5000);
    check('N89: End asks first, and then ends the program and keeps the conversation',
      /its turn is over.*conversation is kept and can be revived/.test(asked || '') && kept === true && !!over && over.acp?.revivable === true && !!gone, JSON.stringify({ asked, kept, over, gone }));
  } finally {
    await report('SessionEnd').catch(() => {});
    await send(`/sessions/${sid}?forget=true`, 'DELETE').catch(() => {});
    await page.close();
  }
});
