import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Page } from 'playwright-core';
import { startBrain } from '../brain.mts';
import { H, ORIGIN, harnessCtl, newDaemonPage } from '../daemon.mts';
import { TMP, check, section } from '../shared.mts';

const missing = '0194a000-0000-7000-8000-000000008130';
const taskList = '/api/brain/tasks';

await section('Task links and frame Scheme navigate only to an exact Brain task', async () => {
  const token = randomBytes(32).toString('hex'), tokenFile = path.join(TMP, 'brain-task-links-token');
  const f = await startBrain(token, new URL(ORIGIN).hostname);
  let page: Page | undefined, notes: string | undefined, configured = false;
  try {
    fs.writeFileSync(tokenFile, token + '\n', { mode: 0o400, flag: 'wx' });
    configured = true;
    const on = await harnessCtl('brain ' + JSON.stringify({ url: f.url, tokenFile }));
    if (on?.event !== 'restarted' || on.what !== 'brain') throw new Error('harness did not enable brain');

    const title = 'Confirm the delivery';
    const { upcoming, now } = f;
    upcoming.title = now.title = title;
    upcoming.body = 'Confirm the morning delivery.';
    now.body = 'Confirm the evening delivery.';
    const dir = notes = fs.mkdtempSync(path.join(H.notesDir, 'task-links-'));
    const makeSource = (ext: 'md' | 'org', task: typeof upcoming) => {
      const file = `${path.basename(dir)}/links.${ext}`;
      const lines = [task.id, missing, task.id, task.number].map(id => ext === 'md'
        ? `[${title}](task:${id})` : `[[task:${id}][${title}]]`);
      fs.writeFileSync(path.join(H.notesDir, file), lines.join('\n'));
      return { file, lines };
    };
    const md = makeSource('md', upcoming), org = makeSource('org', now);

    const p = page = await newDaemonPage({ isolated: true });
    p.setDefaultTimeout(5000);
    const daemonBrain: string[] = [], popups: Page[] = [];
    p.on('popup', popup => popups.push(popup));
    p.on('websocket', ws => {
      if (!ws.url().endsWith('/edit')) return;
      ws.on('framesent', ({ payload }) => {
        const m = JSON.parse(String(payload));
        if (m.t === 'call' && typeof m.cmd === 'string' && m.cmd.startsWith('brain-')) daemonBrain.push(m.cmd);
      });
    });
    await p.goto(ORIGIN + '/');
    await p.bringToFront();
    await p.waitForFunction(() => window.__canvas?.BOOTED && window.__perf?.frame?.online, null, { timeout: 30000 });

    const open = async ({ file, lines }: typeof md, index: number) => {
      const point = lines.slice(0, index).reduce((n, line) => n + line.length + 1, 2);
      await p.evaluate(async ({ file, point }) => {
        await window.__canvas.openView('editor', { kind: 'file', path: file });
        const frame = window.Ed.E.frames.find(frame => frame.root.closest('#v-editor') && frame.buffer.id === file);
        if (!frame) throw new Error('The caller’s Edwin frame is not mounted');
        frame.focus(); frame.setPoint(point);
      }, { file, point });
    };
    const snapshot = () => p.evaluate(() => {
      const frame = window.Ed.E.frames.find(frame => frame.root.contains(document.activeElement));
      return { view: document.body.dataset.view, url: location.href, file: frame?.buffer.id,
        text: frame?.buffer.text, point: frame?.point(), nodes: Object.keys(window.__canvas.S.nodes).sort() };
    });
    const followMd = () => p.keyboard.press('Enter');
    const followOrg = async () => { await p.keyboard.press('Control+c'); await p.keyboard.press('Control+o'); };
    const scheme = async (id: string) => {
      const dispatched = await p.evaluate(id => {
        const frame = window.Ed.E.frames.find(frame => frame.root.closest('#v-editor') && frame.root.contains(document.activeElement));
        if (!frame) throw new Error('No focused Edwin caller');
        const L = window.L;
        return window.Ed.withFrame(frame, () => {
          L.resetOps(); return L.evalText(`(wb-open-view "tasks" '((kind . "brain") (id . ${JSON.stringify(id)})))`);
        });
      }, id);
      if (dispatched !== true) throw new Error('Scheme did not dispatch the Tasks target');
    };
    const detail = p.getByRole('dialog', { name: title, exact: true });
    const opened = async (label: string, task: typeof upcoming, action: () => Promise<void>) => {
      await action();
      await detail.waitFor();
      check(`${label} opens the exact Brain task despite duplicate titles`,
        await detail.locator('.tk-body').innerText() === task.body &&
        await p.locator(`#tk-brain .tk-card.on[data-task-id="${task.id}"]`).isVisible());
      await detail.getByRole('button', { name: 'Close', exact: true }).click();
    };
    const rejected = async (label: string, file: string, action: () => Promise<void>, unavailable = false) => {
      const before = await snapshot();
      const [reply] = await Promise.all([p.waitForResponse(r => {
        const url = new URL(r.url());
        return url.origin === ORIGIN && (url.pathname === taskList || url.pathname.startsWith(taskList + '/')) && r.request().method() === 'GET';
      }), action()]);
      await p.locator('#toast.show').getByText(unavailable ? /brain is unavailable/i : /no visible brain task|task.*not found/i).waitFor();
      const after = await snapshot();
      check(`${label} leaves the original text, point, and focus intact`,
        before.view === 'editor' && before.file === file && JSON.stringify(after) === JSON.stringify(before) &&
        (unavailable ? !reply.ok() : reply.status() < 500) && !(await p.locator('#v-tasks').isVisible()) && !(await detail.isVisible()), after);
    };

    for (const [label, source, task, action] of [
      ['Markdown RET', md, upcoming, followMd], ['Org C-c C-o', org, now, followOrg],
    ] as const) {
      await open(source, 0);
      await opened(label, task, action);
      await open(source, 1);
      await rejected(label + ' with an unknown ID', source.file, action);
      await open(source, 2);
      f.setAvailable(false);
      try { await rejected(label + ' while Brain is unavailable', source.file, action, true); }
      finally { f.setAvailable(true); }
    }

    await open(md, 3);
    const taskReads = () => f.log.filter(r => r.method === 'GET' && r.path.startsWith('/v1/tasks')).length;
    const beforeNumber = await snapshot(), reads = taskReads();
    await followMd();
    await p.locator('#v-editor .ed-echo').filter({ hasText: 'A task: link requires the full Brain task ID.' }).waitFor();
    check('A display task number is not an implicit lookup or a different destination',
      beforeNumber.file === md.file && JSON.stringify(await snapshot()) === JSON.stringify(beforeNumber) && taskReads() === reads);

    await opened('Frame Scheme', upcoming, () => scheme(upcoming.id));
    await open(md, 1);
    await rejected('Frame Scheme with an unknown ID', md.file, () => scheme(missing));
    check('Explicit task navigation never falls back to edwind or an external page, and writes no task',
      !daemonBrain.length && !popups.length && !f.writes.length, { daemonBrain, popups: popups.length, writes: f.writes });
  } finally {
    try { await page?.close(); }
    finally {
      try {
        if (configured) {
          const off = await harnessCtl('brain off');
          if (off?.event !== 'restarted' || off.what !== 'brain') throw new Error('harness did not disable brain');
        }
      } finally {
        await f.close();
        if (notes) fs.rmSync(notes, { recursive: true, force: true });
        fs.rmSync(tokenFile, { force: true });
      }
    }
  }
});
