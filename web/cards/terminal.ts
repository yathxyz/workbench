import { backoff, NET, netKick, SESS, WAKE } from '../board/connection';
import { dirty } from '../board/persistence';
import { INFO } from '../board/rpc';
import { activity } from '../canvas/camera';
import { updateTitle } from '../canvas/cards';
import { retag } from '../canvas/tags';
import { forgetDetachedPty, restoredAttachment, type DetachedPty } from './session-undo';
import { activeId, live, pathOf, S } from '../core/state';
import { cwdMoved, hostAuto, hostDown, hostUp, hWs, processHost, rpcFor } from '../places/filesystem';
import { meshRender } from '../views/agents';
import { VIEW } from '../views/switch';

// ------------------------------------------------------------------ backends
// Real PTY through wb-hub. The hub keeps the session alive across reloads and replays recent output.
// A real shell on the server (/pty, §3.5.1). `spawn` is true only on the first open of a card or temporary viewer
// made in this page, or on Enter on an ended or not-found shell card. Reconnects attach with `resume` (SEC-2, F-A6).
const IN_CHUNK = 262144;   // characters per `in` message: worst-case JSON escaping stays under the web's message cap
const EXIT_TEXT: Partial<Record<PtyExitReason, string>> = {
  hub_restart: 'the Workbench hub restarted: press Enter to start a new shell',
  killed: 'process killed: press Enter to start a new one',
  spawn_failed: 'could not start: press Enter to try again',
};
// Board, server or host text written into a terminal: control characters show escaped, so the text cannot rewrite the
// prompt it sits in (SEC-2), and a long value is cut with a visible mark.
function plain(s: unknown): string {
  const t = String(s).replace(/[\x00-\x1f\x7f-\x9f]/g, c => '\\x' + c.charCodeAt(0).toString(16).padStart(2, '0'));
  return t.length > 200 ? t.slice(0, 200) + '…' : t;
}
// A card's shell is a name in the hub's syntax for one (DELTA-1 §B.5); anything else on a board is never shown or sent.
export const shellName: (n: { shell?: string }) => string = n => /^[a-z0-9-]{1,32}$/.test(n.shell || '') ? n.shell! : '';

// xterm 5.5's write buffer calls parse on each parser turn, including async continuations.
// The core data entry also identifies explicit user input, which onData doesn't expose.
type XtermCore = { _core: {
  _inputHandler: { parse(data: string | Uint8Array, result?: boolean): void | Promise<boolean> };
  coreService: { triggerDataEvent(data: string, wasUserInput?: boolean): void };
} };

