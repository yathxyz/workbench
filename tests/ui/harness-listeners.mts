import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { H } from './daemon.mts';
import { forwardCaddy } from './forwarder.mts';
import { HARNESS, ROOT, check } from './shared.mts';

// Keep the first harness serving while another uses a different address in Linux's
// 127/8. Its browser connections normally arrive from the route's *default* loopback.
const octets = new URL(H.caddy).hostname.split('.').map(Number);
octets[2] ^= 1;
const loopback = octets.join('.');
const { WB_HARNESS_TCP, ...env } = process.env;
const child = spawn('python3', ['-I', HARNESS, '--forwarder', '--no-edit', '--web-root', ROOT!], {
  env: { ...env, WB_HARNESS_LOOPBACK: loopback }, stdio: ['pipe', 'pipe', 'pipe'],
});
const done = once(child, 'close');
let log = ''; child.stderr.on('data', data => { log += data; });
let fwd;
try {
  const other = await forwardCaddy<{ caddy: string; caddySocket: string; notesDir: string }>(child, () => log);
  fwd = other.fwd;
  const runs = [H, other.info];
  const targets = async () => Promise.all(runs.map(async run =>
    (await (await fetch(run.caddy + '/api/info', { signal: AbortSignal.timeout(10000) })).json()).notes));
  const before = await targets();
  const restarted = once(other.lines, 'line', { signal: AbortSignal.timeout(20000) });
  child.stdin.write('brain off\n'); // acknowledged only after the new wb-web is ready
  const [line] = await restarted;
  const after = await targets();
  check('parallel browser origins on different loopback addresses keep reaching their own wb-web across restart',
    JSON.parse(line).event === 'restarted' && new URL(other.info.caddy).hostname === loopback &&
    runs[0].notesDir !== runs[1].notesDir && runs.every((run, i) => before[i] === run.notesDir && after[i] === run.notesDir));
} finally { fwd?.close(); child.stdin.end(); await done; }
