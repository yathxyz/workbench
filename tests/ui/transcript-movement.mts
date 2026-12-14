// Real hub -> web -> Chromium replay. Seed only the harness's stopped, private hub (see front-replay-bench.py).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { Page } from 'playwright-core';
import { stats } from '../front-browser.mts';
import { ctx, forgetFixtureSession, H, hubCtl, ORIGIN } from './daemon.mts';
import { state, watchErrors } from './shared.mts';

const sid = 'transcript-20k', turns = 1000, lines = 20_000, epoch = 1_750_000_000_000;
const controlSid = sid + '-control';
// Three lifecycle rows, 19,995 turn rows, and Edwin's two empty tail rows.
const longEvery = 100, longOutput = 110, shortOutput = 10, lastOutput = 5;
const label = (n: number) => `T${String(n).padStart(4, '0')}`;
const prompt = (n: number) => `Prompt: ${label(n)} inspect`;
const tool = (n: number) => `Tool: read [completed] ${label(n)} inspect`;
const outputLines = (i: number) => i % longEvery === 0 ? longOutput : i === turns - 1 ? lastOutput : shortOutput;
const promptLine = (i: number) => 3 + i * (9 + shortOutput) + Math.ceil(i / longEvery) * (longOutput - shortOutput);
const tailResult = `${label(turns - 1)} result`;
const tailResultLine = promptLine(turns - 1) + 7 + lastOutput;
type Body<E = JournalEvent> = E extends JournalEvent ? Omit<E, 'seq' | 'ts'> : never;

function seed() {
  const dir = path.join(H.stateDir, 'acp');
  const record = (e: Body, seq: number, createdAt = epoch) => JSON.stringify({ seq, ts: createdAt + seq, ...e });
  const writeJournal = (id: string, createdAt: number, journal: string) => {
    fs.writeFileSync(path.join(dir, id + '.jsonl'), journal, { flag: 'wx' });
    fs.writeFileSync(path.join(dir, id + '.json'), JSON.stringify({ sid: id, agent: 'stub', cwd: H.notesDir, createdAt, agentSessionId: id, seenSeq: 0 }), { flag: 'wx' });
  };
  const events: string[] = [];
  const add = (e: Body) => events.push(record(e, events.length + 1));
  const text = (value: string) => ({ type: 'text', text: value });
  add({ e: 'spawn', via: 'new', pid: 1234 });
  add({ e: 'session', via: 'new', sessionId: sid, configOptions: [] });
  for (let i = 0; i < turns; i++) {
    const id = label(i), title = id + ' inspect';
    const output = Array.from({ length: outputLines(i) }, (_, n) => `${id} body ${String(n).padStart(3, '0')} 0123456789abcdef0123456789abcdef`).join('\n');
    add({ e: 'prompt', prompt: [text(title)] });
    add({ e: 'update', update: { sessionUpdate: 'agent_thought_chunk', messageId: 'think-' + id, content: text(id + ' thinking') } });
    add({ e: 'update', update: { sessionUpdate: 'tool_call', toolCallId: 'read-' + id, kind: 'read', title, status: 'in_progress' } });
    add({ e: 'update', update: { sessionUpdate: 'tool_call_update', toolCallId: 'read-' + id, status: 'completed',
      locations: [{ path: 'input.txt', line: i + 1 }], content: [{ type: 'content', content: text(output) }] } });
    add({ e: 'update', update: { sessionUpdate: 'agent_message_chunk', messageId: 'reply-' + id, content: text(id + ' result') } });
    add({ e: 'turn_end', stopReason: 'end_turn' });
  }
  const exit: Body = { e: 'exit', code: 0, signal: null, reason: 'exited' };
  add(exit);
  const journal = events.join('\n') + '\n';
  fs.mkdirSync(dir, { recursive: true });
  writeJournal(sid, epoch, journal);
  // With ended sessions visible, Agents automatically attaches its first row. Keep that
  // selection off the measured session, even on a fresh board with no live agents.
  writeJournal(controlSid, epoch + 1, record({ e: 'session', via: 'new', sessionId: controlSid }, 1, epoch + 1) + '\n' + record(exit, 2, epoch + 1) + '\n');
  return { lines, turns, events: events.length, journalBytes: Buffer.byteLength(journal), longTools: turns / longEvery, longOutput, shortOutput, lastOutput };
}

