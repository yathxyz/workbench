import { check, sleep, state, until } from '../shared.mts';
import { settled } from '../daemon.mts';
import { acpEvs, acpIdle, acpSay, acpShow, acpView, gatedPage, stubSection } from '../acp.mts';

await stubSection('N29', async () => {
  const { AP, AID } = state;
  const id = AID; await acpIdle(AP, id); await settled(AP);
  const { P: S2, g } = await gatedPage();
  try {
    await until(async () => (await acpView(S2, id))?.promptable, 20000);
    await acpSay(AP, id, 'perm');
    await until(async () => (await acpView(S2, id))!.perm === 1 && (await acpView(AP, id))!.perm === 1, 15000);
    const old = (await acpView(S2, id))!.epoch;
    // Hide the replacement notice and delay the new handshake. Merely having a socket
    // again must not allow the old page to answer the old request.
    g.rpcDrop = m => m.t === 'gone' && m.sid === id || m.t === 'session' && m.session.sid === id && m.session.createdAt !== old;
    g.refuse = true; g.kick();
    await until(() => S2.evaluate((id: string) => window.__canvas.live[id].el.classList.contains('net-wait'), id), 5000);
    const t1 = Date.now();
    await AP.evaluate((id: string) => { const C = window.__canvas; C.jumpNode(C.S.nodes[id]); return window.L.call('wb-agent-restart', [id]); }, id);
    await AP.bringToFront();
    await AP.locator('dialog.host-confirm:modal').getByRole('button', { name: 'Start new session', exact: true }).click();
    const fresh = await until(async () => { const v = await acpView(AP, id); return v!.promptable && v!.epoch !== old ? v : null; }, 30000);
    const opensOf = () => g.sent.filter(m => m?.t === 'open' && m.id === id).length, opens = opensOf();
    g.hold = true; g.refuse = false;
    await until(() => opensOf() > opens, 40000);
    await S2.bringToFront(); await acpShow(S2, id);
    const allow = S2.locator(`.node[data-id="${id}"] .ag-perm button[data-kind="allow_once"]`);
    const blocked = await allow.isDisabled();
    await allow.evaluate((b: HTMLButtonElement) => b.click());
    await S2.keyboard.press('Enter');
    g.release(); await sleep(500);
    const got = acpEvs(AP, id, null, 0, t1).filter(e => /^permission/.test(e.e));
    check('N29: an old permission cannot answer on a replacement socket before its handshake, and the new session gets nothing',
      !!fresh && blocked && !g.sent.some(m => m?.t === 'permission') && !got.length, JSON.stringify({ fresh: !!fresh, blocked, sent: g.sent.filter(m => m?.t === 'permission'), got }));
  } finally { await S2.close(); }
});
