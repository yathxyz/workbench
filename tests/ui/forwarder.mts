import fs from 'node:fs';
import net from 'node:net';

// Linux's /proc/net/tcp identifies the owner of the browser end of the connection by its
// local and remote addresses. Only bind IPv4 loopback, and never forward an unknown uid.
const LOOPBACK = '127.0.0.1';
const procAddr = (port: number) => '0100007F:' + port.toString(16).toUpperCase().padStart(4, '0');
function peerUid(c: net.Socket) {
  const local = procAddr(c.remotePort!), remote = procAddr(c.localPort!);
  for (const l of fs.readFileSync('/proc/net/tcp', 'utf8').split('\n')) {
    const f = l.trim().split(/\s+/);
    if (f[1] === local && f[2] === remote && f[3] === '01') return Number(f[7]);
  }
  return -1;
}

export async function forwardCaddy(info: { caddy: string; caddySocket: string }, network?: { down: boolean; socks: Set<net.Socket> }) {
  const url = new URL(info.caddy);
  if (url.protocol !== 'http:' || url.hostname !== LOOPBACK) throw new Error(`expected a loopback harness origin, got ${url.origin}`);
  const fwd = net.createServer(c => {
    if (network?.down || c.remoteAddress !== LOOPBACK || peerUid(c) !== process.getuid!()) return c.destroy();
    const u = net.connect(info.caddySocket);
    const end = () => { c.destroy(); u.destroy(); network?.socks.delete(c); network?.socks.delete(u); };
    for (const s of [c, u]) { network?.socks.add(s); s.on('error', end); s.on('close', end); }
    c.pipe(u); u.pipe(c);
  });
  await new Promise<void>((res, rej) => { fwd.once('error', rej); fwd.listen(Number(url.port || 80), url.hostname, res); });
  return fwd;
}
