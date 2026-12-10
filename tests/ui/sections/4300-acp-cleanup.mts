import { section, state } from '../shared.mts';
import { forgetFixtureSession, settled } from '../daemon.mts';
import { reportStubSkips } from '../acp.mts';

if (state.STUB) await section('acp cleanup', async () => {
  await state.AP.evaluate((id: string) => window.__canvas.removeNode(id), state.AID);
  await settled(state.AP);
  await forgetFixtureSession(state.AID);
});
else reportStubSkips();
await state.AP?.close();
