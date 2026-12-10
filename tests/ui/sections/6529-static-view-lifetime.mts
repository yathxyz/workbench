import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { newDaemonPage, ORIGIN } from '../daemon.mts';
import { check, ROOT, section } from '../shared.mts';
import type { Page } from 'playwright-core';

declare global {
  interface Window {
    __staticMount: { unmount(id: string): void; remount(id: string): void; beforeRuntime?: string };
  }
}

// The classic bundle does not export its module bindings. Capture the app's
// own static mounts, including each original pane and registration arguments.
async function openBoard(p: Page, beforeRuntime = false) {
  const script = readFileSync(join(ROOT!, 'app.js'), 'utf8');
  const call = '  registerViews();';
  if (!script.includes(call)) throw new Error('Cannot attach the Navigator lifecycle harness');
  await p.route('**/app.js', route => route.fulfill({ contentType: 'text/javascript', body: script.replace(call, `
      const originalMount = mountView;
      const mountArgs = new Map();
      mountView = (...args) => {
        mountArgs.set(args[0].id, args);
        return originalMount(...args);
      };
      registerViews();
      mountView = originalMount;
      window.__staticMount = {
        unmount: unmountView,
        remount: id => originalMount(...mountArgs.get(id)),
      };
      if (${beforeRuntime}) {
        try {
          window.__staticMount.unmount('ranger');
          window.__staticMount.remount('ranger');
          window.__staticMount.beforeRuntime = '';
        } catch (error) { window.__staticMount.beforeRuntime = error.message; }
      }
  `) }));
  const nodes = { lifecycle: { id: 'lifecycle', name: 'Remount fixture', kind: 'buffer', text: 'fixture', x: 100, y: 120, w: 360, h: 220 } };
  const headers = { etag: '"navigator-lifetime"' };
  await p.route('**/api/board', r => r.fulfill(r.request().method() === 'GET'
    ? { json: { v: 5, nodes, side: false, cam: { x: 0, y: 0, z: 1 }, views: {}, edges: [], strokes: [], shapes: [] }, headers }
    : { status: 204, headers }));
  await p.goto(ORIGIN + '/');
  await p.waitForFunction(() => window.__canvas?.BOOTED);
}

await section('Navigator can be disposed and remounted before Edwin initializes', async () => {
  const p = await newDaemonPage({ isolated: true });
  p.setDefaultTimeout(5000);
  try {
    await openBoard(p, true);
    const error = await p.evaluate(() => window.__staticMount.beforeRuntime);
    check('pre-runtime remount has no stale command declarations', error === '', error);
    if (error !== '') return;
    await p.keyboard.press('Control+Space'); await p.keyboard.press('Shift+V'); await p.keyboard.press('2');
    await p.locator('#rg-cur .rg-row[data-key=lifecycle]').waitFor();
    await p.keyboard.press('/');
    const filter = p.locator('#rg-filter');
    await filter.waitFor();
    await filter.fill('Remount fixture');
    check('Navigator renders with one functioning filter after a pre-runtime remount', await filter.count() === 1 && await p.locator('#rg-cur .rg-row').count() === 1);
  } finally { await p.close(); }
});

await section('Navigator disposal removes owned commands and listeners without erasing a Scheme key', async () => {
  const p = await newDaemonPage({ isolated: true });
  p.setDefaultTimeout(5000);
  try {
    await openBoard(p);
    await p.evaluate(async () => {
      await window.__canvas.openView('ranger');
      window.L.evalText(`
        (define wb-lifecycle-keys 0)
        (define-command (wb-lifecycle-key) "Count a rebound Navigator key." (interactive)
          (set! wb-lifecycle-keys (+ wb-lifecycle-keys 1)))
        (define-key wb-ranger-map "j" 'wb-lifecycle-key)`);
      await window.__canvas.openView('canvas');
      window.__staticMount.unmount('ranger');
    });
    const disposed = await p.evaluate(() => {
      const { Ed, L } = window;
      return {
        local: L.isCommand(L.intern('wb-ranger-open')),
        destination: L.isCommand(L.intern('wb-view-ranger')),
        ownedKey: !!Ed.lookupWith([L.get('wb-ranger-map') as EdwinKeymap], 'RET'),
        destinationKey: !!Ed.lookupWith([L.get('wb-views-map') as EdwinKeymap], '2'),
        userKey: L.cmdName(Ed.lookupWith([L.get('wb-ranger-map') as EdwinKeymap], 'j')),
      };
    });
    check('disposed Navigator no longer publishes a local command or a destination', !disposed.local && !disposed.destination && !disposed.destinationKey, disposed);
    check('disposal removes its Return default, not the user’s replacement for j', !disposed.ownedKey && disposed.userKey === 'wb-lifecycle-key', disposed);
    const error = await p.evaluate(() => {
      try { window.__staticMount.remount('ranger'); return ''; }
      catch (error) { return (error as Error).message; }
    });
    check('the same static pane remounts after init without duplicate commands', error === '', error);
    if (error !== '') return;
    await p.evaluate(() => window.__canvas.openView('ranger'));
    await p.keyboard.press('j');
    check('the user’s replacement still runs after remount', await p.evaluate(() => window.L.get('wb-lifecycle-keys')) === 1);
    const row = p.locator('#rg-cur .rg-row[data-key=lifecycle]');
    await row.waitFor();
    await p.evaluate(() => window.L.evalText(`
      (define wb-lifecycle-opens 0)
      (define-command (wb-ranger-open id) "Count a Navigator row opening." (interactive)
        (set! wb-lifecycle-opens (+ wb-lifecycle-opens 1)))`));
    await row.dispatchEvent('dblclick');
    check('one row activation after remount calls the current command once', await p.evaluate(() => window.L.get('wb-lifecycle-opens')) === 1);
    const after = await row.evaluate(row => {
      window.__staticMount.unmount('ranger');
      row.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
      return {
        hidden: document.querySelector<HTMLElement>('#v-ranger')!.hidden,
        userCommand: window.L.isCommand(window.L.intern('wb-ranger-open')),
        opens: window.L.get('wb-lifecycle-opens'),
      };
    });
    check('active disposal hides Navigator, removes its listener and leaves the later user command', after.hidden && after.userCommand && after.opens === 1, after);
  } finally { await p.close(); }
});

await section('Graph does not carry a wheel listener between mounts of its static pane', async () => {
  const p = await newDaemonPage({ isolated: true });
  p.setDefaultTimeout(5000);
  try {
    await openBoard(p);
    const result = await p.evaluate(async () => {
      const { G, openView } = window.__canvas;
      const canvas = document.querySelector('#g-canvas')!;
      const zoom = () => {
        G.cam.z = 1;
        canvas.dispatchEvent(new WheelEvent('wheel', { deltaY: 100, cancelable: true }));
        return G.cam.z;
      };
      await openView('graph');
      const mounted = zoom();
      await openView('canvas');
      window.__staticMount.unmount('graph');
      const disposed = zoom();
      try {
        window.__staticMount.remount('graph');
        await openView('graph');
        return { mounted, disposed, remounted: zoom() };
      } catch (error) { return { mounted, disposed, error: (error as Error).message }; }
    });
    check('the actual Graph wheel handler stops zooming on disposal', result.mounted < 1 && result.disposed === 1, result);
    check('the same Graph canvas zooms by the original step once on remount', result.mounted < 1 && result.remounted === result.mounted, result);
  } finally { await p.close(); }
});
