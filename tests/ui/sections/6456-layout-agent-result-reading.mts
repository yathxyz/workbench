import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { H, newDaemonPage, ORIGIN, sessions } from '../daemon.mts';
import { check, section, TMP, until } from '../shared.mts';

await section('Editor layout acknowledges a borrowed ACP result only when it can be read', async () => {
  const p = await newDaemonPage({ isolated: true });
  p.setDefaultTimeout(5000);
  const dir = fs.mkdtempSync(path.join(H.notesDir, 'layout-agent-reading-'));
  const file = path.join(path.basename(dir), 'work.md');
  const sid = 'layout_acp_6456';
  const api = async (endpoint: string, method: string, body?: unknown) => {
    const reply = await fetch(H.api + '/v1' + endpoint, { method, headers: {
      Authorization: 'Bearer ' + fs.readFileSync(H.apiTokenFiles.near, 'utf8').trim(), 'Content-Type': 'application/json',
    }, body: body === undefined ? undefined : JSON.stringify(body) });
    assert.ok(reply.ok, `${method} ${endpoint}: ${reply.status} ${await reply.text()}`);
  };
  const find = async () => (await sessions()).find(s => s.sid === sid)?.acp;
  const root = p.locator('#v-editor-layout');
  const panel = root.getByRole('region', { name: 'Session panel' });
  const reader = panel.getByRole('region', { name: 'Agent transcript' });
  const input = reader.getByRole('textbox', { name: 'Agent transcript keyboard input' });
  const view = reader.locator('.text');
  const draft = panel.locator('.ag-in textarea');
  const editor = panel.locator('.ag-editor');
  const fileInput = root.locator('.layout-group .ed-input');
  const send = () => panel.getByRole('button', { name: 'Send', exact: true });
  const seen = (head: number) => until(async () => (await find())?.seenSeq === head, 2500);
  const visible = (text: string) => view.evaluate((v, text) => {
    const box = v.getBoundingClientRect();
    return [...v.querySelectorAll('.ln')].some(line => {
      if (!line.textContent?.includes(text)) return false;
      const r = line.getBoundingClientRect(), x = r.left + 5, y = (r.top + r.bottom) / 2;
      return y > box.top && y < box.bottom && line.contains(document.elementFromPoint(x, y));
    });
  }, text);
  const request = async (text: string) => {
    const before = (await find())!.headSeq;
    await api(`/sessions/${sid}/prompt`, 'POST', { text });
    const done = await until(async () => {
      const acp = await find();
      // A focused reader can acknowledge the result before the next poll.
      // "done" means *unread* completion, not that the turn finished.
      return acp?.last?.outcome === 'end_turn' && acp.last.seq > before && acp;
    }, 5000);
    assert.ok(done, 'The daemon did not finish the prompt');
    return done.headSeq;
  };
  const painted = async (text: string, head: number) => {
    await p.waitForFunction(({ sid, text, head }) => {
      const frame = window.Ed.E.frames.find(f => f.root.matches('#v-editor-layout .ag-reader'));
      return window.__canvas.SESS[sid]?.acp?.headSeq === head && frame?.buffer.text.includes(text);
    }, { sid, text, head });
    // Observe the browser after the transcript's paint, not merely after the journal packet.
    await p.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  };
  const picture = () => view.evaluate(v => ({
    focus: document.activeElement?.outerHTML.slice(0, 100),
    box: v.getBoundingClientRect().toJSON(),
    rows: [...v.querySelectorAll('.ln')].map(line => line.textContent),
  }));
  const reading = async (label: string, text: string, head: number) => {
    const shown = await until(() => visible(text), 2500);
    check(label, shown && await seen(head), { head, shown, seenSeq: (await find())?.seenSeq, ...(shown ? {} : await picture()) });
  };
  const readTail = async (label: string, answer: string, head: number) => {
    // Edwin can preserve a window start at EOF across a panel resize. Centering
    // point displays the preceding result rather than just the empty last row.
    await input.focus(); await p.keyboard.press('Control+c'); await p.keyboard.press('f');
    await p.keyboard.press('z'); await p.keyboard.press('z');
    await reading(label, answer, head);
  };
  try {
    fs.writeFileSync(path.join(H.notesDir, file), 'Working in the restored editor.\n');
    await api('/sessions', 'POST', { sid, agent: 'stub', cwd: TMP });
    await p.goto(ORIGIN + '/'); await p.bringToFront();
    await p.waitForFunction(sid => window.__canvas?.BOOTED && window.__perf?.frame?.online && window.__canvas.SESS[sid]?.alive, sid);
    await p.evaluate(file => window.__canvas.openView('editor-layout', { kind: 'file', path: file }), file);
    await p.evaluate(sid => window.__canvas.openView('editor-layout', { kind: 'session', sid }), sid);
    await panel.getByRole('slider', { name: 'Panel height' }).press('End');
    await reader.waitFor(); await send().waitFor(); await draft.focus();
    const seed = await request('Begin reading here');
    await painted('echo: Begin reading here', seed);
    await readTail('The initial transcript is visible and readable', 'echo: Begin reading here', seed);
    await draft.focus();
    const baseline = await request('Baseline reply');
    await painted('echo: Baseline reply', baseline);
    await reading('An unobscured, focused, following session acknowledges an ordinary new result', 'echo: Baseline reply', baseline);

    await panel.getByRole('button', { name: 'Edwin', exact: true }).click();
    await editor.waitFor();
    const covered = await request('Covered reply');
    await painted('echo: Covered reply', covered);
    check('A result painted behind the prompt editor stays unread',
      await editor.isVisible() && !await visible('echo: Covered reply') && (await find())!.seenSeq < covered);
    const back = editor.getByRole('button', { name: 'Back', exact: true });
    // The command closes its calling Edwin frame on the next turn. Give focus
    // to the file after the trusted click but before that callback runs.
    await back.evaluate(b => b.addEventListener('click', () =>
      document.querySelector<HTMLElement>('#v-editor-layout .layout-group .ed-input')!.focus(), { once: true }));
    await back.click();
    await editor.waitFor({ state: 'detached' });
    check('Closing the prompt editor does not take subsequent typing away from a newly focused file',
      await fileInput.evaluate(e => e === document.activeElement));
    await readTail('Reading the uncovered result acknowledges it', 'echo: Covered reply', covered);

    const history = Array.from({ length: 90 }, (_, i) => `Past row ${i}`).concat('Baseline tail').join('\n');
    const historyHead = await request(history);
    await painted('Baseline tail', historyHead);
    await readTail('The end of the long transcript can be read before scrolling back', 'Baseline tail', historyHead);
    await draft.focus();
    const first = () => view.locator('.ln').first().getAttribute('data-o').then(Number);
    const tailStart = await first();

    await view.hover(); await p.mouse.wheel(0, -1800);
    assert.ok(await until(async () => await first() < tailStart && await visible('Past row'), 2500),
      'The wheel must show older history: ' + JSON.stringify(await picture()));
    const scrolled = await request('Offscreen reply');
    await painted('echo: Offscreen reply', scrolled);
    check('A result painted below scrollback stays unread even with focus inside the session',
      await visible('Past row') && !await visible('echo: Offscreen reply') &&
      await draft.evaluate(el => document.activeElement === el) && (await find())!.seenSeq < scrolled);
    await readTail('Returning to the latest result acknowledges it', 'echo: Offscreen reply', scrolled);

    await p.evaluate(() => window.__canvas.openView('canvas'));
    await p.reload();
    await p.waitForFunction(sid => window.__canvas?.BOOTED && window.__perf?.frame?.online && window.__canvas.SESS[sid]?.alive, sid);
    const restored = await request('Restored panel reply');
    await p.evaluate(file => window.__canvas.openView('editor-layout', { kind: 'file', path: file }), file);
    await fileInput.focus();
    await painted('echo: Restored panel reply', restored);
    check('Restoring an expanded session while working in a file does not acknowledge the result',
      await reader.isVisible() && await fileInput.evaluate(el => document.activeElement === el) &&
      (await find())!.seenSeq < restored);
    await readTail('Reading the restored result acknowledges it', 'echo: Restored panel reply', restored);
  } finally {
    await p.close();
    fs.rmSync(dir, { recursive: true, force: true });
    await api(`/sessions/${sid}?forget=true`, 'DELETE').catch(() => {});
  }
});