interface Target { line: number; text: string; folded?: boolean }
const turnAt = (i: number, folded = false): Target => ({ line: promptLine(i), text: prompt(i), folded });
const toolAt = (i: number): Target => ({ line: promptLine(i) + 3, text: tool(i), folded: true });
const motion = [
  { name: 'native gg', keys: ['g', 'g'], target: { line: 1, text: '· agent started' } },
  { name: 'native G', keys: ['G'], target: { line: lines - 1, text: '' } },
  { name: 'native counted G', keys: [...String(promptLine(900)), 'G'], target: turnAt(900) },
  { name: 'next turn', keys: ['Control+c', 'n'], target: turnAt(901) },
  { name: 'previous turn', keys: ['Control+c', 'p'], target: turnAt(900) },
  { name: 'close parent (for next tool)', keys: ['z', 'c'], target: turnAt(900, true) },
  { name: 'next tool in closed turn', keys: ['Control+c', ']'], target: toolAt(900) },
  { name: 'native j across folded output', keys: ['j'], target: { line: promptLine(900) + 6 + longOutput, text: 'Assistant:' } },
  { name: 'native k back to tool', keys: ['k'], target: toolAt(900) },
  { name: 'previous turn from tool', keys: ['Control+c', 'p'], target: turnAt(900) },
  { name: 'close parent (for previous tool)', keys: ['z', 'c'], target: turnAt(900, true) },
  { name: 'next turn from closed turn', keys: ['Control+c', 'n'], target: turnAt(901) },
  { name: 'previous tool in closed turn', keys: ['Control+c', '['], target: toolAt(900) },
];

interface OpenView { first: string; wsPayloadCodeUnits: number; head: number; since: number; truncated: boolean; chars: number; lines: number; folds: number }

