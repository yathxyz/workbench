import { check, section, until } from '../shared.mts';
import { dpage, forgetFixtureSession, netBack, netCut, newTerm, ptyOf, sessions, settled } from '../daemon.mts';

await section('remove while reconnecting', async () => {
  const P = await dpage();
  let fixture: string | undefined;
  try {
    const id = fixture = await newTerm(P, 'keep shell');
    const original = await until(async () => (await sessions()).find(s => s.sid === id && s.alive));
    if (!original) throw new Error('test shell did not start');
    netCut();
    const waiting = await until(() => P.evaluate(id => window.__canvas.live[id]?.el.classList.contains('net-wait'), id), 8000);
    await P.evaluate(id => window.L.call('wb-card-remove', [id]), id);
    netBack();
    const removed = await P.evaluate(id => !window.__canvas.S.nodes[id], id);
    if (!removed) throw new Error('card removal did not run while offline');
    await P.evaluate(() => window.L.call('wb-selection-undo-remove'));
    const attached = await until(() => ptyOf(P, id).find(w => w.open?.spawn === false && w.hello?.epoch === original.createdAt && !w.closed));
    const kept = (await sessions()).some(s => s.sid === id && s.alive && s.createdAt === original.createdAt && s.pty?.pid === original.pty?.pid);
    check('Removing a reconnecting shell leaves the process running and undo attaches to that exact process', waiting && attached && kept);
    await P.evaluate(id => window.L.call('wb-card-remove', [id]), id);
    await settled(P);
  } finally {
    netBack();
    try { if (fixture) await forgetFixtureSession(fixture); } finally { await P.close(); }
  }
});
