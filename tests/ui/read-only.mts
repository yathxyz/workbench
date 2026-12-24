import { check, sleep, state, until, watchErrors } from './shared.mts';
import { H } from './daemon.mts';

const { browser } = state;
async function openBoard(p: import('playwright-core').Page) {
  p.setDefaultTimeout(30_000);
  watchErrors(p);
  await p.goto(H.caddy);
  await p.waitForFunction(() => window.__canvas?.BOOTED);
}
const p = await browser.newPage({ viewport: { width: 1500, height: 950 } });
await openBoard(p);
check('wb-web without an edit socket does not start the page editor', await p.evaluate(() => window.__canvas.INFO?.edit === false && !window.__canvas.FR.on));
for (const saved of [{ buf: 'notes/ro-page.md', snap: '# ro\n\nline two\n' }, { text: '# inline page\n\nnot adopted yet\n' }]) {
  const st = await p.evaluate(async saved => {
    const c = window.__canvas, pg = c.addNode({ kind: 'buffer', name: 'ro-page', ...saved, x: 3100, y: 0, w: 420, h: 300 });
    const body = c.live[pg.id].el, pre = body.querySelector('pre.ro-text') as HTMLElement | null;
    const card = { text: pre?.textContent, editable: !!body.querySelector('[contenteditable=""], [contenteditable="true"], textarea, .cm-editor') || pre?.isContentEditable, notice: body.querySelector('.ro-off')?.textContent };
    await c.openView('editor', { kind: 'page', id: pg.id });
    const ed = { text: document.querySelector('#ed-host .ed-ro')?.textContent, notice: document.querySelector('#ed-host .fr-off')?.textContent };
    c.setView('canvas'); c.removeNode(pg.id);
    return { card, ed, cm: !!document.querySelector('[class^="cm-"], [class*=" cm-"]') };
  }, saved);
  check('N71: the card and Editor view show the saved ' + (saved.buf ? 'snapshot' : 'inline page text') + ' and the edwind notice without an editor',
    st.card.text === (saved.snap ?? saved.text) && !st.card.editable && /Page editing needs edwind/.test(st.card.notice) && st.ed.text === st.card.text && st.ed.notice === st.card.notice && !st.cm, JSON.stringify(st));
}
// Without a notes index the navigator and tool can still follow the links that are in board pages.
const links = await p.evaluate(async () => {
  const c = window.__canvas, s = c.S;
  const page = (name: string, text: string) => c.addNode({ kind: 'buffer', name, text, in: null, x: 4400, y: 1600, w: 380, h: 260 });
  const source = page('check-source', '[[check-target]] [[check-target]] [[check-orphan]] [[check-other]]');
  const target = page('check-target', '[[check-orphan]]');
  const origin = page('check-origin', '[[check-source]]');
  const root = c.rgEntries('link:').filter((e: RgEntry) => e.name.startsWith('check-')).map((e: RgEntry) => e.name + ' ' + e.meta);
  const children = c.rgEntries('link:check-source').map((e: RgEntry) => e.name + ' ' + e.meta + ' ' + e.kind);
  const tool = await c.AGENT_TOOLS.find((t: AgentTool) => t.name === 'backlinks').run({ title: target.name });
  c.linkPerspFrom(source.name);
  const frames = Object.values<FrameNode>(s.nodes).filter(n => n.derived === 'link');
  const members = c.kidsOf(frames[0].id).map((n: BoardNode) => n.kind + ':' + n.name);
  const ghost = c.kidsOf(frames[0].id).find((n: BoardNode) => n.kind === 'ghost' && n.linkTitle === 'check-orphan');
  const made = c.ghostOpen(ghost), replaced = made?.kind === 'buffer' && made.in === frames[0].id && !s.nodes[ghost.id];
  const dimmed = c.live[origin.id].el.classList.contains('persp-dim');
  c.perspSet('manual', true);
  const stays = !!made && c.findPage('check-orphan')?.id === made.id;
  for (const n of [source, target, origin, made]) if (n) c.removeNode(n.id);
  return { root, children, tool, members, frames: frames.length, replaced, dimmed, stays };
});
check('link: pages are ordered by backlink count, children carry multiplicity or a missing-page label, and backlinks include the linking line',
  links.root[0] === 'check-target → 1 ← 2' && links.root.includes('check-source → 3 ← 1') && links.children[0] === 'check-target ×2 → 1 ← 2 buffer' && links.children.includes('check-orphan no page yet ghost') && links.tool.startsWith('check-target: ← 2 in, → 1 out\ncheck-source:1 · [['), JSON.stringify(links));
