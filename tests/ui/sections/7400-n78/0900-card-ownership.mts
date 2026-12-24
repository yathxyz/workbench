import { check, until } from '../../shared.mts';
import { barOf, newTerm, ptyOf, settled, typeIn } from '../../daemon.mts';
import { acpIdle, acpNew, acpSent, acpWs } from '../../acp.mts';
import type { N78Fixture, N78Resources } from './fixtures.mts';

export default async function run({
  D, owner, sid, ids, externalPty, before, meshApi, nodes, liveIdle, isAlive, open, showCard, closeCard,
  reload, syncBoard,
}: N78Fixture, resources: N78Resources) {
  // Borrowed ownership is part of the saved board, not the backend's lifetime in this page.
  await open(sid); await D.getByRole('button', { name: 'Add its card', exact: true }).click();
  await acpIdle(D, sid);
  await open(ids['n78-hubpty']); await D.getByRole('button', { name: 'Add its card', exact: true }).click();
  await until(() => ptyOf(D, externalPty).some(w => w.hello && !w.closed));
  await reload(); await acpIdle(D, sid);
  await until(() => ptyOf(D, externalPty).some(w => w.hello && !w.closed));
  const borrowed = await D.evaluate((ids: string[]) => ids.every(id => window.__canvas.S.nodes[id]?.adopted === true), [sid, externalPty]);
  const adopted = await closeCard(sid), adoptedPty = await closeCard(externalPty);
  check('N78: after reload, closing adopted ACP and PTY cards removes only their cards and leaves their sessions running',
    borrowed && !adopted.confirming && adopted.removed && !adoptedPty.confirming && adoptedPty.removed && await isAlive(sid) && await isAlive(externalPty)
    && acpSent(D, sid, 'kill').length === 0 && await nodes() === before, JSON.stringify({ borrowed, adopted, adoptedPty, kills: acpSent(D, sid, 'kill') }));
  await open(sid); await liveIdle();
  await D.locator('#mesh-detail .mesh-kill').click();
  const dialog = D.locator('dialog.host-confirm:modal');
  const kill = dialog.getByRole('button', { name: 'Kill session', exact: true });
  const confirmation = await kill.isVisible() && !await D.isVisible('#palette');
  const beforeConfirm = await isAlive(sid);
  await D.keyboard.press('Escape');
  const cancelled = await isAlive(sid), noKill = acpSent(D, sid, 'kill').length === 0;
  await D.locator('#mesh-detail .mesh-kill').click();
  await kill.click();
  const killed = await until(async () => !await isAlive(sid), 15000);
  check('N78: explicit Kill session is separate from close, cancelled confirmation preserves it, and confirmation ends it',
    confirmation && beforeConfirm && cancelled && noKill && !!killed && acpSent(D, sid, 'kill').some(m => m.forget === false && m.epoch != null), JSON.stringify({ confirmation, beforeConfirm, cancelled, noKill, killed, kills: acpSent(D, sid, 'kill') }));
  await open(sid); await D.getByRole('button', { name: 'Add its card', exact: true }).click();
  await meshApi('/sessions/' + sid + '?forget=true', 'DELETE');
  await showCard(sid);
  const state = D.locator(`.node[data-id="${sid}"] .ag-state`);
  await D.waitForFunction(id => window.__canvas.live[id]?.backend.gone, sid);
  const spawnCount = () => acpWs(D, sid).filter(w => w.open?.agent).length, spawns = spawnCount();
  const offersRestart = await state.getByRole('button', { name: 'Start new session', exact: true }).isVisible();
  await D.evaluate(id => window.L.call('wb-agent-restart', [id]), sid);
  const stillBorrowed = await D.evaluate(id => window.__canvas.S.nodes[id].adopted, sid);
  const removed = await closeCard(sid);
  check('N78: a pinned adopted agent card cannot start or claim a replacement after its session is forgotten',
    !offersRestart && stillBorrowed && spawnCount() === spawns && removed.removed && !removed.confirming && !await isAlive(sid));
  await open(ids['n78-hubpty']); await D.getByRole('button', { name: 'Add its card', exact: true }).click();
  await until(() => ptyOf(D, externalPty).some(w => w.hello && !w.closed));
  await showCard(externalPty);
  const shellKill = D.locator(`.node[data-id="${externalPty}"] .session-kill`);
  await shellKill.click();
  const shellBeforeConfirm = await isAlive(externalPty);
  await D.keyboard.press('Escape');
  const shellCancelled = await isAlive(externalPty);
  await shellKill.click();
  await kill.click();
  const shellKilled = await until(async () => !await isAlive(externalPty!), 15000);
  const shellCardKept = await D.evaluate((id: string) => !!window.__canvas.S.nodes[id], externalPty);
  check('N78: an adopted shell has a separate confirmed Kill session action; cancel preserves it and killing does not delete the card',
    shellBeforeConfirm && shellCancelled && !!shellKilled && shellCardKept, JSON.stringify({ shellBeforeConfirm, shellCancelled, shellKilled, shellCardKept }));
  await until(() => D.evaluate((id: string) => !!window.__canvas.live[id].backend.dead, externalPty!));
  await typeIn(D, externalPty, '\r');
  const freshShell = await until(async () => await isAlive(externalPty!) && await D.evaluate((id: string) => !window.__canvas.S.nodes[id].adopted, externalPty!), 15000);
  const shellClaimed = await D.evaluate((id: string) => !window.__canvas.S.nodes[id].adopted, externalPty);
  const replacedShell = await closeCard(externalPty), replacedShellLive = await isAlive(externalPty);
  check('N78: starting a replacement from an adopted shell card clears its borrowed mark; removing the new owner leaves the process running',
    !!freshShell && shellClaimed && replacedShell.removed && !replacedShell.confirming && replacedShellLive, JSON.stringify({ freshShell, shellClaimed, replacedShell, replacedShellLive }));
  await D.evaluate(() => window.__canvas.setView('canvas'));
  const owned = resources.owned = await acpNew(D); if (!owned) throw new Error('N78 page-started canvas agent did not appear');
  await acpIdle(D, owned);
  const ownedPty = resources.ownedPty = await newTerm(D, 'n78-owned');
  await reload(); await acpIdle(D, owned);
  await until(() => ptyOf(D, ownedPty).some(w => w.hello && !w.closed));
  await syncBoard(D, owner);
  const etag = (p: typeof D) => p.evaluate(() => window.__canvas.BOARD_ETAG);
  const beforeFg = await etag(D);
  await typeIn(D, ownedPty, 'exec cat\r');
  const foreground = (p: typeof D) => p.evaluate(id => window.__canvas.S.nodes[id]?._fg, ownedPty);
  const reported = await until(async () => await foreground(D) === 'cat' && await foreground(owner) === 'cat');
  const saved = await settled(D).then(() => settled(owner)).catch(() => false);
  const tags = await Promise.all([etag(D), etag(owner)]);
  check('N78: a foreground command reported to both shell viewers does not change the board revision',
    !!reported && !!saved && tags.every(tag => tag === beforeFg), { reported, saved, beforeFg, tags, main: await barOf(D), owner: await barOf(owner) });
  const started = await isAlive(owned) && await isAlive(ownedPty);
  const ownedAfterReload = await D.evaluate((ids: string[]) => ids.every(id => !window.__canvas.S.nodes[id].adopted), [owned, ownedPty]);
  const closedOwned = await closeCard(owned), closedOwnedPty = await closeCard(ownedPty);
  const keptOwned = await isAlive(owned) && await isAlive(ownedPty);
  check('N78: after reload, closing owned ACP and PTY cards removes only the cards, without a confirmation or a process kill',
    started && ownedAfterReload && !closedOwned.confirming && closedOwned.removed && !closedOwnedPty.confirming && closedOwnedPty.removed
    && keptOwned && acpSent(D, owned, 'kill').length === 0, JSON.stringify({ started, ownedAfterReload, closedOwned, closedOwnedPty, keptOwned, kills: acpSent(D, owned, 'kill') }));
}