// Runs in the warm tab. Opens with a trusted Agents-row click; do not reroute any /acp frame. Only inspect the
// real outbound open and the terminal replay marker, and watch Edwin's already-virtualized rows. The trace
// pairs those marks with Chrome's Paint and renderer-main RunTask, not just requestAnimationFrame callbacks.
async function probe(page: Page) {
  return page.evaluateHandle(({ sid, tailResult, tailResultLine }) => {
    const backend = () => window.__canvas.live.$agents?.backend;
    const reader = () => backend()?.transcript;
    const detail = document.querySelector('#mesh-detail')!;
    const rowSelector = `#mesh-list .mesh-row[data-id="${sid}"]`;
    const mark = (id: string, name: string) => performance.mark(`t20k:${id}:${name}`);
    function visible(view: HTMLElement, row: Element) {
      const a = row.getBoundingClientRect(), b = view.getBoundingClientRect();
      return a.width > 0 && a.height > 0 && a.bottom > Math.max(0, b.top) && a.top < Math.min(innerHeight, b.bottom)
        && a.right > Math.max(0, b.left) && a.left < Math.min(innerWidth, b.right);
    }
    function diagnostic() {
      const b = backend(), d = rendered(), summary = window.__canvas.SESS[sid];
      const rope: Rope | undefined = d?.r.buf.rope;
      return {
        sid, selected: window.__canvas.MESH.open, summaryHead: summary?.acp?.headSeq, summaryEpoch: summary?.createdAt,
        epoch: b?.epoch, seq: b?.seq, replayed: b?.replayed, changed: b?.changed.size, painting: d?.r.painting,
        point: d?.r.frame.point(), windowStart: d?.r.frame.sel.start, chars: rope?.length, lines: rope?.lineOf(rope.length),
        tail: rope?.slice(Math.max(0, rope.length - 320), rope.length),
        visibleTail: d && Array.from(d.view.querySelectorAll<HTMLElement>('.ln')).filter(row => visible(d.view, row))
          .slice(-8).map(row => [row.dataset.o, row.textContent?.trim()]),
      };
    }
    function wait<T>(sample: string, what: string, read: () => T | undefined, extra?: () => object) {
      return new Promise<T>((resolve, reject) => {
        let raf = 0;
        const check = () => {
          const value = read();
          if (value === undefined) return;
          mark(sample, what); clearTimeout(timeout); observer.disconnect(); cancelAnimationFrame(raf); resolve(value);
        };
        const observer = new MutationObserver(check);
        const timeout = setTimeout(() => {
          observer.disconnect(); cancelAnimationFrame(raf);
          reject(Error(`${sample}: no ${what}; ${JSON.stringify({ ...diagnostic(), ...extra?.() })}`));
        }, 15000);
        observer.observe(detail, { subtree: true, childList: true, characterData: true, attributes: true });
        // Point or replay status may change without replacing a DOM node. Check after the already
        // queued draw when that happens, and keep the observer for the normal DOM-before-paint path.
        const next = () => { raf = requestAnimationFrame(next); check(); };
        raf = requestAnimationFrame(next);
      });
    }
    const rendered = () => {
      const r = reader(), view: HTMLElement | null | undefined = r?.frame.sel?.view;
      if (view) return { r, view };
    };
    // Let the browser render before sending another key. Mark the fence, not a fictional
    // Paint event: a renderer is allowed to reuse/composite content without a main-thread Paint.
    const frameFence = (sample: string) => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => {
      mark(sample, 'frame-fence'); resolve();
    })));
    const current = window.Ed.E.buffers[0];
    type Rope = EdwinBuffer['rope'] & { lineOf(pos: number): number };
    const proto = Object.getPrototypeOf(current.rope) as Rope, flatten = proto.toString, slice = proto.slice;
    const flattened: [string, number][] = [];
    function onTranscript(rope: Rope) {
      return reader()?.buf.rope === rope || window.Ed.E.buffers.some(b => b.rope === rope && b.mode === 'wb-agent-transcript-mode');
    }
    proto.toString = function (this: Rope) {
      if (onTranscript(this)) flattened.push(['toString', this.length]);
      return flatten.call(this);
    };
    proto.slice = function (this: Rope, from?: number, to?: number) {
      const size = (to ?? this.length) - (from ?? 0);
      if (size > 65536 && size >= this.length && onTranscript(this)) flattened.push(['slice', size]);
      return slice.call(this, from ?? 0, to ?? this.length);
    };
    const send = WebSocket.prototype.send;
    let opened: Promise<Omit<OpenView, 'chars' | 'lines' | 'folds'>> | undefined;
    let moved: Promise<{ point: number; text: string; renderedRows: number }> | undefined;
    let unlisten: (() => void) | undefined;
    return {
      armOpen(sample: string) {
        let clicked = false, first = '', wsPayloadCodeUnits = 0, since = -1, head = -1, truncated = true;
        let frameCount = 0, hello: { head: number; epoch: number; from: number; status: string } | undefined;
        const transport = () => ({ clicked, first, frameCount, wsPayloadCodeUnits, since, hello, head, truncated });
        const click = (e: MouseEvent) => {
          if (!e.isTrusted || !(e.target instanceof Element) || !e.target.closest(rowSelector)) return;
          clicked = true; mark(sample, 'start'); unlisten?.();
        };
        document.addEventListener('click', click, true);
        unlisten = () => document.removeEventListener('click', click, true);
        WebSocket.prototype.send = function (this: WebSocket, data) {
          if (clicked && new URL(this.url).pathname.endsWith('/acp') && typeof data === 'string') {
            const open = JSON.parse(data) as Partial<Extract<AcpClientMsg, { t: 'open' }>>;
            if (open.t === 'open' && open.id === sid) {
              since = open.since ?? -1;
              mark(sample, 'request');
              this.addEventListener('message', function receive(e: MessageEvent<string>) {
                // Inspect the first reply and the replay fence, not every event in the journal again.
                wsPayloadCodeUnits += e.data.length;
                if (++frameCount === 1) {
                  const msg = JSON.parse(e.data) as AcpServerMsg;
                  if (msg.t === 'hello') hello = { head: msg.head, epoch: msg.info.createdAt, from: msg.from, status: msg.status };
                }
                if (/"t"\s*:\s*"replayed"/.test(e.data)) {
                  const replay = JSON.parse(e.data) as Extract<AcpServerMsg, { t: 'replayed' }>;
                  head = replay.head; truncated = replay.truncated;
                  mark(sample, 'replayed'); this.removeEventListener('message', receive, true);
                }
              }, true);
            }
          }
          send.call(this, data);
        };
        const firstView = wait(sample, 'first-dom', () => {
          if (!clicked) return;
          const d = rendered(); if (!d) return;
          for (const row of d.view.querySelectorAll('.ln')) {
            const text = row.textContent?.trim();
            if (text && /^(?:· agent started|· session ready|Prompt: T\d{4} inspect|T\d{4} result)/.test(text) && visible(d.view, row)) return first = text;
          }
        }, transport);
        const complete = wait(sample, 'full-dom', () => {
          if (head < 0 || !backend()?.replayed || backend().changed.size || reader()?.painting) return;
          const d = rendered(); if (!d) return;
          // Use the fixture's last result rather than the hub's presentation of an exit reason.
          // Check a real visible row at its physical rope offset, while point is following EOF.
          const { buf, frame } = d.r as { buf: EdwinBuffer; frame: EdwinFrame };
          if (frame.point() < buf.rope.length - 1) return;
          const row = d.view.querySelector(`.ln[data-o="${buf.rope.lineStart(tailResultLine)}"]`);
          if (row?.textContent?.trim() === tailResult && visible(d.view, row)) return { first, wsPayloadCodeUnits, head, since, truncated };
        }, transport);
        opened = Promise.all([firstView, complete]).then(([, data]) => data);
        void opened.catch(() => {}); // Playwright takes the result after delivering the input
      },
      async opened(sample: string): Promise<OpenView> {
        const data = await opened!;
        // Inspect the large fold catalog only after the observed rows have had a paint opportunity.
        await frameFence(sample);
        const buf: EdwinBuffer = reader().buf, rope = buf.rope as Rope;
        return { ...data, chars: rope.length, lines: rope.lineOf(rope.length), folds: window.Ed.getBufferFolds!(buf).length };
      },
      armMove(sample: string, key: string, target: Target) {
        let pressed = false, deliveredKey: string | undefined;
        const point = (reader()?.buf as EdwinBuffer).rope.lineStart(target.line);
        const keydown = (e: KeyboardEvent) => {
          if (!e.isTrusted || !(e.target instanceof Node) || !reader()?.frame.root.contains(e.target)) return;
          deliveredKey = e.key;
          if (e.key !== key) return;
          pressed = true; mark(sample, 'start'); unlisten?.();
        };
        document.addEventListener('keydown', keydown, true);
        unlisten = () => document.removeEventListener('keydown', keydown, true);
        moved = wait(sample, 'motion-dom', () => {
          if (!pressed) return;
          const d = rendered(); if (!d) return;
          const frame: EdwinFrame = d.r.frame;
          if (frame.point() !== point || !frame.root.contains(document.activeElement)) return;
          const row = d.view.querySelector(`.ln[data-o="${point}"]`), text = row?.textContent?.trim();
          if (!row || !text?.startsWith(target.text) || !!row.querySelector('.fold-ellipsis') !== !!target.folded || !visible(d.view, row)) return;
          return { point, text, renderedRows: d.view.querySelectorAll('.ln').length };
        }, () => ({ expectedPoint: point, target, key, deliveredKey, pressed }));
        void moved.catch(() => {});
      },
      async moved(sample: string) { const result = await moved!; await frameFence(sample); return result; },
      flattenCalls() { return flattened; },
      dispose() { unlisten?.(); WebSocket.prototype.send = send; proto.toString = flatten; proto.slice = slice; },
    };
  }, { sid, tailResult, tailResultLine });
}

