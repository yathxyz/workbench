import { newDaemonPage, ORIGIN } from './daemon.mts';
import { until } from './shared.mts';

// A controlled daemon transport and image reader in Chromium. Artifact calls still go through
// the sandbox port and the normal grant UI; test data never goes to a model or outside the tab.
export async function artifactRpcPage(options?: Parameters<typeof newDaemonPage>[0]) {
  const page = await newDaemonPage(options);
  await page.route('**/api/info', async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), sample: true } });
  });
  await page.addInitScript(() => {
    if (window !== window.top) return;
    class Socket extends EventTarget {
      readyState: number = WebSocket.CONNECTING;
      sent: HubClientMsg[] = [];
      opens = new Set<EventListenerOrEventListenerObject>();
      onopen?: () => void;
      onclose?: () => void;
      onmessage?: (e: MessageEvent) => void;
      addEventListener(t: string, f: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) {
        if (t === 'open') this.opens.add(f);
        super.addEventListener(t, f, options);
      }
      removeEventListener(t: string, f: EventListenerOrEventListenerObject, options?: boolean | EventListenerOptions) {
        if (t === 'open') this.opens.delete(f);
        super.removeEventListener(t, f, options);
      }
      send(data: string) { this.sent.push(JSON.parse(data)); }
      open() { this.readyState = WebSocket.OPEN; this.onopen?.(); this.dispatchEvent(new Event('open')); this.opens.clear(); }
      close() { this.readyState = WebSocket.CLOSED; this.onclose?.(); this.dispatchEvent(new Event('close')); }
      receive(message: HubMsg) { this.onmessage?.(new MessageEvent('message', { data: JSON.stringify(message) })); }
    }
    const NativeSocket = WebSocket;
    const reads: { stopped: boolean; finish(t: 'load' | 'error' | 'abort'): void }[] = [];
    const read = FileReader.prototype.readAsDataURL, abort = FileReader.prototype.abort;
    const inProgress = new WeakMap<FileReader, (t: 'load' | 'error' | 'abort') => void>();
    FileReader.prototype.readAsDataURL = function (blob) {
      if (blob.type !== 'image/png') return read.call(this, blob);
      Object.defineProperty(this, 'readyState', { value: FileReader.LOADING, configurable: true });
      const entry = { stopped: false, finish: (t: 'load' | 'error' | 'abort') => {
        if (entry.stopped) return;
        entry.stopped = true;
        inProgress.delete(this);
        Object.defineProperty(this, 'readyState', { value: FileReader.DONE });
        if (t === 'load') Object.defineProperty(this, 'result', { value: 'data:image/png;base64,eA==' });
        this.dispatchEvent(new ProgressEvent(t));
      } };
      reads.push(entry);
      inProgress.set(this, entry.finish);
    };
    FileReader.prototype.abort = function () {
      const finish = inProgress.get(this);
      if (finish) finish('abort'); else abort.call(this);
    };
    const transport = Object.assign(window, { artifactRpc: { socket: undefined as Socket | undefined, reads } }).artifactRpc;
    window.WebSocket = new Proxy(NativeSocket, {
      construct(ctor, args) {
        return new URL(String(args[0])).pathname === '/rpc' ? transport.socket = new Socket() : Reflect.construct(ctor, args);
      },
    });
  });
  await page.goto(ORIGIN + '/');
  await until(() => page.evaluate(() => window.__canvas?.BOOTED && window.__perf?.frame?.ready), 30000);
  return page;
}

declare global {
  interface Window {
    artifactRpc: {
      socket: { sent: HubClientMsg[]; opens: Set<unknown>; open(): void; close(): void; receive(m: HubMsg): void };
      reads: { stopped: boolean; finish(t: 'load' | 'error' | 'abort'): void }[];
    };
  }
}
