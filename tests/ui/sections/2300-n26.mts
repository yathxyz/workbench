import { check, needsEarlier, section, sleep } from '../shared.mts';
import { api, dpage, ptyOf, settled } from '../daemon.mts';
import { ACWD, acpWs } from '../acp.mts';

needsEarlier('a board that an earlier section saved');

// N26 needs no agent: a board acp card mounts, and opens (if the server has /acp) without spawn fields
await section('N26', async () => {
  const cur = await api('/api/board'), etag = cur.headers.get('ETag')!, board = await cur.json();
  board.nodes.n26a = { id: 'n26a', kind: 'term', backend: 'fake', cmd: 'echo old-shell', name: 'old-shell', x: 100, y: 1300, w: 400, h: 300 };
  board.nodes.n26b = { id: 'n26b', kind: 'acp', name: 'agent26', agent: 'stub', cwd: ACWD, x: 600, y: 1300, w: 560, h: 520 };
  const r = await api('/api/board', { method: 'PUT', headers: { 'Content-Type': 'application/json', 'If-Match': etag }, body: JSON.stringify(board) });
  const P = await dpage();
  try {
    await sleep(1500);
    const st = await P.evaluate(() => { const C = window.__canvas, a = C.S.nodes.n26a, b = C.S.nodes.n26b; return { old: a?.cmd, notice: C.live.n26a?.body?.textContent, agent: b?.agent, cwd: b?.cwd, mounted: !!C.live.n26b?.backend }; });
    const spawned = acpWs(P, 'n26b').some(w => 'agent' in w.open! || 'cwd' in w.open!);
    check('N26: a board ACP card keeps its agent and opens without spawn fields',
      r.status === 204 && st.agent === 'stub' && st.cwd === ACWD && st.mounted && !spawned, JSON.stringify({ put: r.status, st, spawned }));
    check('A saved shell without a PTY keeps its card without opening or running its command',
      st.old === 'echo old-shell' && /no PTY/.test(st.notice) && !ptyOf(P, 'n26a').length, JSON.stringify(st));
    await P.evaluate(() => ['n26a', 'n26b'].forEach(id => window.__canvas.removeNode(id))); await settled(P);
  } finally { await P.close(); }
});
