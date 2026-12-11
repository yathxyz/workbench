import fs from 'node:fs';
import path from 'node:path';
import type { Page } from 'playwright-core';
import { H, dpage, settled } from '../daemon.mts';
import { artifactContent, check, section, until } from '../shared.mts';

function fixtureNotes() {
  const dir = fs.mkdtempSync(path.join(H.notesDir, 'scheme-targets-'));
  return {
    write(name: string, text: string) {
      fs.writeFileSync(path.join(dir, name), text);
      return { buf: `${path.basename(dir)}/${name}`, snap: text };
    },
    remove() { fs.rmSync(dir, { recursive: true, force: true }); },
  };
}

function fromFrame(p: Page, source: string) {
  return async (view: ViewName | 'artifact', target?: Record<string, string | number>) => {
    const alist = target && Object.entries(target).map(([k, v]) => `(${k} . ${JSON.stringify(v)})`).join(' ');
    const form = `(wb-open-view ${JSON.stringify(view)}${alist ? ` '(${alist})` : ''})`;
    const dispatched = await p.evaluate(({ source, form }) => {
      const C = window.__canvas, L = C.FR.L!, frame = C.live[source]?.frame;
      if (!frame || !('root' in frame)) throw new Error('The caller’s Edwin frame is not mounted');
      return window.Ed.withFrame(frame, () => {
        L.resetOps(); return L.ev(L.read(form));
      });
    }, { source, form });
    if (dispatched !== true) throw new Error('Scheme did not dispatch ' + form);
  };
}

