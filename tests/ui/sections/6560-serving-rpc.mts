import type { WebSocketRoute } from 'playwright-core';
import { newDaemonPage, ORIGIN } from '../daemon.mts';
import { check, section, until } from '../shared.mts';

await section('Board RPC authority follows the serving socket, not a folder', async () => {
  const p = await newDaemonPage({ isolated: true });
  const remote = 'https://folder.example.invalid';
  const sockets = new Map<boolean, WebSocketRoute>(), answers: boolean[] = [];
  try {
    await p.route('**/api/board', r => r.fulfill(r.request().method() === 'GET' ? { json: { v: 5, nodes: {}, edges: [], cam: { x: 0, y: 0, z: 1 }, views: {} } } : { status: 204 }));
    await p.routeWebSocket(u => u.pathname === '/rpc', ws => {
      const routed = new URL(ws.url()).hostname === new URL(remote).hostname;
      sockets.set(routed, ws);
      ws.onMessage(raw => { if (JSON.parse(String(raw)).t === 'cmd_result') answers.push(routed); });
    });
    await p.routeWebSocket(u => u.pathname === '/pty', () => {});
    await p.goto(ORIGIN); await p.waitForFunction(() => window.__canvas?.BOOTED);
    await p.evaluate(remote => {
      const C = window.__canvas;
      const box = { x: 100, y: 100, w: 600, h: 400 };
      const folder = C.addNode({ ...box, kind: 'frame', mode: 'free', name: 'Routed folder', host: { name: 'test', url: remote } });
      C.addNode({ ...box, kind: 'term', backend: 'pty', name: 'Routed terminal', in: folder.id });
    }, remote);
    await p.waitForFunction(url => window.__canvas.HOSTCONN[url]?.rpc?.ws.readyState === WebSocket.OPEN, remote);
    // Use a nonexistent tool: reaching even the error-reporting branch means the socket entered board dispatch.
    const probe = JSON.stringify({ t: 'cmd', tool: 'no-such-fixture-tool', id: 'routing-boundary', input: {} });
    const handled = p.evaluate(remote => new Promise<void>(resolve => window.__canvas.HOSTCONN[remote].rpc.ws.addEventListener('message', () => resolve(), { once: true })), remote);
    await p.evaluate(() => {});
    sockets.get(true)!.send(probe); await handled;
    sockets.get(false)!.send(probe);
    if (!await until(() => answers.includes(false), 3500)) throw new Error('Serving RPC did not answer the control probe');
    check('Only the serving socket can enter the board command dispatcher', !answers.includes(true), answers);
  } finally { await p.close(); }
});