export class PtyBackend implements CardBackend, Wakeable {
  declare n: TermNode; declare t: XtermTerminal; declare L: LiveEntry; declare spawn: boolean; declare tries: number;
  declare resume?: { stream: number; out: number }; declare disposed?: boolean; declare timer?: number; declare waitHub: boolean;
  declare host: HostBinding; declare parked: boolean; declare final: boolean; declare helloSeen: boolean; declare ws?: WebSocket;
  declare dead?: boolean; declare exitReason?: PtyExitReason | null; declare epoch?: number; declare lost?: boolean; declare helloed?: boolean;
  declare respawning?: boolean; declare shellOffer?: boolean;
  declare attachError?: string;
  readonly viewerEpoch?: number;
  private readonly attachment?: BoardSessionAttachment | null;
  private verifiedRoute?: DetachedPty;
  private spawning = false;    // this socket has sent a spawn but has not seen its hello
  private outputEpoch = 0;
  private queuedEpoch = 0;
  private parsingEpoch = 0;   // zero is display-only, even with an open connection
  private parsing = false;
  private sentCols: number;
  private sentRows: number;
  constructor(n: TermNode, term: XtermTerminal, L: LiveEntry, viewerEpoch?: number) {
    this.viewerEpoch = this.epoch = viewerEpoch;
    this.attachment = restoredAttachment(n);
    this.n = n; this.t = term; this.L = L;
    this.spawn = viewerEpoch === undefined && this.attachment === undefined && !!n._spawn; delete n._spawn; this.tries = 0;
    this.sentCols = term.cols; this.sentRows = term.rows;
    const { _inputHandler: handler, coreService } = (term as unknown as XtermCore)._core;
    if (viewerEpoch !== undefined || n._attach) {
      const triggerDataEvent = coreService.triggerDataEvent;
      coreService.triggerDataEvent = (data, wasUserInput) => {
        // A borrowed viewer doesn't own the PTY's focus. Blur can run before
        // the host's click hides it, and DECSET 1004 also reports during parsing.
        if (!wasUserInput && (data === '\x1b[I' || data === '\x1b[O') && (viewerEpoch !== undefined || this.inputHidden)) return;
        triggerDataEvent.call(coreService, data, wasUserInput);
      };
    }
    const parse = handler.parse;
    handler.parse = (data, result) => {
      // Mark only the synchronous parser turn. Input remains separate while parsing yields.
      this.parsing = true;
      try { return parse.call(handler, data, result); }
      finally { this.parsing = false; }
    };
    term.onData(d => {
      if (!this.parsing) this.input(d);
      else if (this.parsingEpoch !== 0 && this.parsingEpoch === this.outputEpoch) this.send(d);
    });
    this.connect();
  }
  private write(d: string, epoch = 0, reset = false): void {
    if (this.queuedEpoch !== epoch || reset) {
      this.queuedEpoch = epoch;
      // The callback runs between writes even if an earlier parse yielded. CAN cancels
      // an unfinished sequence before replacing the screen (xterm.reset() does not).
      this.t.write(reset ? '\x18' : '', () => {
        this.parsingEpoch = epoch;
        if (reset) this.t.reset();
      });
    }
    if (d) this.t.write(d);
  }
  private canAct(): boolean {
    if (this.disposed || this.dead || !this.helloSeen) return false;
    if (this.viewerEpoch === undefined) {
      const attachment = this.attachment, current = attachment && this.reportedSession;
      return !current || current.alive && current.createdAt === attachment?.epoch;
    }
    const s = SESS[this.n.id];
    return s?.createdAt === this.viewerEpoch && s.alive;
  }
  private get inputHidden(): boolean {
    return this.L.viewerVisible?.() === false || !!this.n._attach && (VIEW !== 'agents' || !this.L.el.isConnected);
  }
  openMsg(): string {
    const expectedEpoch = this.viewerEpoch ?? this.attachment?.epoch;
    if (expectedEpoch !== undefined) {
      const m: Extract<PtyClientMsg, { t: 'open' }> = { t: 'open', id: this.n.id, cols: this.t.cols, rows: this.t.rows, spawn: false, expectedEpoch, resume: this.resume };
      return JSON.stringify(m);
    }
    // A hidden reconnect must not advertise a new size from a detached terminal.
    if (!this.inputHidden) { this.sentCols = this.t.cols; this.sentRows = this.t.rows; }
    const n = this.n, m: Extract<PtyClientMsg, { t: 'open' }> = { t: 'open', id: n.id, cmd: n.cmd || '', parent: n.spawnFrom || '', cwd: n.cwd || '', cols: this.sentCols, rows: this.sentRows, env: { CANVAS_NODE: pathOf(n.id), ...(n.env || {}) }, spawn: this.spawn };
    if (this.spawn && n._attach) { delete m.cmd; m.attach = n._attach; }
    if (this.spawn && shellName(n)) m.shell = n.shell;
    if (!this.spawn && this.resume) m.resume = this.resume;
    return JSON.stringify(m);
  }
  connect(): void {
    if (this.disposed) return;
    clearTimeout(this.timer); WAKE.delete(this); this.waitHub = false;
    const h = this.host = this.viewerEpoch === undefined ? processHost(this.n, !!this.attachment?.hostUrl) : null;
    if (this.attachment === null || this.attachment &&
        (h?.url === null || this.attachment.hostUrl !== h?.url || this.attachment.host !== (h ? '' : INFO?.host))) {
      this.gone(); return;
    }
    if (h?.url === null) {
      this.final = true; this.dead = true;
      this.write(`\r\n\x1b[33m[Unknown host @${plain(h.name)}: check the folder binding, then press Enter to retry.]\x1b[0m\r\n`);
      return;
    }
    if (h) { this.n.hostUrl = h.url; rpcFor(h); } else delete this.n.hostUrl;
    this.parked = false; this.final = false; this.helloSeen = false; this.spawning = false;
    const ws = this.ws = new WebSocket(hWs(h, '/pty'));
    ws.onopen = () => {
      if (this.disposed || ws !== this.ws || ws.readyState !== 1) return;
      this.sendOpen(ws); if (h) { this.tries = 0; hostUp(h); }
    };
    ws.onmessage = ev => {
      if (this.disposed || ws !== this.ws) return;
      let m: PtyServerMsg; try { m = JSON.parse(ev.data); } catch { return; }
      if (this.attachment && !this.helloSeen && m.t !== 'hello' && m.t !== 'error' && m.t !== 'gone') return;
      if (m.t === 'hello') {
        const expectedEpoch = this.viewerEpoch ?? this.attachment?.epoch;
        if (expectedEpoch !== undefined && (m.epoch !== expectedEpoch || this.attachment && m.new)) {
          ws.onmessage = null; this.gone(undefined, true); return;
        }
        this.dead = false; this.exitReason = null; this.helloSeen = true; this.spawning = false; this.tries = 0; this.epoch = m.epoch;
        this.verifiedRoute = h && this.viewerEpoch === undefined && !this.n._attach && Number.isSafeInteger(m.epoch) && m.epoch >= 0
          ? { url: h.url, sid: this.n.id, epoch: m.epoch } : undefined;
        this.outputEpoch++;
        this.final = false;   // a respawn on the socket a failed open left open is live again
        this.L?.el.classList.remove('net-wait');
        if (m.stream != null) this.resume = { stream: m.stream, out: m.out! };
        if (m.new) {
          if (this.n.adopted) { delete this.n.adopted; dirty(); }
          this.write('\x18');   // a new process cannot complete the old process's unfinished escape sequence
          if (this.lost || (this.helloed && !this.respawning)) this.write('\r\n\x1b[33m[new shell: the server had no session for this card]\x1b[0m\r\n');
        } else this.write(m.replay || '', 0, !m.resumed);   // a ring tail continues the existing screen
        this.helloed = true; this.respawning = false; this.lost = false;
      } else if (m.t === 'out') { this.write(m.d, this.helloSeen ? this.outputEpoch : 0); if (m.out != null && this.resume) this.resume.out = m.out; if (this.viewerEpoch === undefined) activity(this.n.id); }
      else if (m.t === 'fg') {
        const card = S.nodes[this.n.id] === this.n;
        if (this.n._fg !== m.comm) { this.n._fg = m.comm; if (card) retag(this.n); }
        if (m.cwd && this.n._cwdLive !== m.cwd) { this.n._cwdLive = m.cwd; if (card) cwdMoved(this.n); }
      } else if (m.t === 'exit') {
        this.forgetDetachedRoute();
        this.dead = true; this.exitReason = m.reason || null;
        const how = m.code != null ? ` with code ${m.code}` : m.signal ? ` (signal ${m.signal})` : '';
        if (this.n._attach) {
          const reason = m.reason === 'hub_restart' ? 'the Workbench hub restarted' : m.reason === 'spawn_failed' ? 'could not start the attachment' : m.reason === 'killed' ? 'the viewer was killed' : `the process exited${how}`;
          return this.attachFailed(reason);
        }
        if (this.viewerEpoch !== undefined || this.attachment) { this.write(`\r\n[Session ended${how}]\r\n`); return; }
        this.write('\r\n\x1b[2m[' + (EXIT_TEXT[m.reason] || `process exited${how}: press Enter to start a new one`) + ']\x1b[0m\r\n');
      } else if (m.t === 'gone') this.gone(m.epoch, true);
      else if (m.t === 'error') {
        if ((this.viewerEpoch !== undefined || this.attachment) && (m.code === 'stale' || m.code === 'not_found')) { this.gone(undefined, true); return; }
        if (!this.helloSeen) this.final = true;   // a failed open: the server closes 1000, nothing to reconnect to (F-A4)
        this.dead = true;
        if (this.n._attach) return this.attachFailed(m.error || 'could not open the terminal');
        if (this.viewerEpoch !== undefined || this.attachment) { this.write('\r\n[Session unavailable: ' + plain(m.error) + ']\r\n'); return; }
        if (m.code === 'not_found') {
          const env = Object.keys(this.n.env || {});   // a board's env changes what starts too (PROMPT_COMMAND, BASH_ENV)
          this.lost = true; this.write(`\r\n\x1b[33m[No session: press Enter to start ${plain(this.n.cmd || shellName(this.n) || 'a shell')}${env.length ? ' with env ' + plain(env.join(' ')) : ''}]\x1b[0m\r\n`);
        }
        else if (m.code === 'bad_request' && shellName(this.n) && INFO?.defaultShell && /^shell .* not available/.test(m.error || '')) this.offerDefault();
        else this.write('\r\n\x1b[31m' + plain(m.error) + '\x1b[0m\r\n');
      }
    };
    ws.onclose = ev => {
      if (this.disposed || ws !== this.ws) return;
      if (this.attachment && this.final) return;
      if (h) {
        hostDown(h);
        if (hostAuto(this.n)) { this.tries = (this.tries || 0) + 1; this.timer = setTimeout(() => this.connect(), Math.min(15000, 1200 * 2 ** Math.min(this.tries, 4))); }
        else { this.parked = true; this.write(`\r\n\x1b[2m[@${plain(h.name)} is unreachable. ↻ on the folder tab, or entering the workspace, reconnects.]\x1b[0m\r\n`); }
        return;
      }
      // §3.5.4: 1000/1008/1009 are final and keep the card's state; 1013 waits for the hub; the rest back off.
      if (this.final || [1000, 1008, 1009].includes(ev.code)) {
        this.final = true;
        const reason = ev.code === 1009 ? 'message too big' : ev.code === 1008 ? 'protocol error' : 'connection closed';
        if (this.n._attach) { if (!this.attachError) this.attachFailed(reason); }
        else if (this.viewerEpoch !== undefined || this.attachment) { if (!this.dead) this.write('\r\n[Session connection closed]\r\n'); }
        else if (ev.code === 1008 || ev.code === 1009) this.write(`\r\n\x1b[31m[connection closed: ${reason} (${ev.code}): press Enter to reopen]\x1b[0m\r\n`);
        else if (!this.dead) this.write('\r\n\x1b[2m[connection closed: press Enter to start a new shell]\x1b[0m\r\n');
        this.dead = true; this.L?.el.classList.remove('net-wait');
        return;
      }
      this.L?.el.classList.add('net-wait'); WAKE.add(this);
      if (ev.code === 1013) { this.waitHub = true; this.timer = setTimeout(() => this.wake(), 30000); return; }
      netKick();
      if (NET.state !== 'signed_out' && NET.state !== 'forbidden') this.timer = setTimeout(() => this.connect(), backoff(this.tries++));
    };
  }
  attachFailed(reason: string): void {
    this.final = true; this.dead = true; this.attachError = reason;
    if (live.$agentsAttach === this.L) meshRender();
  }
  wake(): void { if (!this.disposed && !this.final && !this.host && this.ws && this.ws.readyState > 1) { this.tries = 0; this.connect(); } }
  reconnect(): void { if (this.parked && !this.disposed) { this.tries = 0; this.connect(); } }
  // The public notification comes only from the serving /rpc. A matching SID and epoch need not be the same PTY.
  goneElsewhere(epoch?: number | null): void {
    if (!this.host && !this.attachment?.hostUrl) this.gone(epoch);
  }
  private gone(epoch?: number | null, confirmed = false): void {
    const knownEpoch = this.epoch ?? this.attachment?.epoch;
    if (epoch != null && knownEpoch != null && epoch !== knownEpoch) return;
    if (this.final) return;
    if (confirmed) this.forgetDetachedRoute();
    this.final = true; this.dead = true; clearTimeout(this.timer); WAKE.delete(this); this.L?.el.classList.remove('net-wait');
    if (this.n._attach) this.attachFailed('the viewer was ended elsewhere');
    else if (this.attachment === null) this.write('\r\n[No confirmed session to reattach.]\r\n');
    else if (this.viewerEpoch !== undefined || this.attachment) this.write('\r\n[This session ended or was replaced.]\r\n');
    else this.write('\r\n\x1b[2m[this session was ended elsewhere: press Enter to start a new one]\x1b[0m\r\n');
    try { this.ws?.close(); } catch {}
  }
  offerDefault(): void { this.shellOffer = true; this.write(`\r\n\x1b[33m[the shell ${shellName(this.n)} is not available here: press Enter to start ${plain(INFO!.defaultShell)}]\x1b[0m\r\n`); }
  // Enter on an ended or not-found card: an explicit spawn with the card's shell, or the default one the card offered
  respawn(): void {
    if (this.disposed || this.viewerEpoch !== undefined || this.attachment !== undefined) return;
    if (!this.shellOffer && shellName(this.n) && INFO?.shells && INFO.defaultShell && !INFO.shells.includes(this.n.shell!)) return this.offerDefault();
    if (this.shellOffer) { this.shellOffer = false; this.n.shell = INFO!.defaultShell; updateTitle(this.n); dirty(); }
    this.dead = false; this.helloSeen = false; this.respawning = true; this.spawn = true;
    // after a failed open the server is closing this socket (1000), so the spawn needs a new one
    if (this.ws?.readyState === 1 && !this.final) this.sendOpen(this.ws); else this.connect();
  }
  private sendOpen(ws: WebSocket): void {
    ws.send(this.openMsg()); this.spawning = this.spawn; this.spawn = false;
  }
  private send(d: string): void {
    if (this.ws?.readyState !== 1 || !this.canAct()) return;
    for (let i = 0; i < d.length;) {
      let j = Math.min(d.length, i + IN_CHUNK);
      if (j < d.length && /[\ud800-\udbff]/.test(d[j - 1])) j--;   // never split a surrogate pair
      this.ws.send(JSON.stringify({ t: 'in', d: d.slice(i, j) })); i = j;
    }
  }
  input(d: string): void {
    if (this.disposed || this.inputHidden) return;
    if (this.host?.url === null) { if (d === '\r') this.connect(); return; }
    if (this.dead) { if (!this.n._attach && d === '\r') this.respawn(); return; }
    this.send(d);
  }
  // only the tab the user is looking at sizes the PTY (ROB-8): the active card, or a terminal holding the keyboard (the dock is never a card)
  resize(cols: number, rows: number): void {
    if (!this.inputHidden && this.ws?.readyState === 1 && this.helloSeen && this.canAct() && document.visibilityState === 'visible' && document.hasFocus()
      && (VIEW === 'canvas' && this.viewerEpoch === undefined && activeId === this.n.id || this.L?.body?.contains(document.activeElement))) {
      this.ws.send(JSON.stringify({ t: 'resize', cols, rows }));
      this.sentCols = cols; this.sentRows = rows;
    }
  }
  private get reportedSession(): SessionSummary | undefined {
    const s = SESS[this.n.id];
    return !this.host && s?.host === INFO?.host && s?.kind === 'pty' ? s : undefined;
  }
  get processVersion(): string { return `${this.outputEpoch}/${this.reportedSession?.pty?.pid ?? ''}`; }
  get detachedRoute(): DetachedPty | undefined { return this.dead ? undefined : this.verifiedRoute; }
  private forgetDetachedRoute(): void {
    const url = this.attachment?.hostUrl ?? this.verifiedRoute?.url;
    const epoch = this.attachment?.epoch ?? this.verifiedRoute?.epoch;
    if (url && url === this.host?.url && epoch !== undefined) forgetDetachedPty(url, this.n.id, epoch);
  }
  removalAttachment(): BoardSessionAttachment | null {
    if (this.attachment !== undefined) return this.attachment;
    const host = this.host ? '' : INFO?.host;
    if (this.epoch == null || host == null || this.host?.url === null) return null;
    return { epoch: this.epoch, host, hostUrl: this.host?.url };
  }
  endEpoch(): number | undefined {
    const reported = this.reportedSession;
    if (this.viewerEpoch === undefined && this.attachment === undefined && !this.disposed && !this.dead && this.helloSeen && this.ws?.readyState === 1 &&
      (!reported || reported.alive && reported.createdAt === this.epoch)) return this.epoch;
  }
  // An observed viewer owns a separately spawned, browser-unique helper PTY, never the observed process.
  closeObservedHelper(): void {
    const ws = this.ws, epoch = this.epoch;
    if (ws?.readyState === 1 && (this.helloSeen || this.spawning)) {
      const m: PtyClientMsg = { t: 'kill', epoch: this.helloSeen ? epoch : undefined };
      ws.send(JSON.stringify(m));
      this.dispose();
    } else {
      this.dispose();
      if (epoch !== undefined || !this.spawn) reapObservedHelper(this.n.id, epoch);
    }
  }
  // Closing a board card or a borrowed session viewer only detaches its socket.
  dispose(): void { if (this.disposed) return; this.disposed = true; clearTimeout(this.timer); WAKE.delete(this); try { this.ws?.close(); } catch {} }
  // end the process but keep the card (session: true keeps the session record): it shows the exit and Enter starts anew
  end(session?: boolean): void {
    const epoch = this.endEpoch();
    if (epoch !== undefined) this.ws!.send(JSON.stringify({ t: 'kill', session, epoch }));
  }
}