await section('Frame-local Scheme opens every built-in view on its requested data', async () => {
  const p = await dpage(true, { isolated: true }); p.setDefaultTimeout(5000);
  const ids: string[] = [], observations: string[] = [];
  const notes = fixtureNotes();
  const noteName = 'Navigation reference', noteText = 'Mark the delivery route before noon.';
  const question = 'What is element number one?';
  const task = { id: '0194a000-0000-7000-8000-000000006551', number: '20261201-151207', revision: 1,
    title: 'Review the delivery schedule', body: 'Confirm the pickup window with the receiving team.', props: { state: 'next' }, tags: ['logistics'] };
  const report = async (id: string, text?: string) => {
    const r = await fetch(H.api + '/v1/events', {
      method: 'POST', headers: { Authorization: 'Bearer ' + fs.readFileSync(H.apiTokenFiles.near, 'utf8').trim(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ harness: 'pi', payload: { session_id: id, cwd: '/srv/deliveries', ...(text ? { kind: 'prompt', text } : { kind: 'end' }) } }),
    });
    if (r.status !== 204) throw new Error(`Could not report fixture observation ${id}: HTTP ${r.status}`);
  };
  try {
    await p.emulateMedia({ reducedMotion: 'reduce' });
    await p.waitForFunction(() => window.__perf?.frame?.online);
    await p.route('**/api/cards', r => r.fulfill({ json: { root: 'fixtures', cards: [
      { id: 'scheme-review-river', kind: 'type', file: 'fixtures/geography.md', deck: 'geography', front: 'Which river flows through Paris?', back: 'Seine' },
      { id: 'scheme-review-element', kind: 'type', file: 'fixtures/chemistry.md', deck: 'chemistry', front: question, back: 'Hydrogen' },
    ] } }));
    await p.route('**/api/reviews', r => r.fulfill({ json: { reviews: [] } }));
    await p.route('**/api/brain/tasks?*', r => r.fulfill({ json: { tasks: [task] } }));
    await p.route('**/api/brain/changes', r => r.fulfill({ status: 204 }));
    const files = {
      source: notes.write('caller.md', 'Evaluate in this frame.'),
      other: notes.write('hours.md', 'Receiving hours'),
      note: notes.write('route.md', noteText),
    };
    const fixture = await p.evaluate(({ noteName, files }) => {
      const C = window.__canvas;
      const source = C.addNode({ kind: 'buffer', name: 'Scheme target caller', ...files.source, x: 4000, y: 1200, w: 400, h: 270, in: null });
      const outer = C.addNode({ kind: 'frame', mode: 'free', name: 'scheme-fixture-collection', x: 6500, y: 1200, w: 1080, h: 650, in: null });
      const inner = C.addNode({ kind: 'frame', mode: 'free', name: 'references', x: 6550, y: 1250, w: 980, h: 560, in: outer.id });
      const other = C.addNode({ kind: 'buffer', name: 'A different reference', ...files.other, x: 6600, y: 1330, w: 350, h: 220, in: inner.id });
      const note = C.addNode({ kind: 'buffer', name: noteName, ...files.note, x: 7000, y: 1330, w: 420, h: 280, in: inner.id });
      C.jumpNode(source);
      return { source: source.id, outer: outer.id, inner: inner.id, other: other.id, note: note.id };
    }, { noteName, files });
    ids.push(...Object.values(fixture));
    await p.waitForFunction(id => !!window.__canvas.live[id]?.frame, fixture.source);
    const open = fromFrame(p, fixture.source), note = { kind: 'node', id: fixture.note };

    await open('ranger', { kind: 'address', addr: 'board:/scheme-fixture-collection/references', select: note.id });
    const selectedEntry = p.locator(`#rg-cur .rg-row.on[data-key="${note.id}"] .nm`);
    await selectedEntry.waitFor();
    check('Scheme Navigator selects the requested page inside the nested folder', await selectedEntry.innerText() === noteName &&
      await p.locator(`#rg-cur .rg-row[data-key="${fixture.other}"]`).isVisible());

    await open('graph', note);
    const graphCard = p.locator('#g-card');
    await graphCard.waitFor();
    check('Scheme Graph opens the requested page’s graph card and preview', await graphCard.locator('.gc-head b').innerText() === noteName &&
      (await graphCard.locator('pre').innerText()).includes(noteText));

    const at = async (selector: string, pos: number) => {
      await p.waitForFunction(({ selector, pos }) => window.Ed.E.frames.some(f => f.root.closest(selector) && f.point() === pos), { selector, pos });
      const line = p.locator(`${selector} .edwin-frame .ln`).filter({ hasText: noteText });
      return await until(() => line.isVisible(), 2500);
    };
    await open('editor', { kind: 'page', id: note.id, pos: 9 });
    check('Scheme Editor displays the requested page at its text position', await at('#ed-host', 9));

    await open('editor-layout', { kind: 'page', id: note.id, pos: 15 });
    const layout = p.locator('#v-editor-layout');
    check('Scheme Editor layout selects a tab for the page and positions its own editor',
      await at('#v-editor-layout [role="tabpanel"]:not([hidden])', 15) &&
      await layout.getByRole('tab', { name: noteName, exact: true, selected: true }).isVisible());

    await open('outline');
    const group = p.locator(`#ol-list details[data-k="${fixture.inner}"]`);
    const entry = group.locator('button.ol-name').filter({ hasText: noteName });
    // A refresh replaces the button element, not the current board entry. Match
    // its identity, focus and current mark in one DOM query, not on a stale handle.
    const focusedEntry = entry.and(p.locator(':focus[aria-current="true"]'));
    for (const repeated of [false, true]) {
      await group.locator('summary').click();
      await entry.waitFor({ state: 'hidden' });
      await open('outline', note);
      await entry.waitFor();
      check(repeated ? 'Repeating the Outline target reopens its reclosed group' : 'Scheme Outline reveals and focuses a page inside a closed nested group',
        await focusedEntry.isVisible());
      if (!repeated) {
        const other = group.getByRole('button', { name: /A different reference/ });
        await other.waitFor();
        await p.evaluate(id => window.__canvas.removeNode(id), fixture.other);
        await other.waitFor({ state: 'detached' });
        check('Refreshing Outline after an unrelated removal keeps the requested entry current and focused',
          await focusedEntry.isVisible());
      }
    }

    const deck = { kind: 'deck', id: 'chemistry' }, answer = p.locator('#rv-typein');
    await open('review', deck);
    await p.locator('#rv-face').getByText(question, { exact: true }).waitFor();
    check('Scheme Review opens the requested deck rather than the first indexed card',
      await p.locator('#rv-deck').inputValue() === deck.id && await p.locator('#rv-due').innerText() === '1');
    await answer.fill('Hydrogen');
    await open('review', deck);
    await answer.press('Enter');
    await p.locator('#rv-diff').waitFor();
    check('Reopening the same Review deck preserves the typed answer for grading',
      (await p.locator('#rv-diff').innerText()).includes('✓ exact'));

    await open('tasks', { kind: 'brain', id: task.id });
    const detail = p.getByRole('dialog', { name: task.title, exact: true });
    await detail.waitFor();
    check('Scheme Tasks opens the requested Brain task’s detail', await detail.getByText(task.body, { exact: true }).isVisible() &&
      await p.locator(`#tk-brain .tk-card.on[data-task-id="${task.id}"]`).count() === 1);
    await detail.getByRole('button', { name: 'Close', exact: true }).click();

    for (const [suffix, text] of [['pickup', 'Check the pickup window'], ['packing', 'Verify the packing list']]) {
      const session = 'scheme-target-6551-' + suffix;
      await report(session, text); observations.push(session);
      const id = await until(() => p.evaluate(session => Object.values<ObservedSession>(window.__canvas.OBS).find(o => o.sessionId === session)?.id, session), 5000);
      if (!id) throw new Error('Observation did not reach Agents: ' + session);
      await open('agents', { kind: 'observed', id });
      check('Scheme Agents opens the ' + suffix + ' observation with its reported prompt',
        await p.locator('#mesh-list .mesh-row.on').getAttribute('data-id') === id &&
        await p.locator('#mesh-detail .mesh-info').getByText(text, { exact: true }).isVisible());
    }

    await open('canvas', { kind: 'page', id: note.id, pos: 20 });
    const canvasNote = `#viewport .node.active[data-id="${note.id}"]`;
    check('Scheme Canvas brings the requested page and caret into view', await at(canvasNote, 20) &&
      await p.locator(canvasNote).evaluate(e => {
        const box = e.getBoundingClientRect(), viewport = e.closest('#viewport')!.getBoundingClientRect();
        return e.contains(document.activeElement) && box.left >= viewport.left && box.top >= viewport.top &&
          box.right <= viewport.right && box.bottom <= viewport.bottom;
      }));
  } finally {
    try {
      await p.evaluate(ids => { for (const id of ids.reverse()) window.__canvas.removeNode(id); }, ids);
      await settled(p);
    } finally {
      await p.close();
      notes.remove();
      await Promise.all(observations.map(id => report(id)));
    }
  }
});