type TraceEvent = { pid: number; tid: number; name: string; ts: number; dur?: number; ph: string };
const round = (ms: number) => Number(ms.toFixed(3));
const describe = (xs: number[]) => ({ ...stats(xs.map(round)), over16ms: xs.filter(ms => ms > 16).length });

async function sampleOpen(p: Page, sample: number, workload: ReturnType<typeof seed>, repeats: number) {
  await p.goto(ORIGIN + '/');
  await p.waitForFunction(([sid, control]) => window.__canvas?.BOOTED && window.__canvas.FR.online &&
    window.__canvas.SESS[sid]?.acp?.headSeq && window.__canvas.SESS[control]?.acp?.headSeq, [sid, controlSid]);
  await p.evaluate(() => window.__canvas.setView('agents'));
  await p.locator('#mesh-ended').check();
  await p.locator(`#mesh-list .mesh-row[data-id="${controlSid}"] .mesh-main`).click();
  await p.waitForFunction(control => {
    const c = window.__canvas, b = c.live.$agents?.backend;
    return c.MESH.open === control && b?.n.id === control && b.replayed && b.transcript && !b.changed.size;
  }, controlSid);
  const row = p.locator(`#mesh-list .mesh-row[data-id="${sid}"] .mesh-main`);
  await row.waitFor();
  await p.bringToFront();
  const browserProbe = await probe(p), trace: TraceEvent[] = [], cdp = await p.context().newCDPSession(p);
  const actions: { id: string; name: string }[] = [];
  let captured: OpenView;
  const open = `open-${sample}`;
  const phases = ['EventDispatch', 'FunctionCall', 'UpdateLayoutTree', 'Layout', 'PrePaint', 'Paint'] as const;
  const capture = new Set<string>(['RunTask', ...phases]);
  cdp.on('Tracing.dataCollected', ({ value }) => {
    for (const { name, pid, tid, ts, dur, ph } of value) {
      if (typeof name !== 'string' || !(name.startsWith('t20k:') || capture.has(name))) continue;
      if (typeof pid === 'number' && typeof tid === 'number' && typeof ts === 'number' && typeof ph === 'string') {
        trace.push({ name, pid, tid, ts, ph, dur: typeof dur === 'number' ? dur : undefined });
      }
    }
  });
  try {
    await cdp.send('Tracing.start', { categories: 'toplevel,devtools.timeline,disabled-by-default-devtools.timeline,blink.user_timing', transferMode: 'ReportEvents' });
    await browserProbe.evaluate((f, id) => f.armOpen(id), open);
    await row.click();
    const data = await browserProbe.evaluate((f, id) => f.opened(id), open);
    assert.equal(data.since, 0, 'not a cold reader attach');
    assert.equal(data.head, workload.events, 'journal head differs from the seed');
    assert.equal(data.truncated, false, 'hub truncated the synthetic replay');
    assert.equal(data.lines, lines, 'Edwin must contain exactly 20,000 physical lines (including its blank EOF row)');
    assert.equal(data.folds, turns * 2, 'every thought and tool starts natively closed');
    if (repeats) await p.locator('#mesh-detail .ag-reader .ed-input').focus();
    for (let loop = 0; loop < repeats; loop++) for (const [i, step] of motion.entries()) {
      const id = `key-${loop}-${i}`, keys = step.keys, last = keys.at(-1)!;
      for (const key of keys.slice(0, -1)) await p.keyboard.press(key);
      await browserProbe.evaluate((f, x) => f.armMove(x.id, x.key, x.target), { id, key: last, target: step.target });
      await p.keyboard.press(last);
      const view = await browserProbe.evaluate((f, id) => f.moved(id), id);
      assert.ok(view.renderedRows > 0 && view.renderedRows < 200, 'Edwin did not virtualize the transcript');
      actions.push({ id, name: step.name });
    }
    const completion = new Promise<void>(resolve => cdp.once('Tracing.tracingComplete', () => resolve()));
    await cdp.send('Tracing.end'); await completion;
    assert.deepEqual(await browserProbe.evaluate(f => f.flattenCalls()), [], 'opening/motion flattened Edwin transcript text');
    captured = data;
  } finally { await cdp.detach(); await browserProbe.evaluate(f => f.dispose()); await browserProbe.dispose(); }

  const marker = trace.find(e => e.name === `t20k:${open}:start`);
  assert.ok(marker, 'missing trusted click trace mark');
  const main = trace.filter(e => e.pid === marker.pid && e.tid === marker.tid).sort((a, b) => a.ts - b.ts);
  const marks = new Map(main.filter(e => e.name.startsWith('t20k:')).map(e => [e.name.slice(5), e.ts]));
  const paint = main.filter(e => e.name === 'Paint' && e.ph === 'X'), tasks = main.filter(e => e.name === 'RunTask' && e.ph === 'X');
  const at = (id: string, event: string) => { const t = marks.get(`${id}:${event}`); assert.ok(t !== undefined, `missing ${id}:${event}`); return t; };
  const after = (id: string, event: string) => {
    const t = at(id, event), fence = at(id, 'frame-fence'), p = paint.find(e => e.ts >= t && e.ts < fence);
    return p && p.ts + (p.dur ?? 0);
  };
  const firstPaint = after(open, 'first-dom'), fullPaint = after(open, 'full-dom');
  assert.ok(firstPaint !== undefined && fullPaint !== undefined, 'no renderer paint within the opening measurement');
  const elapsed = (a: number, b: number) => (b - a) / 1000;
  const cycle = (a: number, b: number) => {
    const overlaps = tasks.filter(e => e.ts < b && e.ts + e.dur! > a);
    assert.ok(overlaps.length, 'missing renderer-main RunTask intervals');
    return { max: Math.max(...overlaps.map(e => e.dur!)) / 1000, over16ms: overlaps.filter(e => e.dur! > 16000).length };
  };
  // Clip trace intervals to this input's own fence. Attribute overlapping intervals
  // of the same kind once; different kinds (e.g. JS inside input dispatch) can overlap.
  const occupied = (rows: TraceEvent[], from: number, to: number) => {
    let end = from, duration = 0;
    for (const e of rows) {
      if (e.ts >= to) break;
      const start = Math.max(end, e.ts), until = Math.min(e.ts + (e.dur ?? 0), to);
      if (until > start) { duration += until - start; end = until; }
    }
    return duration / 1000;
  };
  const timed = phases.map(phase => main.filter(e => e.name === phase && e.ph === 'X'));
  const start = at(open, 'start'), request = at(open, 'request'), replay = at(open, 'replayed');
  return { data: captured, requestToReplayMs: elapsed(request, replay), clickToReplayMs: elapsed(start, replay),
    clickToContentPaintMs: elapsed(start, firstPaint), clickToFullPaintMs: elapsed(start, fullPaint),
    firstPaintTasks: cycle(start, firstPaint), fullPaintTasks: cycle(start, fullPaint), keys: actions.map(({ id, name }) => {
      const from = at(id, 'start'), dom = at(id, 'motion-dom'), painted = after(id, 'motion-dom');
      const end = painted ?? dom;
      const profile = Object.fromEntries(phases.map((phase, i) => [phase, round(occupied(timed[i], from, end))]));
      return { name, finalKeyToVisibleDomMs: elapsed(from, dom), finalKeyToPaintMs: painted === undefined ? null : elapsed(from, painted),
        rendererOccupiedMs: round(occupied(tasks, from, end)), profile, tasks: cycle(from, end) };
    }) };
}

