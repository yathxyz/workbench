// Playwright's routeWebSocket replaces every WebSocket in the page and dispatches synthetic events,
// even on passthrough sockets. Select the fixture at the HTTP upgrade instead: Chromium owns the
// socket and delivers its ordinary message events. Unmatched sockets go directly to the harness.
import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { createServer, type IncomingMessage } from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import type { Page, WebSocketRoute } from 'playwright-core';

type Frame = string | Buffer;
interface Wire extends EventEmitter { readyState: number; send(data: Frame): void; close(code?: number, reason?: string): void; terminate(): void }
interface WsUpgrade { handleUpgrade(req: IncomingMessage, stream: Duplex, head: Buffer, accept: (socket: Wire) => void): void }
interface Handler { match: RegExp; run(ws: WebSocketRoute): void }
const routes = new Map<string, Handler>();
let origin: string;
const bundled = createRequire(process.env.WB_PLAYWRIGHT || import.meta.resolve('playwright-core'))('./lib/utilsBundle.js') as {
  ws: new(url: string, protocols: string[], options: { origin: string }) => Wire;
  wsServer: new(options: { noServer: true }) => WsUpgrade;
};

// A real connection to the harness is opt-in. Both ends default to passthrough once connected;
// overriding onMessage/onClose takes over just that direction, like Playwright's route API.
function serve(wire: Wire, url: string, protocols: string[], handler: Handler, servingOrigin: string) {
  function side(socket: Wire, connect: () => WebSocketRoute): WebSocketRoute {
    let pending: Frame[] | undefined = socket.readyState === 0 ? [] : undefined;
    socket.once('open', () => { if (pending) for (const data of pending) socket.send(data); pending = undefined; });
    let receive: (data: Frame) => void = () => {}, closed: (code: number, reason: string) => void = () => {};
    socket.on('message', (data: Buffer, binary: boolean) => receive(binary ? data : data.toString()));
    socket.on('error', () => {}); // ws follows errors with close (1006)
    socket.on('close', (code: number, reason: Buffer) => { pending = undefined; closed(code, reason.toString()); });
    const close = async ({ code, reason }: { code?: number; reason?: string } = {}) => {
      if (socket.readyState > 1) return;
      if (code === 1006 || socket.readyState === 0) socket.terminate();
      else socket.close(code === 1005 ? undefined : code, reason);
    };
    return { url: () => url, protocols: () => protocols, onMessage: fn => { receive = fn; }, onClose: fn => { closed = fn; },
      send: data => { if (pending) pending.push(data); else if (socket.readyState === 1) socket.send(data); },
      close, connectToServer: connect, [Symbol.asyncDispose]: close };
  }
  let upstream: WebSocketRoute | undefined;
  const client = side(wire, () => {
    if (upstream) throw Error('Fixture already connected');
    const server = side(new bundled.ws(url, protocols, { origin: servingOrigin }), () => { throw Error('Already the upstream socket'); });
    upstream = server;
    client.onMessage(data => server.send(data)); server.onMessage(data => client.send(data));
    client.onClose((code, reason) => server.close({ code, reason })); server.onClose((code, reason) => client.close({ code, reason }));
    return server;
  });
  handler.run(client);
}

// Caddy reaches only this Unix socket in the harness's private directory, after the existing
// same-uid loopback forwarder. Never accept a page-selected upstream origin or arbitrary path.
export async function startSocketFixtures(info: { caddy: string; caddySocket: string }) {
  origin = info.caddy;
  const base = new URL(info.caddy.replace(/^http/, 'ws')), ws = new bundled.wsServer({ noServer: true });
  const http = createServer((_req, res) => res.writeHead(404).end());
  http.on('upgrade', (req, stream, head) => {
    const protocols = (req.headers['sec-websocket-protocol'] ?? '').split(',').map(p => p.trim());
    const handler = routes.get(protocols.pop()!);
    const target = URL.parse(req.url!, base);
    if (!handler || req.headers.origin !== info.caddy || req.headers.host !== base.host || !target || target.origin !== base.origin ||
      !/\/(?:acp|pty|rpc|edit)$/.test(target.pathname) || !handler.match.test(target.href)) return stream.destroy();
    ws.handleUpgrade(req, stream, head, socket => serve(socket, target.href, protocols, handler, info.caddy));
  });
  const ready = once(http, 'listening'); http.listen(path.join(path.dirname(info.caddySocket), 'fixture-ws.sock')); await ready;
  return () => http.close();
}

export async function routeSocket(page: Page, match: RegExp, run: Handler['run']): Promise<void> {
  const key = 'wb-fixture-' + randomUUID();
  routes.set(key, { match, run }); page.once('close', () => { routes.delete(key); });
  await page.addInitScript(({ origin, key, source, flags }) => {
    if (location.origin !== origin) return;
    const match = new RegExp(source, flags), serving = origin.replace(/^http/, 'ws');
    window.WebSocket = new Proxy(window.WebSocket, { construct(target, args) {
      const url = new URL(args[0], location.href); url.protocol = url.protocol.replace(/^http/, 'ws');
      if (url.origin === serving && match.test(url.href)) {
        const offered = args[1]; args[1] = [...(typeof offered === 'string' ? [offered] : offered ?? []), key];
      }
      return Reflect.construct(target, args);
    } });
  }, { origin, key, source: match.source, flags: match.flags });
}
