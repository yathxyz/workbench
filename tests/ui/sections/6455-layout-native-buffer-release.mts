import fs from 'node:fs';
import path from 'node:path';
import { H, newDaemonPage, ORIGIN, settled } from '../daemon.mts';
import { check, section, until } from '../shared.mts';

const layout = '#v-editor-layout';
const text = `${layout} .layout-text.edwin-frame`;

for (const mode of ['destroy', 'delete-inner', 'drain'] as const) {
  await section(`Native Edwin switch releases the unleased file replica: ${mode}`, async () => {
    const p = await newDaemonPage({ isolated: true });
    p.setDefaultTimeout(5000);
    const dir = fs.mkdtempSync(path.join(H.notesDir, 'layout-native-release-'));
    const a = `${path.basename(dir)}/first.md`, b = `${path.basename(dir)}/second.md`;
    const sent: { t: string; buf: string }[] = [];
    let sendEdit: (() => void) | undefined;
    const closeCount = () => sent.filter(m => m.t === 'close').length;
    try {
      fs.writeFileSync(path.join(H.notesDir, a), 'First file\n');
      fs.writeFileSync(path.join(H.notesDir, b), 'Second file\n');
      await p.routeWebSocket(/\/edit$/, ws => {
        const daemon = ws.connectToServer();
        ws.onMessage(wire => {
          const m = JSON.parse(String(wire));
          if (m.buf === b) {
            sent.push(m);
            if (mode === 'drain' && m.t === 'edit') { sendEdit = () => daemon.send(wire); return; }
          }
          daemon.send(wire);
        });
      });
      await p.goto(ORIGIN + '/');
      await p.waitForFunction(() => window.__canvas?.BOOTED && window.__perf?.frame?.online);
      await settled(p);
      if (mode === 'destroy') {
        // Make closing the target group a real layout operation, not a bulk teardown.
        await p.evaluate(() => window.__canvas.openView('editor-layout', { kind: 'scratch', id: 'keep-group' }));
        await p.locator(layout).getByRole('button', { name: 'Split right', exact: true }).click();
        await p.locator(layout).getByRole('button', { name: 'Other group', exact: true }).click();
      }
      await p.evaluate(a => window.__canvas.openView('editor-layout', { kind: 'file', path: a }), a);
      await p.locator(text).getByText('First file', { exact: true }).waitFor();
      await p.evaluate(async ({ a, b, text, mode }) => {
        const { Ed, L } = window;
        const f = Ed.E.frames.find(frame => frame.root.matches(text) && frame.buffer.id === a)!;
        const r = await Ed.sync.call({ cmd: 'visit-id', args: [b], ctx: {} });
        if (r.error || r.value?.buf !== b) throw new Error('Second file did not resolve: ' + JSON.stringify(r));
        const second = await Ed.sync.open(b);
        if (!second.shared || second.text !== 'Second file\n') throw new Error('Second file replica did not open');
        f.focus();
        if (mode !== 'drain') L.call('split-window-right', []);
        L.call('switch-to-buffer', [second]);
        if (f.buffer !== second) throw new Error('Native switch did not select the second file');
        if (mode !== 'drain') {
          const first = Ed.leaves(f.wroot).find(w => w.buffer.id === a);
          if (!first) throw new Error('Native split did not preserve the first file');
          Ed.selectWindow(first);
        }
        Ed.scheduleRender();
      }, { a, b, text, mode });
      await p.locator(text).getByText('Second file', { exact: true }).waitFor();
      if (mode === 'destroy') {
        await p.locator(layout).getByRole('button', { name: 'Close group', exact: true }).click();
        check('Destroying the group destroys its first file frame', !await p.evaluate(a =>
          window.Ed.E.frames.some(f => window.Ed.leaves(f.wroot).some(w => w.buffer.id === a)), a));
      } else if (mode === 'delete-inner') {
        await p.evaluate(({ a, text }) => {
          const f = window.Ed.E.frames.find(frame => frame.root.matches(text) && frame.buffer.id === a)!;
          window.L.call('delete-other-windows', []);
          if (window.Ed.leaves(f.wroot).length !== 1 || f.buffer.id !== a) throw new Error('Native inner window deletion did not leave the first file selected');
          window.Ed.scheduleRender();
        }, { a, text });
      } else {
        await p.locator(layout).getByRole('tab', { name: b, selected: true }).waitFor();
        await p.evaluate(b => window.Ed.applyOps(window.Ed.sync.buffers.get(b)!, [[0, '', 'Pending edit\n']], 'local'), b);
        if (!await until(() => sendEdit, 2500)) throw new Error('No pending edit reached the socket');
        await p.evaluate(a => {
          window.L.call('switch-to-buffer', [window.Ed.sync.buffers.get(a)!]);
          window.Ed.scheduleRender();
        }, a);
        await p.locator(layout).getByRole('tab', { name: a, selected: true }).waitFor();
        check('Switching away retains an unacknowledged file edit', closeCount() === 0 && await p.evaluate(b => {
          const replica = window.Ed.sync.buffers.get(b);
          return !!replica?.inflight && replica.text === 'Pending edit\nSecond file\n' &&
            !window.Ed.E.frames.some(f => window.Ed.leaves(f.wroot).some(w => w.buffer === replica));
        }, b), sent);
        sendEdit!();
      }
      check('The vacated second file replica unsubscribes exactly once', await until(async () =>
        closeCount() === 1 && await p.evaluate(b => !window.Ed.sync.buffers.has(b), b), 2500), sent);
      if (mode !== 'destroy') check('The first file remains open in the same frame', await p.evaluate(({ a, text }) =>
        window.Ed.E.frames.some(f => f.root.matches(text) && f.buffer === window.Ed.sync.buffers.get(a)), { a, text }));
    } finally { await p.close(); fs.rmSync(dir, { recursive: true, force: true }); }
  });
}
