import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import type net from 'node:net';
import path from 'node:path';
import type { BrowserContext, Page } from 'playwright-core';
import { check, fail, state, until, watchErrors } from './shared.mts';
import { forwardCaddy } from './forwarder.mts';
import { startSocketFixtures } from './native-socket.mts';

// Test base URL without a trailing slash. The actual origin used for Host/Origin checks is H.caddy.
export let ORIGIN: string;
export const EXIT_HUB = 'the Workbench hub restarted';   // app.js EXIT_TEXT.hub_restart

// After the forwarder handshake the harness reports its info, then one {event, what} per control on stdin.
/* The harness's info line (harness.py info()) and its answers to control lines. */
interface UiFolderDaemon { origin: string; base: string; sameOriginBase: string; socket: string; token: string; host: string; home: string }
interface UiHarnessInfo { web: string; caddy: string; mount: string; mountAlias: string; folder?: UiFolderDaemon; caddySocket: string; caddyConfigDir: string; hubSocket: string; webSocket: string; editSocket: string | null; caddyAdmin: string; stateDir: string; boardsDir: string; notesDir: string; host: string; boardFile: string; api: string; apiTokenFiles: { near: string; far: string }; apiHosts: { near: string; far: string } }
interface UiHarnessEvent { event: string; what: string }
const hEvents: UiHarnessEvent[] = [];
let harness: ChildProcessWithoutNullStreams;
export let H: UiHarnessInfo;
export let ctx: BrowserContext;
export let hlog = '';

// Harness controls: SIGHUP restarts wb-web; stdin lines "stop hub" / "start hub" (M1-N, acknowledged on stderr too),
// "stop edit" / "start edit" / "restart edit" (edwind) and "board FILE" (install a board file), each answered with one
// JSON event line on stdout: harnessCtl resolves with that event.
const harnessSays = (text: string, from?: number) => until(() => hlog.indexOf(text, from) >= 0, 20000);
export const harnessCtl = (line: string) => { const n = hEvents.length; harness.stdin.write(line + '\n'); return until(() => hEvents[n] as UiHarnessEvent | undefined, 30000); };
export const hubCtl = (verb: 'stop' | 'start') => { const from = hlog.length; harness.stdin.write(verb + ' hub\n'); return harnessSays(`harness: wb-hub ${verb === 'stop' ? 'stopped' : 'started'}`, from); };
export async function webRestart() { const from = hlog.length; harness.kill('SIGHUP'); return harnessSays('harness: wb-web restarted', from); }

const FWD = { down: false, socks: new Set<net.Socket>() };

export const netCut = () => { FWD.down = true; for (const s of FWD.socks) s.destroy(); FWD.socks.clear(); };
export const netBack = () => { FWD.down = false; };
export const api = (p: string, init: RequestInit & { headers?: Record<string, string> } = {}) => fetch(ORIGIN + p, { ...init, headers: { Origin: H.caddy, ...init.headers } });
export const boardFile = (): Board | undefined => { const f = fs.readdirSync(H.boardsDir).find(x => x.endsWith('.json')); return f && JSON.parse(fs.readFileSync(path.join(H.boardsDir, f), 'utf8')); };
export const sessions = async (): Promise<SessionSummary[]> => (await (await api('/api/sessions')).json()).sessions || [];
// Test-owned processes outlive their cards; tear them down explicitly between sections.
export async function forgetFixtureSession(sid: string): Promise<void> {
  const token = fs.readFileSync(H.apiTokenFiles.near, 'utf8').trim();
  const res = await fetch(`${H.api}/v1/sessions/${encodeURIComponent(sid)}?forget=true`, { method: 'DELETE', headers: { Authorization: 'Bearer ' + token } });
  if (!res.ok && res.status !== 404) throw new Error(`Could not forget test session ${sid}: ${res.status}`);
}

type UiPtyOpen = Extract<PtyClientMsg, { t: 'open' }>; type UiAcpOpen = Extract<AcpClientMsg, { t: 'open' }>;
/* A request of the daemon phase (REQ), and a socket's first open and hello, with an /acp socket's frames (WSL). */
interface UiReqLog { r: import('playwright-core').Request; m: string; url: string; h: Record<string, string>; t: number }
interface UiSocketLog { url: string; p: import('playwright-core').Page; t: number; open: (Partial<UiPtyOpen & UiAcpOpen> & { t: 'open'; id: string }) | null; hello: (Partial<Extract<PtyServerMsg, { t: 'hello' }> & Extract<AcpServerMsg, { t: 'hello' }>> & { t: 'hello' }) | null; helloT?: number; closed: number | null; sent: AcpClientMsg[]; recv: AcpServerMsg[] }
export const REQ: UiReqLog[] = [], WSL: UiSocketLog[] = [];
const recordRequest = (r: import('playwright-core').Request) => REQ.push({ r, m: r.method(), url: r.url(), h: r.headers(), t: Date.now() });
export const status = async (e: UiReqLog) => (await e.r.response().catch(() => null))?.status();
export const puts = (since = 0) => REQ.filter(e => e.m === 'PUT' && e.url === ORIGIN + '/api/board' && e.t >= since);

