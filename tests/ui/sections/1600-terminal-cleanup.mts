import { check, section, state, until } from '../shared.mts';
import { forgetFixtureSession, ptyOf, sessions, settled } from '../daemon.mts';

const { T, tid, A } = state;

await section('cleanup', async () => {
  const faults: string[] = []; T.on('pageerror', e => faults.push(e.message));
  await T.bringToFront();
  const attached = ptyOf(T, tid).findLast(w => w.hello && !w.closed);
  // A non-resumed PTY snapshot resets its terminal. Resize and close it in the same
  // task to put removal before the reset's viewport RAF, without depending on timing.
  await T.evaluate(async id => {
    const C = window.__canvas, t = C.live[id].term;
    t.reset(); t.resize(t.cols + 1, t.rows + 1); C.removeNode(id);
    await new Promise<void>(r => requestAnimationFrame(() => r()));
  }, tid!);
  const detached = await until(() => attached?.closed);
  const retained = (await sessions()).some(s => s.sid === tid && s.alive && s.createdAt === attached?.hello?.epoch);
  check('Closing a just-reset and resized terminal detaches it without a viewport error or ending its process',
    detached && retained && !await T.locator(`.node[data-id="${tid}"]`).count() && !faults.length, faults.join('\n'));
  await settled(T); await T.close(); await A.close();
  if (tid) await forgetFixtureSession(tid);
});
