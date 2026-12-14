import { routeSocket } from '../../native-socket.mts';
import type * as TailPw from 'playwright-core';
import { check, section, until, watchErrors } from '../../shared.mts';
import { ctx, ORIGIN } from '../../daemon.mts';
import { acpIdle } from '../../acp.mts';
import type { N78Fixture } from './fixtures.mts';

export default async function run({ sid, ids, edwin, composer, reader, log }: N78Fixture) {
  await section('N78 fallback journal', async () => {
    const P = await ctx.newPage(); watchErrors(P);
    let edit: { socket: TailPw.WebSocketRoute; release(): void } | undefined;
    let holdWelcome = edwin, online = true;
    try {
      await routeSocket(P, /\/edit$/, socket => {
        if (!online) { socket.close({ code: 1011 }); return; }
        const server = socket.connectToServer(), held: (string | Buffer)[] = [];
        // Client frames still go straight to edwind. Hold only replies, including welcome,
        // while the same local Edwin image is already handling the composer's keys.
        server.onMessage(frame => {
          if (holdWelcome) held.push(frame);
          else socket.send(frame);
        });
        edit = { socket, release() {
          holdWelcome = false;
          for (const frame of held) socket.send(frame);
          held.length = 0;
        } };
      });
      await P.goto(ORIGIN + '/'); await P.waitForFunction(() => window.__canvas?.BOOTED);
      await P.waitForFunction(sid => !!window.__canvas.SESS[sid], sid);
      await P.evaluate(sid => window.__canvas.openView('agents', { kind: 'session', sid }), sid);
      const dom = P.locator(log), input = P.locator(composer);
      if (!await acpIdle(P, '$agents')) throw new Error('N78 DOM viewer did not finish replay');
      const initial = (await dom.textContent())?.includes('echo: n78 original conversation');
      await input.fill('n78 DOM journal'); await input.press('Enter');
      const reply = await until(async () => (await dom.textContent())?.includes('echo: n78 DOM journal'));
      check('N78: before edwind connects, the DOM journal replays and local Edwin keys send a new prompt',
        initial && reply && !await P.locator(reader).count() && await P.evaluate(() => !window.__canvas.FR.online));
      if (!edwin) return;
      if (!edit || !await input.evaluate(e => e === document.activeElement)) throw new Error('N78 needs a focused DOM composer before releasing edwind');
      edit.release();
      await P.waitForFunction(() => window.__canvas.FR.ready && window.__canvas.FR.online);
      const focused = await P.locator(composer).evaluate(e => e === document.activeElement);
      await P.locator(composer).press('Escape');
      const kept = await P.locator(log).count() === 1 && !await P.locator(reader).count();
      await P.evaluate(async ({ sid, other }) => {
        const c = window.__canvas;
        await c.openView('agents', { kind: 'agent-row', id: other });
        await c.openView('agents', { kind: 'session', sid });
      }, { sid, other: ids['n78-readonly'] });
      const mounted = await P.locator(reader + '.edwin-frame').elementHandle();
      check('N78: readiness does not replace the focused DOM viewer, but the next mount uses Edwin', focused && kept && !!mounted && !await P.locator(log).count());

      online = false; edit.socket.close({ code: 1011 });
      if (!await acpIdle(P, '$agents')) throw new Error('N78 remounted ACP viewer did not finish replay');
      await P.waitForFunction(() => !window.__canvas.FR.online);
      await P.fill(composer, 'n78 local reader offline'); await P.press(composer, 'Enter');
      await P.waitForFunction(() => window.__canvas.live.$agents?.backend.transcript?.buf.text.includes('echo: n78 local reader offline'));
      check('N78: the same local reader continues receiving ACP text after losing edwind',
        await mounted?.evaluate(e => e === document.querySelector('#mesh-detail .ag-reader')) && !await P.locator(log).count());
    } finally { await P.close(); }
  });
}