// Attach once for the entire daemon phase; N11 reads the accumulated requests and sockets.
export async function startDaemon(child: ChildProcessWithoutNullStreams) {
  harness = child;
  hEvents.length = REQ.length = WSL.length = 0;
  hlog = '';
  harness.stderr.on('data', d => { hlog += d; });
  const { fwd, info, lines } = await forwardCaddy<UiHarnessInfo>(child, () => hlog, FWD);
  H = info;
  fwd.once('close', await startSocketFixtures(info));
  lines.on('line', line => hEvents.push(JSON.parse(line)));
  ORIGIN = H.caddy + H.mount;

  const agents: string[] = ((await (await api('/api/info')).json()).agents || []).map((a: { name: string }) => a.name);
  state.STUB = agents.includes('stub'); state.STUCK = agents.includes('stuck'); state.RECONNECT = agents.includes('reconnect');
  ctx = await state.browser.newContext(daemonPageOptions);
  ctx.on('request', recordRequest);
  return fwd;
}

// Service workers are blocked so page.route sees every request.
const daemonPageOptions = { viewport: { width: 1500, height: 950 }, serviceWorkers: 'block' } as const;
interface DaemonPageOptions { isolated?: boolean; /* An isolated page may stand in a time zone of its own. */ timezoneId?: string }

/* A browser context of its own, for a section that wants two tabs sharing storage and nothing else. */
export const newDaemonContext = (): Promise<BrowserContext> => state.browser.newContext(daemonPageOptions);

export async function newDaemonPage({ isolated, timezoneId }: DaemonPageOptions = {}): Promise<Page> {
  // Playwright's page.clock installs on the entire context, including future pages.
  // Browser.newPage owns its context, so closing the fixture page also removes its clock.
  const p = isolated ? await state.browser.newPage({ ...daemonPageOptions, timezoneId }) : await ctx.newPage();
  if (isolated) p.on('request', recordRequest);
  watchErrors(p); record(p);
  return p;
}

// Each socket's first open and first hello, into WSL; an /acp socket also keeps every frame (sent, recv).
export function record(p: import('playwright-core').Page): void {
  p.on('websocket', ws => {
    const w: UiSocketLog = { url: ws.url(), p, t: Date.now(), open: null, hello: null, closed: null, sent: [], recv: [] }, acp = w.url.endsWith('/acp'); WSL.push(w);
    ws.on('framesent', f => { let m: PtyClientMsg | AcpClientMsg; try { m = JSON.parse(f.payload as string); } catch { return; } if (acp) w.sent.push(m as AcpClientMsg); if (!w.open && m.t === 'open') w.open = m; });
    ws.on('framereceived', f => { let m: PtyServerMsg | AcpServerMsg; try { m = JSON.parse(f.payload as string); } catch { return; } if (acp) w.recv.push(m as AcpServerMsg); if (!w.hello && m.t === 'hello') { w.hello = m; w.helloT = Date.now(); } });
    ws.on('close', () => { w.closed = Date.now(); });
  });
}
export async function dpage(boot = true, options?: DaemonPageOptions): Promise<Page> {
  const p = await newDaemonPage(options);
  await p.goto(ORIGIN + '/');
  if (boot) await until(() => p.evaluate(() => window.__canvas?.BOOTED));
  if (boot) await until(() => p.evaluate(() => window.__perf?.frame?.ready), 30000);   // the Scheme boot blocks the tab's main thread
  return p;
}

