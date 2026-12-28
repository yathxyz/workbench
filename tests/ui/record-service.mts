import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { startBrain } from './brain.mts';
import { ORIGIN, harnessCtl } from './daemon.mts';
import { TMP } from './shared.mts';

/** Whether Records or the backlinks ask this. Agents reads lists of its own on every board (N115). */
export const ofRecords = (address: string): boolean => {
  const { pathname, searchParams } = new URL(address);
  return pathname.includes('/api/brain/show/') || pathname.endsWith('/api/brain/find') && searchParams.get('cut') === '240';
};

// Exercise the real Workbench proxy and its credential loader; the only upstream
// is this section's loopback fixture. Never borrow the developer's second-brain config.
export async function withRecordService(run: (f: Awaited<ReturnType<typeof startBrain>>) => Promise<void>): Promise<void> {
  const dir = fs.mkdtempSync(path.join(TMP, 'records-'));
  const token = randomBytes(32).toString('hex'), tokenFile = path.join(dir, 'token'), ownerFile = path.join(dir, 'owner');
  const f = await startBrain(token, new URL(ORIGIN).hostname);
  try {
    fs.writeFileSync(tokenFile, token + '\n', { mode: 0o400, flag: 'wx' });
    fs.writeFileSync(ownerFile, f.ownerToken + '\n', { mode: 0o400, flag: 'wx' });
    const on = await harnessCtl('brain ' + JSON.stringify({ url: f.url, cardsUrl: f.url, tokenFile, acknowledgeTokenFile: ownerFile }));
    if (on?.event !== 'restarted' || on.what !== 'brain') throw new Error('harness did not enable synthetic second-brain');
    await run(f);
  } finally {
    try {
      const off = await harnessCtl('brain off');
      if (off?.event !== 'restarted' || off.what !== 'brain') throw new Error('harness did not disable synthetic second-brain');
    } finally { await f.close(); fs.rmSync(dir, { recursive: true, force: true }); }
  }
}