check('the link perspective groups the root, target and unresolved titles, dims unrelated cards and opens a missing page in place that survives the return to manual',
  links.frames === 1 && links.members.join() === 'buffer:check-source,buffer:check-target,ghost:check-orphan,ghost:check-other' && links.replaced && links.dimmed && links.stays, JSON.stringify(links));
await p.close();
{
  const tc = await browser.newContext({ viewport: { width: 1500, height: 950 }, hasTouch: true });
  const T = await tc.newPage(); await openBoard(T);
  const cdp = await tc.newCDPSession(T);
  // A flick, a tap and a rest are told apart by the times of the events, so these say when the hand moved and not when a busy machine got to it.
  let clock = 0;
  const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', pts: number[][], after = 0) => cdp.send('Input.dispatchTouchEvent', { type, timestamp: (clock = after ? clock + after : Date.now()) / 1000, touchPoints: pts.map(([x, y], id) => ({ x, y, id })) });
  const gesture = async (from: number[][], to: number[][], steps = 10, rest = 0) => {   // fingers from → to, one frame a step; rest: ms still before the lift
    await touch('touchStart', from);
    for (let i = 1; i <= steps; i++) { await sleep(16); await touch('touchMove', from.map(([x, y], k) => [x + (to[k][0] - x) * i / steps, y + (to[k][1] - y) * i / steps]), 16); }
    if (rest) await sleep(rest);   // else the lift follows the last move at once, as a flick's does
    await touch('touchEnd', [], rest || 1);
  };
  const cam = () => T.evaluate(() => ({ ...window.__canvas.S.cam }));
  // No hand, flight, glide or wheel moves the camera, and no card is still entering.
  const quiet = () => T.waitForFunction(() => !window.__canvas.LOD.busy() && !document.querySelector('.node.entering'));
  const home = async () => { await T.evaluate(() => { const C = window.__canvas; Object.assign(C.S.cam, { x: 19400, y: 19700, z: 1 }); C.applyCam(); }); await quiet(); };
  const ids = await T.evaluate(() => {
    const C = window.__canvas, S = C.S;
    const pg = C.addNode({ kind: 'buffer', name: 'n56-page', x: 20000, y: 20000, w: 480, h: 380, text: '# n56\n' + Array.from({ length: 120 }, (_, i) => '- line ' + i).join('\n') }).id;
    const a = C.addNode({ kind: 'buffer', name: 'n56-a', x: 19700, y: 20000, w: 220, h: 130, text: '# a' }).id;
    const b = C.addNode({ kind: 'buffer', name: 'n56-b', x: 19700, y: 20250, w: 220, h: 130, text: '# b' }).id;
    const c = C.addNode({ kind: 'buffer', name: 'n56-c', x: 20600, y: 20000, w: 220, h: 130, text: '# c' }).id;
    S.edges.push({ id: 'n56-ab', from: a, to: b, type: 'spawn' }, { id: 'n56-pc', from: pg, to: c, type: 'pipe' });
    return { pg, a, b, c };
  });
  await home();
  const mid: [number, number] = [600 + 240, 300 + 190];   // the page's middle
  const bg = await T.evaluate((): [number, number] | null => { const bare = (x: number, y: number) => ['viewport', 'world'].includes(document.elementFromPoint(x, y)?.id!); for (let y = 500; y < 860; y += 20) for (let x = 1050; x < 1460; x += 20) if (bare(x, y) && bare(x - 320, y) && bare(x - 160, y) && [[-40, -40], [40, -40], [-40, 40], [40, 40], [-360, -40], [-360, 40]].every(([dx, dy]) => bare(x + dx, y + dy))) return [x, y]; return null; });   // 40 px clear: the browser's touch adjustment snaps a finger to a handle's hit area (F-A36 R4) nearby
  const hits = await T.evaluate(([bg, mid]) => [!!bg, !!document.elementFromPoint(...mid)?.closest('.node .body')], [bg, mid] as const);
  let c0 = await cam();
  await gesture([[mid[0] - 50, mid[1]], [mid[0] + 50, mid[1]]], [[mid[0] - 100, mid[1]], [mid[0] + 100, mid[1]]]);
  let c1 = await cam();
  check('N57: two fingers on a page zoom the camera (a pinch over a card was ignored)', hits[0] && hits[1] && Math.abs(c1.z / c0.z - 2) < 0.05, JSON.stringify({ hits, z0: c0.z, z1: c1.z }));
  await home(); c0 = await cam();
  await gesture([bg!], [[bg![0] - 300, bg![1]]], 6); await quiet(); c1 = await cam();   // the glide has run out
  const glided = (c1.x - c0.x) - 300;
  await home(); c0 = await cam();
  await gesture([bg!], [[bg![0] - 300, bg![1]]], 6, 150); await sleep(900); const c2 = await cam();
  check('N57: a one-finger pan that lifts while moving glides on; one that rests before the lift stays', glided > 60 && Math.abs(c2.x - c0.x - 300) < 1, JSON.stringify({ glided, rested: c2.x - c0.x - 300 }));
  await gesture([bg!], [[bg![0] - 300, bg![1]]], 6); await quiet();   // a touch flick, then a quick middle-button drag
  await T.mouse.move(...bg!); await T.mouse.down({ button: 'middle' }); for (let i = 1; i <= 6; i++) await T.mouse.move(bg![0] - 50 * i, bg![1]);
  await T.mouse.up({ button: 'middle' }); const m0 = await cam(); await sleep(600); const m1 = await cam();
  check('N57: a mouse pan after a touch flick does not glide', m1.x === m0.x && m1.y === m0.y, JSON.stringify({ m0, m1 }));
  await T.evaluate(() => { const C = window.__canvas; Object.assign(C.S.cam, { x: 15000, y: 15000, z: 0.3 }); C.applyCam(); });
  await quiet();
  // A flight to z 1, slow enough that the finger finds it under way on any machine.
  const slow = await T.evaluate(id => { const C = window.__canvas, slow = C.MOTION.slow; C.MOTION.slow = 5000; C.jumpNode(C.S.nodes[id]); C.MOTION.slow = slow; return C.S.cam.x; }, ids.pg);
  await T.waitForFunction(x => window.__canvas.S.cam.x !== x, slow);
  await touch('touchStart', [bg!]); const caught = await cam(); await sleep(600); const held = await cam(); await touch('touchEnd', []);
  check('N57: a finger down during a flight stops it where it is (the flight overwrote the hand)', held.z < 0.95 && JSON.stringify(held) === JSON.stringify(caught), JSON.stringify({ caught, held }));   // the flight lands at z 1; it may pull back below 0.3 on the way
  await home();
  const hdr = (id: string) => T.evaluate((id): [number, number] => { const r = document.querySelector(`.node[data-id="${id}"] .hdr`)!.getBoundingClientRect(); return [r.x + 60, r.y + r.height / 2]; }, id);
  const drag = async (h: [number, number], dy: number) => { await T.mouse.move(...h); await T.mouse.down(); for (let i = 1; i <= 8; i++) await T.mouse.move(h[0], h[1] + i * dy / 8); await T.mouse.up(); await sleep(300); };
  await drag(await hdr(ids.b), 10);   // draws the board's edges
  await T.evaluate(() => { window.__n56 = document.querySelector('.redge[data-edge="n56-pc"]'); });
  await drag(await hdr(ids.a), 40);
  const kept = await T.evaluate(() => ({ same: document.querySelector('.redge[data-edge="n56-pc"]') === window.__n56 && !!window.__n56, ab: !!document.querySelector('.redge[data-edge="n56-ab"]') }));
  check('N57: dragging a card redraws its own edges and keeps the drawing of the others', kept.same && kept.ab, JSON.stringify(kept));

  // N68 (F-A36): motion and touch R1-R5. A double tap on bare canvas zooms 2x about the finger and makes no page; one
  // finger on a page scrolls the page; a mouse notch eases the zoom while a trackpad step is at once; the far look has
  // hysteresis; a layout change plays as a FLIP; a new card enters and a removed one leaves a fading ghost; on a coarse
  // pointer the small handles have 44 px hit areas.
  await home();
  const vr = await T.evaluate(() => { const r = document.querySelector('#viewport')!.getBoundingClientRect(); return [r.left, r.top]; });
  const under = (c: { x: number; y: number; z: number }, p: number[]) => [c.x + (p[0] - vr[0]) / c.z, c.y + (p[1] - vr[1]) / c.z];
  const nodesN = () => T.evaluate(() => Object.keys(window.__canvas.S.nodes).length);
  const tap = async (p: number[], after = 0) => { await sleep(after); await touch('touchStart', [p], after); await sleep(40); await touch('touchEnd', [], 40); };
  c0 = await cam(); const k0 = await nodesN();
  await tap(bg!); await tap(bg!, 150); await quiet();
  c1 = await cam(); const k1 = await nodesN(), w0 = under(c0, bg!), w1 = under(c1, bg!);
  check('N68: a double tap on bare canvas zooms 2x about the finger (the point under it stays) and makes no page', Math.abs(c1.z / c0.z - 2) < 0.02 && Math.hypot(w1[0] - w0[0], w1[1] - w0[1]) < 2 && k1 === k0, JSON.stringify({ z0: c0.z, z1: c1.z, w0, w1, k0, k1 }));
  await home(); c0 = await cam();
  const scrolled = () => T.evaluate((id: string) => Math.max(...[...document.querySelectorAll(`.node[data-id="${id}"] *`)].map(e => e.scrollTop)), ids.pg), sc0 = await scrolled();
  await gesture([[mid[0], mid[1] + 100]], [[mid[0], mid[1] - 100]], 10, 150);
  await until(async () => await scrolled() > sc0); const sc1 = await scrolled(); c1 = await cam();
  check('N68: one finger dragged on a page scrolls the page and leaves the camera', sc1 > sc0 && c1.x === c0.x && c1.y === c0.y && c1.z === c0.z, JSON.stringify({ sc0, sc1, c0, c1 }));
  await home();
  const wh = await T.evaluate(async (p: number[]) => {
    const C = window.__canvas, vp = document.querySelector('#viewport')!, z0 = C.S.cam.z;
    const wheel = (dy: number) => vp.dispatchEvent(new WheelEvent('wheel', { deltaY: dy, ctrlKey: true, clientX: p[0], clientY: p[1], bubbles: true, cancelable: true }));
    wheel(100); const zNow = C.S.cam.z, easing = !!C.WHEEL.raf;
    wheel(100); wheel(100);
    const deadline = performance.now() + 5000;
    while (C.WHEEL.raf && performance.now() < deadline) await new Promise(r => requestAnimationFrame(r));
    const zEnd = C.S.cam.z;
    const zt = C.S.cam.z; wheel(4); const zPad = C.S.cam.z;
    return { z0, zNow, easing, zEnd, want: z0 * Math.exp(-0.75), zt, zPad, padWant: zt * Math.exp(-0.04) };
  }, bg!);
  check('N68: a mouse notch with Ctrl eases the zoom (nothing jumps in the event) and three notches end at their product; a trackpad step zooms at once', wh.zNow === wh.z0 && wh.easing && Math.abs(wh.zEnd / wh.want - 1) < 0.005 && Math.abs(wh.zPad / wh.padWant - 1) < 0.001, JSON.stringify(wh));
  await quiet();
  const lod = await T.evaluate(() => {
    const C = window.__canvas, far = () => document.querySelector('#world')!.classList.contains('far'), at = (z: number) => { C.S.cam.z = z; C.applyCam(); return far(); };
    return [at(0.6), at(0.44), at(0.41), at(0.46), at(0.47), at(0.49), at(0.44)];
  });
  check('N68: the far look comes on below 0.42 and goes above 0.48: a camera that rests near 0.45 does not flip it', JSON.stringify(lod) === JSON.stringify([false, false, true, true, true, false, false]), JSON.stringify(lod));
  await home();
  const flip = await T.evaluate(async (id: string) => {
    const C = window.__canvas, n = C.S.nodes[id], e = document.querySelector<HTMLElement>(`.node[data-id="${id}"]`)!, raf = () => new Promise(r => requestAnimationFrame(r));
    C.settle(); n.x += 200; C.placeAny(n); const placed = parseFloat(e.style.left) === n.x;
    // flipPlay precedes this callback in the same frame. A second RAF can
    // arrive after cleanup when Chromium yields the renderer under load.
    await raf(); const mid = { flip: e.classList.contains('flip'), x: e.getBoundingClientRect().left };
    const deadline = performance.now() + 5000;
    while (e.classList.contains('flip') && performance.now() < deadline) await raf();
    const end = { flip: e.classList.contains('flip'), x: e.getBoundingClientRect().left, t: e.style.transform };
    n.x -= 200; C.placeAny(n);
    return { placed, mid, end };
  }, ids.c);
  check('N68: a layout change plays as a FLIP: the card is laid out at its end at once, runs there on a transform, and ends with no transform or flip class', flip.placed && flip.mid.flip && flip.end.x - flip.mid.x > 20 && !flip.end.flip && flip.end.t === '', JSON.stringify(flip));
  const enter = await T.evaluate(async () => {
    const C = window.__canvas, n = C.addNode({ kind: 'buffer', name: 'n68-new', x: 20100, y: 20500, w: 220, h: 130, text: '# new' }), e = document.querySelector(`.node[data-id="${n.id}"]`)!;
    const gone = async (is: () => unknown) => { const deadline = performance.now() + 5000; while (is() && performance.now() < deadline) await new Promise(r => requestAnimationFrame(r)); };
    const entering = e.classList.contains('entering');
    await gone(() => e.classList.contains('entering')); const after = e.classList.contains('entering');
    C.removeNode(n.id); const ghost = document.querySelectorAll('.node-ghost').length;
    await gone(() => document.querySelector('.node-ghost'));
    return { entering, after, ghost, gone: document.querySelectorAll('.node-ghost').length };
  });
  check('N68: a new card enters (class entering, gone when its animation ends); a removed card leaves a fading ghost that goes', enter.entering && !enter.after && enter.ghost === 1 && enter.gone === 0, JSON.stringify(enter));
  const hit = await T.evaluate((id: string) => {
    const C = window.__canvas, z = 0.8;
    C.zoomAt(0, 0, z / C.S.cam.z);
    const coarse = matchMedia('(pointer: coarse)').matches, q = (s: string) => document.querySelector<HTMLElement>(`.node[data-id="${id}"] ${s}`);
    const h = (e: HTMLElement | null) => { if (!e) return null; const b = getComputedStyle(e, '::before'); return b.content === 'none' ? 0 : Math.round(parseFloat(b.height) * z); };
    return { coarse, rs: h(q('.rs')), hb: h(q('.hdr .hb')) };
  }, ids.c);
  check('N68: on a touch screen (pointer: coarse) a card’s resize handle and header buttons still hit at 44 screen px at 0.8 zoom', hit.coarse && (hit.rs ?? 0) >= 44 && (hit.hb === null || hit.hb >= 44), JSON.stringify(hit));
  await tc.close();
}