export async function checkEdwinConsole(path = '/edwin/') {
  const p = await newDaemonPage({ isolated: true });
  try {
    const rootFile = '/browser/root-console.txt';
    if (!H.mount) await p.addInitScript(file => {
      localStorage.setItem('wb-device', 'root-console-device');
      localStorage.setItem('lmacs:file:root-console.txt', 'Legacy Browser file\n');
      localStorage.setItem('edwin:layout:layout-root-console', JSON.stringify({
        version: 2, source: location.origin, selected: 0,
        tabs: [{ name: 'Root console', selected: 0, history: [],
          root: { buffer: { kind: 'file', name: file }, point: 4, start: 0, hscroll: 0, previous: [] } }],
      }));
      sessionStorage.setItem('wb-edwin-console-pending', 'null');
    }, rootFile);
    const response = await p.goto(ORIGIN + path);
    const online = await until(() => p.evaluate(() => window.__edwin?.state === 'online' &&
      document.querySelector('#status .st')?.textContent === 'Server connected'), 30000);
    const surface = await p.evaluate(() => {
      const state = document.querySelector<HTMLElement>('#status .st');
      const frames = document.querySelectorAll('.edwin-frame[data-kind="console"]');
      return state?.dataset.state === 'online' && state.textContent === 'Server connected' && frames.length === 1 &&
        !!frames[0].querySelector('nav.ed-menubar > *') && !!frames[0].querySelector('.ln') && window.__edwin?.frame?.buffer?.name === '*scratch*';
    });
    const edit = ORIGIN.replace(/^http/, 'ws') + '/edit';
    check(`The console at ${path} comes online over the mounted edit socket and shows the scratch frame`,
      response?.ok() && online && surface && WSL.some(ws => ws.p === p && ws.url === edit));
    const owner = await p.evaluate(() => (window.Ed.sync as typeof window.Ed.sync & { sock: { owner: string } }).sock.owner);
    check(`The console at ${path} attributes shared buffers to this Workbench mount`,
      owner === (ORIGIN === new URL(ORIGIN).origin ? ORIGIN : ORIGIN + '/'), owner);
    if (!H.mount) {
      await p.locator('#who').filter({ hasText: /device root-console-device/ }).waitFor();
      const restored = await p.evaluate(async file => {
        const { L } = window, frame = window.__edwin!.frame!;
        await L.call('visit-file', [file]);
        await L.call('layout-restore', ['root-console']);
        return { text: frame.buffer.text, point: frame.point(), pending: sessionStorage.getItem('wb-edwin-console-pending') };
      }, rootFile);
      check('Root console still reads the existing device, Browser file, layout and pending handoff keys',
        restored.text === 'Legacy Browser file\n' && restored.point === 4 && restored.pending === null, restored);
    }
  } finally { await p.close(); }
}
export const ptyOf = (p: import('playwright-core').Page, id?: string | null, since = 0) => WSL.filter(w => w.p === p && w.url.endsWith('/pty') && w.t >= since && (!id || w.open?.id === id));
export const termText = (p: import('playwright-core').Page, id: string) => p.evaluate((id): string => { const b = window.__canvas.live[id]?.term?.buffer.active; if (!b) return ''; const out = []; for (let i = 0; i < b.length; i++) out.push(b.getLine(i).translateToString(true)); return out.join('\n'); }, id);
export async function newTerm(p: import('playwright-core').Page, name: string): Promise<string> {   // a pty card made in the page, so it spawns; resolves once its shell answered
  const id = await p.evaluate(name => window.__canvas.addNode({ kind: 'term', backend: 'pty', name, x: 200, y: 200, w: 640, h: 300, env: {} }).id, name);
  await until(() => ptyOf(p, id).some(w => w.hello));
  return id;
}
export const typeIn = (p: import('playwright-core').Page, id: string, s: string) => p.evaluate(({ id, s }) => window.__canvas.live[id].backend.input(s), { id, s });
export const moveCard = (p: import('playwright-core').Page, dx = 40) => p.evaluate(dx => { const C = window.__canvas, n = Object.values<BoardNode>(C.S.nodes).find(n => n.kind === 'buffer')!; C.moveTree(n, dx, 0); C.dirty(); return { id: n.id, x: n.x }; }, dx);
// Every change of the page is on disk: none in flight, none still inside the 500 ms save debounce (unsaved).
/* Waits until the page has saved its board. One that does not is a fault of its own, so it says so here and not in a later step. */
export async function settled(p: Page): Promise<true> {
  const saved = () => p.evaluate(() => { const C = window.__canvas, s = C.SAVE; return !s.busy && !s.pending && !C.unsaved(); });
  if (await until(saved, 8000)) return true;
  const { busy, pending, paused, err } = await p.evaluate(() => window.__canvas.SAVE), bar = await barOf(p);
  throw new Error(`the board is not saved: ${JSON.stringify({ busy, pending, paused, err, bar: bar.hidden ? null : bar.text })}`);
}
/* `settled` for a `finally`: it records the failure, so that it neither hides the first error nor skips the rest of the cleanup. */
export const tidied = (p: Page) => settled(p).catch(e => fail('cleanup: the page saved its board', e.message));
export const barOf = (p: import('playwright-core').Page) => p.evaluate(() => { const b = document.querySelector<HTMLElement>('#bar')!; return { hidden: b.hidden, key: b.dataset.key, text: b.querySelector('.msg')!.textContent }; });
export const palLabels = (p: import('playwright-core').Page) => p.evaluate(() => [...document.querySelectorAll('#pal-list .pi .l')].map(x => x.textContent));
// The one place a page's text is read for an assertion: the board's pageText (the replica text).
export const pageText = (p: import('playwright-core').Page, id: string) => p.evaluate((id): string => window.__canvas.pageText(id), id);

export const boardState = (p: Page) => p.evaluate(() => ({ view: document.body.dataset.view, palette: !document.getElementById('palette')!.hidden, tree: document.body.classList.contains('tree-open'),
  dock: document.body.classList.contains('side-open'), leader: !document.getElementById('which-key')!.hidden }));
