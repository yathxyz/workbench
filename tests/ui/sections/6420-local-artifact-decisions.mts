import type { Frame, Page } from 'playwright-core';
import { artifactContent, artifactFrame, check, section, state, until, watchErrors } from '../shared.mts';
import { ORIGIN, boardFile, dpage, puts, settled } from '../daemon.mts';

await section('Local artifact permission decisions', async () => {
  const owner = await dpage();
  const separateDevice = await state.browser.newContext({ viewport: { width: 1500, height: 950 }, serviceWorkers: 'block' });
  let id: string | undefined;
  const pages: Page[] = [];
  const boot = async (p: Page) => { await p.goto(ORIGIN + '/'); await p.waitForFunction(() => window.__canvas?.BOOTED && window.__perf?.frame?.ready); };
  try {
    id = await owner.evaluate(async (): Promise<string> => (await window.__canvas.newArtifact(
      'Permission scope', '<p id="customer-note">Customer note</p>', { db: {}, room: {} })).id);
    await settled(owner);
    const selector = `.node[data-id="${id}"] .art-frame`;
    const presentation = async (p: Page) => {
      await artifactContent(p.locator(selector)).locator('#customer-note').waitFor({ state: 'attached' });
      await p.waitForFunction(id => window.__canvas.live[id]?.hello, id!);
      return artifactFrame(p.locator(selector));
    };
    const permission = (f: Frame, cap: string) => f.evaluate(async name => (await wb.use('permissions')).state(name), cap);
    const request = (f: Frame, cap: string) => f.evaluate(async name => (await wb.use('permissions')).request(name), cap);
    const local = await presentation(owner);
    const before = Date.now();
    const grant = request(local, 'db');
    await owner.click('#grant-review'); await owner.click('#grant-allow');
    check('Host Allow authorizes the current revision', (await grant)?.db === 'granted' && await permission(local, 'db') === 'granted');
    await settled(owner);
    const noAuthority = (n: object | undefined) => !!n && !Object.hasOwn(n, 'grants') && !Object.hasOwn(n, 'grantRevision');
    check('Deciding a permission neither saves the board nor serializes authority', puts(before).length === 0 && noAuthority(boardFile()?.nodes?.[id]) &&
      noAuthority(await owner.evaluate(id => JSON.parse(window.__canvas.serialize()).nodes[id], id)));

    const peer = await dpage(); pages.push(peer);
    const sameDevice = await presentation(peer);
    check('Another tab of the same board and device sees the local grant', await permission(sameDevice, 'db') === 'granted');
    const device = await separateDevice.newPage(); watchErrors(device); pages.push(device);
    await device.route('**/api/board', async route => {
      if (route.request().method() !== 'GET') return route.continue();
      const response = await route.fetch(), body = await response.json();
      // Obsolete permissions in a shared document must be ignored, not migrated into the device store.
      Object.assign(body.nodes[id!], { grants: { room: 'granted' }, grantRevision: body.nodes[id!].head });
      await route.fulfill({ response, json: body });
    });
    await boot(device);
    const otherDevice = await presentation(device);
    check('A separate browser profile inherits neither a real local Allow nor a legacy board decision', await permission(otherDevice, 'db') === 'prompt' &&
      await permission(otherDevice, 'room') === 'prompt' && noAuthority(await device.evaluate(id => window.__canvas.S.nodes[id], id)));
    await peer.evaluate(id => {
      const C = window.__canvas, b = JSON.parse(C.serialize()), n = b.nodes[id];
      Object.assign(n, { grants: { room: 'granted' }, grantRevision: n.head }); C.boardAdopt(b);
    }, id);
    check('Board adoption drops legacy decisions without disturbing local ones', await permission(sameDevice, 'db') === 'granted' &&
      await permission(sameDevice, 'room') === 'prompt' && noAuthority(await peer.evaluate(id => window.__canvas.S.nodes[id], id)));

    const alternate = await owner.context().newPage(); pages.push(alternate); watchErrors(alternate);
    await alternate.route('**/api/board', async route => {
      if (route.request().method() !== 'GET') return route.continue();
      const response = await route.fetch(), body = await response.json();
      body.boardId = 'separate-board';
      await route.fulfill({ response, headers: { ...response.headers(), 'x-workbench-board-scope': 'separate-board-test-fixture' }, json: body });
    });
    await boot(alternate);
    check('Identical artifact id and revision on another board do not inherit decisions', await permission(await presentation(alternate), 'db') === 'prompt');

    const permissions = (p: Page) => p.getByRole('dialog', { name: 'Artifact permissions', exact: true });
    const manage = async (p: Page, id: string) => {
      await p.evaluate(id => { const C = window.__canvas; C.jumpNode(C.S.nodes[id], 1); }, id);
      await p.locator(`.node[data-id="${id}"] button[title="Permissions: what this page may use"]`).click({ timeout: 5000 });
    };
    await owner.locator(`.node[data-id="${id}"] button[title="Permissions: what this page may use"]`).evaluate(b => (b as HTMLButtonElement).click());
    check('A synthetic click cannot open artifact permission management', await permissions(owner).isHidden() && await owner.locator('#palette').isHidden());
    await manage(owner, id); // this displayed Revoke action must not become Allow after a peer revokes it
    await manage(peer, id);
    await permissions(peer).getByRole('button', { name: 'Revoke db', exact: true }).click({ timeout: 5000 });
    const revoked = await until(async () => await permission(local, 'db') === 'denied', 2500);
    await permissions(owner).getByRole('button', { name: 'Revoke db', exact: true }).click({ timeout: 5000 });
    check('Cross-tab revocation takes effect and a stale Revoke cannot regrant it', revoked && await permission(local, 'db') === 'denied');

    const pending = request(local, 'room');
    await owner.click('#grant-review');
    const decision = request(sameDevice, 'room');
    if (await until(() => peer.locator('#grant-review').isEnabled(), 2500)) {
      await peer.click('#grant-review'); await peer.click('#grant-deny');
    } else await owner.click('#grant-deny'); // a legacy board decision could suppress the second prompt on the old host
    const pendingClosed = await until(() => owner.locator('#grant').isHidden(), 2500);
    if (!pendingClosed) await owner.click('#grant-allow');
    check('A peer denial invalidates a pending consent on this device', pendingClosed && (await decision)?.room === 'denied' && (await pending)?.room === 'denied');

    const failed = request(otherDevice, 'db');
    await device.click('#grant-review', { timeout: 5000 }).catch(() => {}); // an old shared grant may bypass consent
    await device.evaluate(() => { Storage.prototype.setItem = () => { throw new DOMException('Storage blocked', 'SecurityError'); }; });
    if (await device.locator('#grant').isVisible()) await device.click('#grant-allow');
    check('An unavailable decision store does not let Allow authorize a call in memory', (await failed)?.db === 'denied' && await permission(otherDevice, 'db') !== 'granted');
  } finally {
    await Promise.all(pages.map(p => p.close())); await separateDevice.close();
    if (id) await owner.evaluate(id => window.__canvas.removeNode(id), id);
    await settled(owner); await owner.close();
  }
});
