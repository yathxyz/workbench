import { newDaemonPage, ORIGIN } from '../daemon.mts';
import { routeSocket } from '../native-socket.mts';
import { check, section, TMP, until } from '../shared.mts';

await section('ACP input provenance and process confirmation', async () => {
  const p = await newDaemonPage({ isolated: true });
  const epoch = 41, sid = 'operation-boundaries';
  const confirmed: { forget: boolean; epoch?: number }[] = [];
  try {
    await p.route('**/api/board', r => r.request().method() === 'GET'
      ? r.fulfill({ json: { v: 5, nodes: {}, edges: [], strokes: [], shapes: [], views: {}, cam: { x: 0, y: 0, z: 1 } }, headers: { etag: '"operations"' } })
      : r.fulfill({ status: 204 }));
    // The test endpoint only records frames; it has no upstream or process to end.
    await routeSocket(p, /\/acp$/, ws => ws.onMessage(raw => {
      const m: AcpClientMsg = JSON.parse(String(raw));
      if (m.t === 'kill') { confirmed.push({ forget: m.forget, epoch: m.epoch }); return; }
      if (m.t !== 'open') return;
      const info: AcpInfo = { sid: m.id, kind: 'acp', host: 'fixture', createdAt: epoch, updatedAt: epoch, alive: true,
        viewers: 1, cwd: TMP, fault: null, state: 'idle', acp: { agent: 'stub', agentSessionId: 'fixture', activity: 'none',
          pending: [], revivable: true, headSeq: 1, seenSeq: 1, last: null, modeId: null, title: null } };
      for (const msg of [{ t: 'hello', status: 'attached', head: 1, from: 1, reset: false, info },
        { t: 'ev', ev: { e: 'notice', seq: 1, ts: epoch, level: 'info', text: 'Routed fixture notice' } },
        { t: 'replayed', head: 1, truncated: false }]) ws.send(JSON.stringify(msg));
    }));
    await p.goto(ORIGIN + '/'); await p.bringToFront();
    await p.waitForFunction(() => window.__canvas?.BOOTED && window.__canvas.FR.ready);
    const mount = async (id: string) => {
      await p.evaluate(({ id, cwd }) => {
        const c = window.__canvas; c.setView('canvas');
        c.addNode({ id, name: id, kind: 'acp', cwd, agent: 'stub', _spawn: false, x: 220, y: 180, w: 550, h: 450 });
        c.jumpNode(c.S.nodes[id]);
      }, { id, cwd: TMP });
      await p.waitForFunction(id => window.__canvas.live[id]?.backend.replayed, id);
    };
    await mount(sid);
    const notice = await p.evaluate(id => {
      const b = window.__canvas.live[id].backend, seq = b.seq;
      const data = JSON.stringify({ t: 'ev', ev: { e: 'notice', seq: seq + 1, ts: 42, level: 'info', text: 'Synthetic fixture notice' } });
      b.ws.dispatchEvent(new MessageEvent('message', { data }));
      return { seq: b.seq, before: seq, text: b.text() };
    }, sid);
    check('An ACP reader shows a routed notice but ignores an untrusted notice on the same socket', notice.seq === notice.before &&
      notice.text.includes('Routed fixture notice') && !notice.text.includes('Synthetic fixture notice'), notice);

    const dialog = p.getByRole('dialog'), cancel = dialog.getByRole('button', { name: 'Cancel', exact: true });
    for (const op of ['restart', 'end'] as const) {
      const label = op === 'restart' ? 'Start new session' : 'Kill session';
      // Fail closed on the reviewed implementation: never write anything while asking for confirmation.
      const writes = await p.evaluate(({ id, op }) => {
        const b = window.__canvas.live[id].backend, ws = b.ws as WebSocket, original = ws.send; let writes = 0;
        ws.send = () => { writes++; };
        try { b[op](); return writes; } finally { ws.send = original; }
      }, { id: sid, op });
      const offered = await dialog.getByRole('button', { name: label, exact: true }).isVisible();
      if (offered) await cancel.press('Enter');
      check(`Public ACP ${op} asks once and cancelling sends nothing`, offered && !writes && !await dialog.count() && !confirmed.length, { offered, writes });
    }
    for (const op of ['end', 'restart'] as const) {
      const id = sid + '-' + op; await mount(id);
      if (op === 'end') await p.locator(`.node[data-id="${id}"] .session-kill`).click();
      else await p.evaluate(id => window.L.call('wb-agent-restart', [id]), id);
      await dialog.getByRole('button', { name: op === 'end' ? 'Kill session' : 'Start new session', exact: true }).press('Enter');
      const received = await until(() => confirmed.find(m => m.forget === (op === 'restart')), 3000);
      check(`The native ${op} control confirms the displayed epoch exactly once`, received?.epoch === epoch &&
        confirmed.filter(m => m.forget === (op === 'restart')).length === 1 && !await dialog.count(), confirmed);
    }
  } finally { await p.close(); }
});
