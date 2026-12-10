import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { check, HARNESS, skip, state, until } from '../shared.mts';
import { H, forgetFixtureSession, hubCtl, netBack, netCut } from '../daemon.mts';
import { ACWD, acpIdle, acpNew, acpView, stubSection } from '../acp.mts';

await stubSection('N28', async () => {
  const { AP, AID } = state;
  const id = AID, before = await acpIdle(AP, id);
  if (!before?.epoch) throw new Error('N28 requires an attached original session');
  netCut();
  await until(() => AP.evaluate((id: string) => window.__canvas.live[id].el.classList.contains('net-wait'), id), 10000);
  if (!await hubCtl('stop')) { netBack(); return skip('N28', 'the harness did not acknowledge "stop hub"'); }
  fs.rmSync(H.stateDir, { recursive: true, force: true }); await hubCtl('start');
  // the same sid again, from another client: a new incarnation the card has not seen
  const r = spawnSync('python3', ['-I', path.join(path.dirname(HARNESS), 'wbctl.py'), '--hub', H.hubSocket, 'raw', JSON.stringify({ t: 'acp.open', rid: 1, sid: id, since: 0, spawn: { agent: 'stub', cwd: ACWD } })], { encoding: 'utf8', timeout: 20000 });
  netBack();
  const epoch = await until(() => AP.evaluate(({ id, old }) => {
    const advertised = window.__canvas.SESS[id]?.createdAt;
    return advertised && advertised !== old ? advertised : undefined;
  }, { id, old: before.epoch! }), 40000);
  if (!epoch || r.status) throw new Error(`No replacement advertisement: ${r.stderr}`);
  const retired = await until(async () => { const v = await acpView(AP, id); return v?.tx === 'ended' ? v : null; }, 15000);
  check('N28: wiping hub state and reusing a SID retires the card; it cannot send to the new incarnation',
    retired?.epoch === before.epoch && !retired.promptable, { old: before.epoch, replacement: epoch, card: retired?.epoch });
  await AP.evaluate(({ id, epoch }) => window.__canvas.openView('agents', { kind: 'session', sid: id, source: window.__canvas.SESS[id].host, epoch }), { id, epoch });
  const after = await acpIdle(AP, '$agents');
  check('N28: explicitly opening the replacement starts its own journal at sequence one without the old assistant turns',
    !!after && after.epoch === epoch && after.items.includes('note:agent started') && after.items.includes('note:session ready') &&
    !after.items.some(s => s.startsWith('asst:')) && before.items.some(s => s.startsWith('asst:')), { epoch: after?.epoch, items: after?.items });
  await AP.evaluate(async id => { await window.__canvas.openView('canvas'); window.__canvas.removeNode(id); }, id);
  await forgetFixtureSession(id);
  state.AID = await acpNew(AP) as string; // N29 exercises explicit restart of an owned process.
});
