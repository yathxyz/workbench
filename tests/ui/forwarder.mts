import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import { endianness } from 'node:os';
import { createInterface } from 'node:readline';

// Linux's /proc/net/tcp identifies the owner of the browser end of the connection by its
// local and remote addresses. Only bind IPv4 loopback, and never forward an unknown uid.
const isLoopback = (ip: string | undefined): ip is string => !!ip && net.isIPv4(ip) && ip.startsWith('127.');
function procAddr(ip: string, port: number) {
  const bytes = Buffer.from(ip.split('.').map(Number));
  if (endianness() === 'LE') bytes.reverse();
  return bytes.toString('hex').toUpperCase() + ':' + port.toString(16).toUpperCase().padStart(4, '0');
}
function peerUid(c: net.Socket) {
  const local = procAddr(c.remoteAddress!, c.remotePort!), remote = procAddr(c.localAddress!, c.localPort!);
  let table;
  try { table = fs.readFileSync('/proc/net/tcp', 'utf8'); }
  catch { return -1; }  // No verifiable peer credentials: never connect to Caddy.
  for (const l of table.split('\n')) {
    const f = l.trim().split(/\s+/);
    if (f[1] === local && f[2] === remote && f[3] === '01') return Number(f[7]);
  }
  return -1;
}

// The harness supplies the address; our *actual listener* chooses its port before web.json
// or any Caddyfile is written. No other process can acquire the published browser origin.
export async function forwardCaddy<T extends { caddy: string; caddySocket: string; folder?: { origin: string; socket: string } }>(
  child: ChildProcessWithoutNullStreams, stderr: () => string, network?: { down: boolean; socks: Set<net.Socket> },
) {
  const lines = createInterface({ input: child.stdout });
  const exit = once(child, 'close').then(([code]) => { throw Error(`harness exited with ${code}\n${stderr()}`); });
  const next = () => Promise.race([once(lines, 'line').then(([l]) => JSON.parse(l)), exit]);
  const listeners: net.Server[] = [];
  async function listen(loopback: string) {
    let upstream: string | undefined;
    const server = net.createServer(c => {
      if (!upstream || network?.down || !isLoopback(c.remoteAddress) || peerUid(c) !== process.getuid!()) return c.destroy();
      const u = net.connect(upstream);
      const end = () => { c.destroy(); u.destroy(); network?.socks.delete(c); network?.socks.delete(u); };
      for (const s of [c, u]) { network?.socks.add(s); s.on('error', end); s.on('close', end); }
      c.pipe(u); u.pipe(c);
    });
    listeners.push(server);
    const listening = once(server, 'listening');
    server.listen(0, loopback);
    await listening;
    const { port } = server.address() as net.AddressInfo;
    return { server, port, origin: `http://${loopback}:${port}`, connect: (path: string) => { upstream = path; } };
  }
  try {
    const { loopback, folder } = await next();
    if (!isLoopback(loopback)) throw Error(`expected a harness IPv4 loopback address, got ${loopback}`);
    const main = await listen(loopback), peer = folder ? await listen(loopback) : undefined;
    const ready = next();
    child.stdin.write((peer ? `${main.port} ${peer.port}` : String(main.port)) + '\n');
    const info: T = await ready;
    if (info.caddy !== main.origin || info.folder?.origin !== peer?.origin)
      throw Error('harness origins disagree with forwarders');
    main.connect(info.caddySocket);
    if (peer && info.folder) {
      peer.connect(info.folder.socket);
      main.server.once('close', () => peer.server.close());
    }
    return { fwd: main.server, info, lines };
  } catch (e) {
    lines.close(); for (const server of listeners) server.close(); child.stdin.end(); throw e;
  }
}