// Keep xterm mounted until unmount, but detach its socket before focus teardown can fit or blur it.
export function quietPty(L?: LiveEntry): void {
  if (L?.backend instanceof PtyBackend) L.backend.dispose();
}

// An observed viewer disconnected before close may leave its unique helper behind.
function reapObservedHelper(id: string, epoch?: number) {
  let timer: number | undefined, tries = 0;
  const retry: Wakeable = { wake() { tries = 0; connect(); } };
  const connect = () => {
    clearTimeout(timer); WAKE.delete(retry); retry.waitHub = false;
    const ws = new WebSocket(hWs(null, '/pty'));
    let done = false;
    ws.onopen = () => ws.send(JSON.stringify({ t: 'open', id, spawn: false }));
    ws.onmessage = ev => {
      let m: PtyServerMsg; try { m = JSON.parse(ev.data); } catch { return; }
      if (m.t === 'hello') {
        done = true;
        if (epoch === undefined || m.epoch === epoch) ws.send(JSON.stringify({ t: 'kill', epoch: m.epoch }));
        ws.close();
      } else if (m.t === 'error' || m.t === 'gone') { done = true; ws.close(); }
    };
    ws.onclose = ev => {
      if (done || [1000, 1008, 1009].includes(ev.code)) return;
      WAKE.add(retry);
      if (ev.code === 1013) { retry.waitHub = true; timer = setTimeout(retry.wake, 30000); return; }
      netKick();
      if (NET.state !== 'signed_out' && NET.state !== 'forbidden') timer = setTimeout(connect, backoff(tries++));
    };
  };
  connect();
}