await section('An artifact view opened by Scheme still awaits host permission', async () => {
  const p = await dpage(true, { isolated: true }); p.setDefaultTimeout(5000);
  const ids: string[] = [];
  const notes = fixtureNotes();
  const html = `<button id="write">Save fixture receipt</button><output id="result">Ready</output>
<script>
document.querySelector('#write').onclick = async () => {
  const result = document.querySelector('#result');
  result.textContent = 'Waiting for permission';
  try {
    await (await wb.use('db')).doc('fixtures/receipt').set({ saved: true });
    result.textContent = 'Saved';
  } catch (e) { result.textContent = 'Blocked: ' + e.code; }
};
</script>`;
  try {
    await p.emulateMedia({ reducedMotion: 'reduce' });
    await p.waitForFunction(() => window.__perf?.frame?.online);
    const source = await p.evaluate(file => window.__canvas.addNode({ kind: 'buffer', name: 'Scheme artifact caller',
      x: 4000, y: 1200, w: 400, h: 270, in: null, ...file }).id, notes.write('caller.md', 'Open the receipt from this frame.'));
    ids.push(source);
    const id = await p.evaluate(async ({ source, html }) => {
      const C = window.__canvas;
      const artifact = await C.newArtifact('Scheme receipt fixture', html, { db: {} });
      C.jumpNode(C.S.nodes[source]);
      return artifact.id;
    }, { source, html });
    ids.push(id);
    await p.waitForFunction(id => !!window.__canvas.live[id]?.frame, source);
    await fromFrame(p, source)('artifact', { kind: 'artifact', id });
    const iframe = `.artifact-view[data-artifact="${id}"] iframe`;
    const artifact = artifactContent(p.locator(iframe)), result = artifact.locator('#result');
    await result.waitFor();
    const authority = await result.evaluate(async () => {
      let parentBlocked = false;
      try { void parent.document; } catch (e) { parentBlocked = e instanceof DOMException && e.name === 'SecurityError'; }
      return { origin: self.origin, parentBlocked, db: await (await wb.use('permissions')).state('db') };
    });
    check('Scheme opens the published artifact in an isolated frame with DB still ungranted',
      authority.origin === 'null' && authority.parentBlocked && authority.db === 'prompt' &&
      !(await artifact.owner().getAttribute('sandbox'))?.includes('allow-same-origin'), authority);

    let writes = 0;
    p.on('request', r => { if (r.method() === 'PUT' && new URL(r.url()).pathname === '/api/db/' + id) writes++; });
    const review = p.locator('#grant-review'), consent = p.locator('#grant');
    await artifact.getByRole('button', { name: 'Save fixture receipt' }).click();
    await p.locator('#grant-review:enabled').waitFor();
    check('The artifact write waits for review in the host toolbar without opening a dialog',
      await consent.isHidden() && await result.innerText() === 'Waiting for permission' && writes === 0);
    await review.click();
    await p.locator('#grant:modal').waitFor();
    check('Even with consent open, the write waits for the host’s decision',
      await p.locator('#grant-id').innerText() === id && /document store/.test(await p.locator('#grant-action').innerText()) &&
      await result.innerText() === 'Waiting for permission' && writes === 0);
    await p.locator('#grant-deny').click();
    await artifact.getByText('Blocked: not_granted', { exact: true }).waitFor();
    check('After host denial the full-size artifact reports the refusal and sends no DB write',
      await consent.isHidden() && await result.evaluate(async () => (await wb.use('permissions')).state('db')) === 'denied' && writes === 0);
  } finally {
    try {
      await p.evaluate(ids => { for (const id of ids.reverse()) window.__canvas.removeNode(id); }, ids);
      await settled(p);
    } finally { await p.close(); notes.remove(); }
  }
});