export async function measureTranscriptMovement(openSamples: number, motionSamples: number) {
  // Use the ordinary hub restore/attach path. The section has no dependency on another test's sessions.
  assert.ok(await hubCtl('stop'), 'private harness did not stop the hub');
  let workload: ReturnType<typeof seed>;
  try { workload = seed(); }
  finally { assert.ok(await hubCtl('start'), 'private harness did not restart the hub'); }
  try {
    const samples = [];
    for (let i = 0; i < openSamples; i++) {
      // A fresh tab eliminates client replay cursors, remembered fold choices and mounted reader reuse.
      // Board boot, assets, warm Agents list and click actionability are outside the measured interval.
      const p = await ctx.newPage(); watchErrors(p);
      try { samples.push(await sampleOpen(p, i, workload, i === openSamples - 1 ? motionSamples : 0)); }
      finally { await p.close(); }
    }
    const keys = samples.flatMap(s => s.keys);
    return { chromium: state.browser.version(), workload, viewport: '1500×950',
      open: {
        requestToReplayMs: describe(samples.map(s => s.requestToReplayMs)), clickToReplayMs: describe(samples.map(s => s.clickToReplayMs)),
        clickToContentPaintMs: describe(samples.map(s => s.clickToContentPaintMs)), clickToFullPaintMs: describe(samples.map(s => s.clickToFullPaintMs)),
        throughContentPaint: { maxTaskMs: describe(samples.map(s => s.firstPaintTasks.max)), tasksOver16ms: samples.reduce((n, s) => n + s.firstPaintTasks.over16ms, 0) },
        throughFullPaint: { maxTaskMs: describe(samples.map(s => s.fullPaintTasks.max)), tasksOver16ms: samples.reduce((n, s) => n + s.fullPaintTasks.over16ms, 0) },
      },
      keys: Object.fromEntries([...new Set(keys.map(k => k.name))].map(name => {
        const group = keys.filter(k => k.name === name), paints = group.flatMap(k => k.finalKeyToPaintMs === null ? [] : [k.finalKeyToPaintMs]);
        return [name, { finalKeyToVisibleDomMs: describe(group.map(k => k.finalKeyToVisibleDomMs)),
          finalKeyToPaintMs: paints.length ? describe(paints) : null, withoutRendererPaint: group.length - paints.length,
          maxTaskMs: describe(group.map(k => k.tasks.max)), tasksOver16ms: group.reduce((n, k) => n + k.tasks.over16ms, 0) }];
      })),
      samples,
    };
  } finally { await Promise.all([forgetFixtureSession(sid), forgetFixtureSession(controlSid)]); }
}