// ---------------- N62: a pen's barrel button (F-A31). CDP pen events: the button pressed in hover (middle as X11 Wacom
// drivers send it, right as Windows Ink does) pans and inks nothing; the tip landing while the barrel is held, a barrel
// pressed in the middle of a stroke, and a tip that lands where a barrel pan just ended all pan; plain strokes still ink.
{
  const T = await browser.newPage({ viewport: { width: 1500, height: 950 } }); await openBoard(T);
  const cdp = await T.context().newCDPSession(T);
  const BIT = { none: 0, left: 1, right: 2, middle: 4 };
  const pen = (type: 'mouseMoved' | 'mousePressed' | 'mouseReleased', x: number, y: number, button: 'none' | 'left' | 'middle' | 'right' = 'none', buttons = 0) => cdp.send('Input.dispatchMouseEvent', { type, x, y, button, buttons, pointerType: 'pen', clickCount: type === 'mouseMoved' ? 0 : 1 });
  await pen('mouseMoved', 700, 400); await sleep(600);   // the first pen event turns on tablet mode
  const pg = await T.evaluate(() => window.__canvas.addNode({ kind: 'buffer', name: 'n62-page', x: 30700, y: 30300, w: 360, h: 260, text: '# n62' }).id);
  const home = () => T.evaluate(() => { const C = window.__canvas; Object.assign(C.S.cam, { x: 30000, y: 30000, z: 1 }); C.applyCam(); window.__n62menus ??= 0; });
  await home(); await sleep(300);
  await T.evaluate(() => addEventListener('contextmenu', e => { if (!e.defaultPrevented) window.__n62menus++; }));
  const at = await T.evaluate((): [number, number] | null => { const bare = (x: number, y: number) => ['viewport', 'world'].includes(document.elementFromPoint(x, y)?.id!); for (let y = 300; y < 800; y += 20) for (let x = 400; x < 1200; x += 20) if (bare(x, y) && bare(x + 260, y)) return [x, y]; return null; });
  const onPage = await T.evaluate((id): [number, number] => { const r = document.querySelector(`.node[data-id="${id}"] .body`)!.getBoundingClientRect(); return [r.x + 40, r.y + 60]; }, pg);
  const run = async (from: [number, number] | null, steps: [string, string | number][]) => {   // steps: ['down'|'up', button] or ['move', dx]; → strokes added, camera moved, menus opened
    await home(); await sleep(400);
    const st = () => T.evaluate(() => ({ n: window.__canvas.S.strokes.length, x: window.__canvas.S.cam.x, m: window.__n62menus + (!document.getElementById('palette')!.hidden as unknown as number) }));
    const a = await st(); let held = 0, [x, y] = from!;
    for (const [k, v] of steps) {
      if (k === 'down') { held |= BIT[v as keyof typeof BIT]; await pen('mousePressed', x, y, v as keyof typeof BIT, held); }
      else if (k === 'up') { held &= ~BIT[v as keyof typeof BIT]; await pen('mouseReleased', x, y, v as keyof typeof BIT, held); }
      else if (k === 'wait') await sleep(v as number);
      else for (let i = 0; i < 8; i++) { x += (v as number) / 8; await pen('mouseMoved', x, y, 'none', held); await sleep(10); }
    }
    await sleep(150); const b = await st();
    return { ink: b.n - a.n, pan: Math.round(a.x - b.x), menus: b.m - a.m };
  };
  const r: Record<string, Record<string, Awaited<ReturnType<typeof run>>>> = {};
  for (const t of ['select', 'pen', 'erase']) {
    await T.evaluate(t => window.__canvas.setTool(t), t);
    r[t] = {
      mid: await run(at, [['down', 'middle'], ['move', 200], ['up', 'middle']]),
      right: await run(at, [['down', 'right'], ['move', 200], ['up', 'right']]),
      card: await run(onPage, [['down', 'middle'], ['move', 200], ['up', 'middle']]),
      tip: await run(at, [['down', 'middle'], ['move', 20], ['down', 'left'], ['move', 200], ['up', 'left'], ['up', 'middle']]),
      late: await run(at, [['down', 'left'], ['move', 24], ['down', 'right'], ['move', 200], ['up', 'right'], ['up', 'left']]),
      tap: await run(at, [['down', 'middle'], ['move', 200], ['up', 'middle'], ['wait', 60], ['down', 'left'], ['up', 'left']]),
    };
  }
  await T.evaluate(() => window.__canvas.setTool('pen'));
  const stroke = await run(at, [['down', 'left'], ['move', 120], ['up', 'left']]), dot = await run(at, [['down', 'left'], ['up', 'left']]);
  const pans = (o: { ink: number; pan: number; menus: number }, d = 200) => o.ink === 0 && Math.abs(o.pan - d) < 2 && o.menus === 0;
  check('N62: a pen\'s barrel button (middle or right) in hover pans the camera, over the canvas and over a page, with every tool, and leaves no ink or menu',
    ['select', 'pen', 'erase'].every(t => pans(r[t].mid) && pans(r[t].right) && pans(r[t].card)), JSON.stringify(r));
  check('N62: the tip landing while the barrel is held, a barrel pressed mid-stroke, and a tip that lands where a barrel pan just ended all pan and leave no ink',
    ['select', 'pen', 'erase'].every(t => pans(r[t].tip, 220) && pans(r[t].late) && pans(r[t].tap)), JSON.stringify(r));
  check('N62: a plain pen stroke and a pen tap well after a pan still ink and do not move the camera', stroke.ink === 1 && stroke.pan === 0 && dot.ink === 1 && dot.pan === 0, JSON.stringify({ stroke, dot }));
  await T.close();
}
