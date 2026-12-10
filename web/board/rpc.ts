import { backoff, NET, netKick, RPC_EVENTS, WAKE } from './connection';
import { AGENT_TOOLS } from './tools';
import { hWs } from '../places/filesystem';

// ------------------------------------------------------------------ daemon info and RPC
// Every `sample` call (Review assistant and artifacts) goes to the daemon over
// one WebSocket; the key lives in the daemon's environment.
export let INFO: DaemonInfo | null = null;
export function setDaemonInfo(value: typeof INFO): void { INFO = value; }
// F-A11: the serving /rpc tells its server how long ago this tab was last visible and focused, `active{ago}`, on each (re)open,
// on focus and on visibilitychange to visible, so `wb` reaches the tab used last (§3.3, §3.5.3). A tab that never was
// visible and focused sends nothing and ranks below every tab that did.
// A message on /rpc as the page reads it: replies to its own calls carry their id.
type RpcInMsg = HubMsg & { id?: string };
// What a call's handler receives: a reply with its id, or the error a closed socket answers every open call with.
type RpcReply = Extract<HubMsg, { id: string }> | { t: 'error'; code: string; message: string; text?: string };
// What `limits` answers: the largest prompt and whether images and tools are served.
interface RpcLimits { maxPromptBytes: number; images: boolean; tools: boolean }
// Host-supplied admission travels with a call across image encoding and socket readiness.
interface RpcAdmission { signal?: AbortSignal; check?: () => void }
// The arguments of a `sample` call, without its t and id.
type RpcSampleArgs = Omit<Extract<HubClientMsg, { t: 'sample' }>, 't' | 'id'>;
export class Rpc implements Wakeable {
  declare h: Host | null; declare calls: Map<string, { ws: WebSocket; on(m: RpcReply): void }>; declare seq: number; declare tries: number;
  declare ws: WebSocket; declare timer: number | undefined; declare opened: boolean | undefined;
  static ALL = new Set<Rpc>();
  // When this tab was last visible and focused, on both clocks; null until it first was. `ago` is the larger
  // span: the monotonic one hides a wall-clock step back, the wall one counts time the machine slept.
  static SEEN: { wall: number; mono: number } | null = null;
  static ON = false;    // whether it was at the last look
  // `leaving` (a blur, a hide): if it was on until now, now is when it last was.
  static look(leaving = false) { const on = document.visibilityState === 'visible' && document.hasFocus(); if (on || (leaving && Rpc.ON)) Rpc.SEEN = { wall: Date.now(), mono: performance.now() }; Rpc.ON = on; }
  static active() { Rpc.look(); for (const r of Rpc.ALL) r.active(); }
  constructor(h: Host | null = null) {
    this.h = h; this.calls = new Map(); this.seq = 0; this.tries = 0;
    if (!Rpc.ALL.size) addEventListener('blur', () => setTimeout(() => Rpc.look(true)));   // after the event: focus may only have moved into a frame
    Rpc.ALL.add(this); this.connect();
  }
  static ago() { const s = Rpc.SEEN!; return Rpc.ON ? 0 : Math.max(0, Math.round(Math.max(Date.now() - s.wall, performance.now() - s.mono))); }
  active() { if (this === RPC) { Rpc.look(); if (Rpc.SEEN != null) this.send({ t: 'active', ago: Rpc.ago() }); } }
  connect() {
    clearTimeout(this.timer); WAKE.delete(this);
    const ws = this.ws = new WebSocket(hWs(this.h, '/rpc'));
    ws.onopen = () => { this.tries = 0; this.active(); if (!this.h && this.opened) netKick(); this.opened = true; };   // a reopen re-reads /api/info: hubSeen spots a restart
    ws.onmessage = ev => {
      // Only the socket selected by boot serves this board. A folder binding is a
      // transport to another host, even if its URL happens to match our origin.
      if (this.ws !== ws || this !== RPC) return;
      let m: RpcInMsg; try { m = JSON.parse(ev.data); } catch { return; }
      if (!m || typeof m !== 'object') return;
      if (m.id == null) {
        if (Object.hasOwn(RPC_EVENTS, m.t)) (RPC_EVENTS[m.t] as (msg: RpcInMsg) => void)(m);
        return;
      }
      if (m.t === 'cmd') return this.runCmd(m, ws);
      const c = this.calls.get(m.id); if (c?.ws === ws) c.on(m as RpcReply);
    };
    ws.onclose = () => {
      for (const c of this.calls.values()) if (c.ws === ws) c.on({ t: 'error', code: 'upstream_error', message: 'the server connection closed' });
      if (this.ws !== ws) return;
      if (this.h) { this.tries++; return void setTimeout(() => this.connect(), Math.min(30000, 1500 * 2 ** Math.min(this.tries, 4))); }
      WAKE.add(this);
      if (NET.state === 'signed_out' || NET.state === 'forbidden') return;
      netKick(); this.timer = setTimeout(() => this.connect(), backoff(this.tries++));
    };
  }
  wake() { if (this.ws?.readyState > 1) { this.tries = 0; this.connect(); } }
  ready(signal?: AbortSignal): boolean | Promise<boolean> {
    signal?.throwIfAborted();
    const { ws } = this;
    if (ws.readyState !== WebSocket.CONNECTING) return ws.readyState === WebSocket.OPEN;
    const { promise, resolve, reject } = Promise.withResolvers<boolean>();
    const release = () => {
      clearTimeout(timer);
      ws.removeEventListener('open', open); ws.removeEventListener('close', close);
      signal?.removeEventListener('abort', abort);
    };
    const open = () => { release(); resolve(true); };
    const close = () => { release(); resolve(false); };
    const abort = () => { release(); reject(signal!.reason); };
    const timer = setTimeout(() => { release(); resolve(ws.readyState === WebSocket.OPEN); }, 4000);
    ws.addEventListener('open', open); ws.addEventListener('close', close);
    signal?.addEventListener('abort', abort, { once: true });
    return promise;
  }
  send(m: HubClientMsg, ws = this.ws, check?: () => void) {
    if (ws.readyState !== WebSocket.OPEN) return;
    const payload = JSON.stringify(m);
    check?.();
    ws.send(payload);
  }
  private async runCmd(m: Extract<HubMsg, { t: 'cmd' }>, ws: WebSocket) {
    try { const t = AGENT_TOOLS.find(x => x.name === m.tool); if (!t) throw new Error('unknown tool ' + m.tool + ' (wb tools lists them)'); const r = await t.run(m.input || {}, {}); this.send({ t: 'cmd_result', id: m.id, result: typeof r === 'string' ? r : JSON.stringify(r) }, ws); }
    catch (e) { this.send({ t: 'cmd_result', id: m.id, error: e?.message || String(e) }, ws); }
  }
  async limits({ signal, check }: RpcAdmission = {}): Promise<RpcLimits | null> {
    const ready = await this.ready(signal); signal?.throwIfAborted(); check?.();
    const { ws } = this;
    if (!ready || ws.readyState !== WebSocket.OPEN) return null;
    const id = 'l' + (++this.seq);
    const { promise, resolve, reject } = Promise.withResolvers<RpcLimits | null>();
    const release = () => {
      this.calls.delete(id); clearTimeout(timer); signal?.removeEventListener('abort', abort);
    };
    const finish = (value?: RpcLimits) => {
      release();
      try {
        check?.();
        resolve(value ? { maxPromptBytes: value.maxPromptBytes, images: value.images, tools: value.tools } : null);
      } catch (e) { reject(e); }
    };
    const abort = () => { release(); reject(signal!.reason); };
    const timer = setTimeout(finish, 4000);
    this.calls.set(id, { ws, on: m => finish(m.t === 'ok' ? m.value as RpcLimits : undefined) });
    signal?.addEventListener('abort', abort, { once: true });
    try { this.send({ t: 'limits', id }, ws, check); }
    catch (e) { release(); reject(e); }
    return promise;
  }
  async sample(args: RpcSampleArgs, { onText, onTool, signal, check }: SampleOpts & RpcAdmission = {}): Promise<SampleResult> {
    const ready = await this.ready(signal); signal?.throwIfAborted(); check?.();
    const { ws } = this;
    if (!ready || ws.readyState !== WebSocket.OPEN) throw new Error('The server connection is not open');
    const id = 's' + (++this.seq);
    const { promise, resolve, reject } = Promise.withResolvers<SampleResult>();
    const done = <T,>(fn: (v: T) => void, v: T) => {
      if (!this.calls.delete(id)) return;
      signal?.removeEventListener('abort', abort); fn(v);
    };
    const cancel = (reason: unknown) => { done(reject, reason); this.send({ t: 'cancel', id }, ws); };
    const abort = () => cancel(signal!.reason);
    this.calls.set(id, { ws, on: async m => {
      try {
        check?.();
        if (m.t === 'text') onText?.(m.text);
        else if (m.t === 'tool') {
          let reply: HubClientMsg;
          try { reply = { t: 'tool_result', id, callId: m.callId, result: (await onTool!(m)) ?? '' }; }
          catch (e) { reply = { t: 'tool_error', id, callId: m.callId, message: String(e?.message || e) }; }
          if (this.calls.has(id)) this.send(reply, ws, check);
        }
        else if (m.t === 'done') done(resolve, { text: m.text, truncated: !!m.truncated, modelTierApplied: m.modelTierApplied, modelApplied: m.modelApplied || undefined });
        else if (m.t === 'error') done(reject, { code: m.code || 'upstream_error', message: m.message, ...(m.text ? { text: m.text } : {}) });
      } catch (e) { cancel(e); }
    } });
    signal?.addEventListener('abort', abort, { once: true });
    try { this.send({ t: 'sample', id, ...args }, ws, check); }
    catch (e) { done(reject, e); }
    return promise;
  }
}
export let RPC: Rpc | null = null;
export function setRpc(value: typeof RPC): void { RPC = value; }
function blobB64(blob: Blob, signal: AbortSignal) {
  signal.throwIfAborted();
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  const reader = new FileReader();
  const release = () => {
    reader.onload = reader.onerror = reader.onabort = null;
    signal.removeEventListener('abort', abort);
  };
  const fail = (reason: unknown) => { release(); reject(reason); };
  const abort = () => {
    fail(signal.reason);
    if (reader.readyState === FileReader.LOADING) reader.abort();
  };
  reader.onload = () => {
    const result = reader.result as string;
    release(); resolve(result.slice(result.indexOf(',') + 1));
  };
  reader.onerror = () => fail(new Error(reader.error?.message || 'Image could not be read'));
  reader.onabort = () => fail(new Error('Image read aborted'));
  signal.addEventListener('abort', abort, { once: true });
  try { reader.readAsDataURL(blob); }
  catch (e) { fail(e); }
  return promise;
}
// A `sample` function with the contract's shape, answered by the daemon.
// A tool a `sample` caller offers the model: its spec and how to run it.
interface ArtSampleTool { name: string; description: string; inputSchema: JsonObject; execute(input: AgentToolInput, ctx: { signal?: AbortSignal }): unknown }
// The options of the artifact contract's `sample(input, options)`.
interface ArtSampleOpts extends RpcAdmission {
  modelTier?: string; model?: string; effort?: string; images?: Blob[]; tools?: ArtSampleTool[];
  onText?: (d: { text: string; delta: string }) => void;
}
export interface DaemonSample {
  (input: unknown, opts?: ArtSampleOpts): Promise<SampleResult>;
  limits(admission?: RpcAdmission): Promise<RpcLimits | null>;
  json(input: unknown, opts?: ArtSampleOpts): Promise<unknown>;
}
export function daemonSample(): DaemonSample {
  const fn = async (input: unknown, o: ArtSampleOpts = {}) => {
    o.signal?.throwIfAborted(); o.check?.();
    let images: RpcSampleArgs['images'];
    if (o.images?.length) {
      const readers = new AbortController();
      const signal = o.signal ? AbortSignal.any([o.signal, readers.signal]) : readers.signal;
      try {
        images = await Promise.all(o.images.map(async b => ({ media_type: b.type || 'image/png', data: await blobB64(b, signal) })));
      } catch (e) {
        readers.abort(e);  // stop sibling reads too
        throw e;
      }
      o.signal?.throwIfAborted(); o.check?.();
    }
    const tools = o.tools ? o.tools.map(t => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })) : undefined;
    let last = '';
    return RPC!.sample({ input, modelTier: o.modelTier, model: o.model, effort: o.effort, images, tools }, {
      signal: o.signal, check: o.check,
      onText: text => { if (o.onText && text !== last) { const delta = text.slice(last.length); last = text; o.onText({ text, delta }); } },
      onTool: async m => { const t = o.tools?.find(x => x.name === m.name); if (!t) throw new Error('no such tool'); const r = await t.execute(m.input || {}, { signal: o.signal }); return typeof r === 'string' ? r : JSON.stringify(r); },
    });
  };
  fn.limits = (admission?: RpcAdmission) => RPC!.limits(admission);
  fn.json = async (input: unknown, o?: ArtSampleOpts): Promise<unknown> => JSON.parse((await fn(input, o)).text.replace(/^[\s\S]*?([\[{])/, '$1').replace(/[^\]}]*$/, ''));
  return fn;
}
// Said where a model feature is used, never at startup: a server without a model is a normal setup, not a fault.
// Provider-neutral: the server's `sample` backend is configured on the server, with its key there, never in a page.
export const SAMPLE_OFF = 'No language model on this server: the Review assistant and artifacts that ask a model stay off until edwind runs with a model backend (the model and its key are configured for edwind, on the server). Shells, agent cards and pages work without it.';
