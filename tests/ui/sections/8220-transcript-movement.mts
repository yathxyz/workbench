import { section } from '../shared.mts';
import { measureTranscriptMovement } from '../transcript-movement.mts';

await section('20,000-line Edwin transcript movement', async () => {
  // Sample each movement repeatedly; scheduler/paint latency is a reported measurement,
  // not a timing assertion against the load on the machine running the functional suite.
  const { workload, open, keys } = await measureTranscriptMovement(2, 5);
  console.log('20,000-line Edwin transcript:', JSON.stringify({ workload, open, keys }));
});
