import { check, section, state } from '../shared.mts';
import { ORIGIN } from '../daemon.mts';

await section('Coincident fingers during a canvas pinch', async () => {
  const ctx = await state.browser.newContext({ hasTouch: true, serviceWorkers: 'block' });
  try {
    const p = await ctx.newPage();
    await p.route('**/api/board', r => r.fulfill({ json: { v: 5, nodes: {}, edges: [], strokes: [], shapes: [], views: {}, cam: { x: 0, y: 0, z: 0.5 } }, headers: { etag: '"pinch"' } }));
    await p.goto(ORIGIN); await p.waitForFunction(() => window.__canvas?.BOOTED);
    const cdp = await ctx.newCDPSession(p), box = (await p.locator('#viewport').boundingBox())!;
    const x = Math.round(box.x + box.width / 2), y = Math.round(box.y + box.height / 2);
    const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', offsets: number[]) => cdp.send('Input.dispatchTouchEvent', {
      type, touchPoints: offsets.map((dx, i) => ({ id: i + 1, x: x + dx, y })),
    });
    const cam = () => p.evaluate(() => ({ ...window.__canvas.S.cam }));
    const same = (a: Cam, b: Cam) => a.z === b.z && a.x === b.x && a.y === b.y;
    const base = await cam();
    await touch('touchStart', [0, 0]); await touch('touchMove', [0, 80]);
    check('The first distinct contact pair establishes a baseline without moving the camera', same(base, await cam()));
    await touch('touchMove', [0, 120]); const spread = await cam();
    check('A spread after a coincident start zooms relative to the first nonzero separation', Math.abs(spread.z / base.z - 1.5) < 0.01);
    await touch('touchMove', [0, 0]);
    check('Coincident contacts mid-gesture leave the camera unchanged', same(spread, await cam()));
    await touch('touchMove', [0, 180]); const resumed = await cam();
    check('Zoom resumes from the last distinct pair with finite pan coordinates',
      Number.isFinite(resumed.x) && Number.isFinite(resumed.y) && Math.abs(resumed.z / spread.z - 1.5) < 0.01);
    await touch('touchEnd', []);
  } finally { await ctx.close(); }
});
