// Frontend checks in headless Chromium (DESIGN §9.5, 30 §10, DELTA-1 §A.5 and §B.6).
//
//   WB_PLAYWRIGHT=<playwright>/index.mjs WB_HARNESS=tests/harness.py node tests/ui.mts <web-root> [section-number ...]
//
// <web-root> (or $WB_WEB_ROOT) is the built web output (`nix build .#workbench-web`: web/ plus vendor/ and fonts/). The
// harness takes wb-hub, edwind, wb-web, wb-fake-acp and caddy from PATH (edwind falls back to $EDWIND_MAIN under
// node); the Caddy configs for the expired and login-page modes sit next to it in caddy/. Served pages are Edwin frames
// (edwind spec R9.21): the page's text is read through the board's pageText, the frame's DOM through the Q map, and the
// 'frames' section drives two tabs, presence, an edwind restart, the offline notice, page adoption, the frame cap,
// the console page and agent tools (R16.9-R16.11). A separate harness omits editSocket for read-only pages.
// Each check prints ok, FAIL or skip. The exit status is 0 only when every check ran and passed, some of them perhaps
// only in the repeat of their section (ui/repeat.mts); the last line says so.
//
// Each phase starts wb-web on a fresh board. The harness's Caddy listens only on a unix socket. A forwarder at its
// publicOrigin joins the browser to it and drops connections from every other local user, who would otherwise
// reach a shell through the proxy secret Caddy adds. The harness runs without WB_HARNESS_TCP so N6 can cut the forwarder.
// Add a UI check in ui/sections/ as NNNN-short-name.mts. Pick any unused four-digit
// prefix after its dependencies and before 9000; 9000 and up are for final checks.
// Pass numbered sections after the web root to run just those sections on a fresh editable board, or the name of a phase.
// WB_UI_ONCE=1 repeats nothing, so that every failure counts.
// WB_UI_PREFIX=1 runs the focused mounted deployment; add section numbers to select others for debugging.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { HARNESS, ROOT, TMP, check, errors, fail, loadSection, outside, runs, sectionFiles, skips, state } from './ui/shared.mts';
import { hlog, startDaemon } from './ui/daemon.mts';
import { finish } from './ui/repeat.mts';

if (!ROOT || !HARNESS) { console.error('usage: WB_PLAYWRIGHT=… WB_HARNESS=tests/harness.py node tests/ui.mts <web-root> [section-number ...]'); process.exit(2); }
// View changes save the board, including any geometry settled during reload. Give the
// warm-cache section its own harness rather than changing the fresh-install and adoption fixtures.
const sections = sectionFiles(new URL('./ui/sections/', import.meta.url));
const warm = new URL('./ui/sections/0001-warm-shell-views.mts', import.meta.url);
const mountedBoardState = new URL('./ui/sections/0105-mounted-board-state.mts', import.meta.url);
function numbered(number: string) {
  const file = /^\d{4}$/.test(number) && sections.find(file => file.pathname.split('/').at(-1)?.startsWith(number + '-'));
  if (!file) { console.error(`Unknown UI section: ${number}`); process.exit(2); }
  return file;
}
const chosen = process.argv.slice(3);
const { chromium } = await import(process.env.WB_PLAYWRIGHT || 'playwright') as typeof import('playwright-core');
// The artifact-policy fixture's positive ICE control uses only loopback UDP.
const browser = state.browser = await chromium.launch({ args: ['--allow-loopback-in-peer-connection'] });
let crashed = false; browser.once('disconnected', () => { crashed = true; });
process.on('uncaughtException', e => { console.log('UNCAUGHT', e); process.exit(2); });   // the harness stops when our end of its stdin closes
const { WB_HARNESS_TCP, ...harnessEnv } = process.env;
const prefixed = process.env.WB_UI_PREFIX === '1', prefixArgs = ['--api', '--prefix'];
const whole: readonly (readonly [string, readonly string[], readonly URL[]])[] = prefixed ? [
  ['mounted warm-cache', prefixArgs, [warm]],
  ['mounted core', prefixArgs, [
    ...['0100', '0200', '1100', '4500', '4600', '6402', '6411', '6424', '6432'].map(numbered),
    mountedBoardState,
    numbered('8150'), // Records state and configured second-brain reads are mount-local.
    new URL('./ui/prefix.mts', import.meta.url),
  ]],
] : [
  ['read-only', ['--no-edit'], [new URL('./ui/harness-listeners.mts', import.meta.url), new URL('./ui/read-only.mts', import.meta.url)]],
  ['board', [], [new URL('./ui/board.mts', import.meta.url)]],
  ['warm-cache', ['--api'], [warm]],
  ['sections', ['--api'], sections.filter(file => file.href !== warm.href && file.href !== mountedBoardState.href)],
];
const phases = !chosen.length ? whole : whole.some(([phase]) => phase === chosen[0]) ? whole.filter(([phase]) => chosen.includes(phase))
  : [['selected sections', prefixed ? prefixArgs : ['--api'], chosen.map(numbered)] as const];
for (const [phase, args, files] of phases) {
  const child = spawn('python3', ['-I', HARNESS, '--forwarder', '--web-root', ROOT, ...args], { stdio: ['pipe', 'pipe', 'pipe'], env: harnessEnv });
  const done = once(child, 'close');
  const forwarder = await startDaemon(child);
  try {
    for (const file of files) await loadSection(file);
  } finally {
    for (const context of browser.contexts()) await context.close();
    forwarder.close(); child.stdin.end();
    const [code] = await done;
    check(`${phase} harness stopped cleanly`, code === 0, hlog);
  }
}
check('the browser did not crash', !crashed);
await browser.close();
// serviceWorkers: 'block' is an init script that touches navigator.serviceWorker in every frame; in a sandboxed web or
// artifact frame without allow-same-origin that read throws. The error is Playwright's, not the page's.
const realErrors = errors.filter(e => !/favicon|net::ERR|Failed to load resource|WebSocket connection to|Refused to (connect|frame|load|execute the redirect specified via '<meta http-equiv='refresh')|Content Security Policy|Unrecognized Content-Security-Policy directive 'webrtc'|manifest|sw\.js|ERR_FILE_NOT_FOUND|Failed to read the 'serviceWorker' property from 'Navigator'|^console: Blocked opening '[^']*' in a new window because the request was made in a sandboxed frame whose 'allow-popups'|^console: Blocked (?:script execution in 'about:srcdoc' because the document's|form submission to '[^']*' because the form's) frame is sandboxed/.test(e));
check('no page errors', realErrors.length === 0, realErrors.slice(0, 6).join('\n'));
if (chosen.length === 1) for (const run of runs) if (!run.checks.size && !run.failed.length) fail(`${run.name} ran no check when chosen`);
const clean = !skips.length && ![outside, ...runs].some(run => run.failed.length);
if (!clean) console.log(hlog.slice(-1500));
const argFor = (name: string) => name.match(/^\d{4}(?=-)/)?.[0] ?? whole.find(([, , files]) => files.some(file => file.pathname.endsWith('/' + name)))![0];
const status = await finish(chosen.length || process.env.WB_UI_ONCE ? undefined : argFor);
if (clean) fs.rmSync(TMP, { recursive: true, force: true });
process.exit(status);
