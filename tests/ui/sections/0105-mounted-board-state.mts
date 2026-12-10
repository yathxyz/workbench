import assert from 'node:assert/strict';
import type { Frame, Page } from 'playwright-core';
import { H, ORIGIN, api, newDaemonPage, settled } from '../daemon.mts';
import { artifactFrame, check, section, state, until, watchErrors } from '../shared.mts';

const scopeHeader = 'x-workbench-board-scope';

await section('One board scope at two same-origin mounts', async () => {
  assert.ok(H.mount && H.mountAlias, 'Run the mounted fixture with WB_UI_PREFIX=1');
  const context = await state.browser.newContext({ viewport: { width: 1500, height: 950 }, serviceWorkers: 'block' });
  const owner = await context.newPage(), peer = await context.newPage(), other = await context.newPage();
  for (const page of [owner, peer, other]) watchErrors(page);
  const booted = (p: Page) => p.waitForFunction(() => window.__canvas?.BOOTED && window.__perf?.frame?.ready);
  const boot = async (p: Page, base: string, entry = '/') => {
    const response = p.waitForResponse(r => r.url() === base + '/api/board' && r.request().method() === 'GET');
    await p.goto(base + entry);
    await booted(p);
    return (await response).headers()[scopeHeader];
  };
  const camera = (p: Page) => p.evaluate(() => JSON.stringify(window.__canvas.S.cam));
  const moveCamera = async (p: Page, dx: number) => {
    const moved = await p.evaluate(dx => {
      const C = window.__canvas;
      C.S.cam.x += dx;
      C.applyCam();
      return JSON.stringify(C.S.cam);
    }, dx);
    await p.waitForFunction(moved => Object.values(localStorage).includes(moved), moved);
    return moved;
  };
  const otherBase = H.caddy + H.mountAlias;
  let id: string | undefined;
  try {
    // Let another browser context seed a fresh board so its first-run camera is not part of this fixture's storage.
    const seeded = async () => (await (await api('/api/board')).json())?.v === 5;
    if (!await seeded()) {
      const seed = await newDaemonPage({ isolated: true });
      try { await boot(seed, ORIGIN); assert.ok(await until(seeded)); }
      finally { await seed.close(); }
    }
    const scope = await boot(owner, ORIGIN);
    const otherScope = await boot(other, otherBase, '/index.html');
    const before = await camera(other);
    assert.ok(scope, 'The fixture must serve a real board scope');
    assert.equal(otherScope, scope);
    assert.equal(await camera(owner), before, 'Both mounts must start with the same camera');

    await other.goto('about:blank'); // Discard any initial camera save before changing the first mount.
    const moved = await moveCamera(owner, 17);
    await boot(other, otherBase, '/index.html');
    const restored = await camera(other);
    check('Changing the camera at one mount does not change reload at the other mount', moved !== before && restored === before, { before, moved, restored });
    // On the old build only run the benign camera contract, not the consent workflow below.
    if (moved === before || restored !== before) return;
    const otherMoved = await moveCamera(other, -29);
    // Load the entry URL, not a saved navigation hash (which intentionally repositions the camera).
    await Promise.all([owner.goto('about:blank'), other.goto('about:blank')]);
    await Promise.all([boot(owner, ORIGIN), boot(other, otherBase, '/index.html')]);
    const [ownCam, otherCam] = await Promise.all([camera(owner), camera(other)]);
    check('Each mount restores its own camera after both have changed',
      ownCam === moved && otherCam === otherMoved, { moved, ownCam, otherMoved, otherCam });

    await boot(peer, ORIGIN, '/index.html');
    const peerCam = await camera(peer);
    check('The mounted directory and its index.html share camera state', peerCam === moved, { moved, peerCam });

    const write = owner.waitForRequest(r => r.url() === ORIGIN + '/api/board' && r.method() === 'PUT');
    id = await owner.evaluate(async (): Promise<string> => (await window.__canvas.newArtifact(
      'Mount state fixture', '<p id="mount-state-fixture">Mount state fixture</p>', { db: {} })).id);
    assert.ok(await settled(owner));
    check('Board writes send the original server scope rather than the browser namespace', (await write).headers()[scopeHeader] === scope);
    await Promise.all([peer.reload(), other.reload()]);
    await Promise.all([booted(peer), booted(other)]);

    const frame = async (p: Page) => {
      const artifact = await artifactFrame(p.locator(`.node[data-id="${id}"] .art-frame`));
      await artifact.locator('#mount-state-fixture').waitFor({ state: 'attached' });
      await p.waitForFunction(id => window.__canvas.live[id]?.hello, id!);
      return artifact;
    };
    const [ownFrame, peerFrame, otherFrame] = await Promise.all([frame(owner), frame(peer), frame(other)]);
    const permission = (f: Frame) => f.evaluate(async () => (await wb.use('permissions')).state('db'));
    const decide = async (p: Page, f: Frame, choice: 'allow' | 'deny') => {
      const pending = f.evaluate(async () => (await wb.use('permissions')).request('db'));
      await p.locator('#grant-review').click();
      await p.locator('#grant-' + choice).click();
      return (await pending)?.db;
    };
    assert.equal(await permission(ownFrame), 'prompt');
    assert.equal(await decide(owner, ownFrame, 'allow'), 'granted');
    const otherDecision = await permission(otherFrame);
    check('An Allow reaches a peer at the same mount but does not approve the same revision at the other mount',
      await permission(peerFrame) === 'granted' && otherDecision === 'prompt', otherDecision);
    if (otherDecision === 'prompt') {
      assert.equal(await decide(other, otherFrame, 'deny'), 'denied');
      check('Denying at the other mount does not withdraw the original mount’s Allow', await permission(ownFrame) === 'granted');
    }

    await owner.evaluate(() => window.__canvas.deskGo(7, true));
    const away = '#st-desk .dk.away[data-slot="7"]';
    await peer.locator(away).waitFor();
    check('A scratch desk and its occupied-window indicator sync within a mount, not between mounts',
      !(await other.locator('#st-desk .dk[data-slot="7"]').count()));
  } finally {
    await Promise.all([other.close(), peer.close()]);
    if (id) {
      await owner.evaluate(id => { const C = window.__canvas; C.deskGo(0, true); C.removeNode(id); }, id);
      await settled(owner);
    }
    await context.close();
  }
});
