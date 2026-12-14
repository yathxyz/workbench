import fs from 'node:fs';
import path from 'node:path';
import { artifactContent, artifactFrame, check, section, until } from '../shared.mts';
import { api, boardFile, dpage, H, settled } from '../daemon.mts';

// fix 6 and M5-W3 (N12-N15, N33): artifacts in server mode. wb-web keeps the versions and the db; the page runs the
// head in an opaque-origin srcdoc frame with the bridge, as block cards do.
await section('N12-N15, N33', async () => {
  const P = await dpage(true, { isolated: true });
  const decideGrant = async (choice: 'allow' | 'deny') => { await P.click('#grant-review'); await P.click('#grant-' + choice); };
  let root: string | null = null;
  try {
    const id: string = root = await P.evaluate(async () => (await window.__canvas.newArtifact('n12')).id);
    const outer = P.locator(`.node[data-id="${id}"] .art-frame`);
    const frameOf = () => artifactFrame(outer);
    const live = await until(() => P.evaluate((id: string) => {
      const C = window.__canvas, L = C.live[id], f = (L?.frame as HTMLIFrameElement | undefined)?.contentDocument?.querySelector('iframe.art-content');
      return L?.hello && f ? { srcdoc: f.hasAttribute('srcdoc'), src: f.getAttribute('src'), sandbox: f.getAttribute('sandbox'), notice: L.notice.hidden, head: C.S.nodes[id].head } : null;
    }, id), 10000);
    const srv = await (await api('/api/artifact/' + id)).json();
    const disk = await until(() => { const d = boardFile()?.nodes?.[id] as ArtifactNode | undefined; return d?.head ? d : undefined; }, 8000);   // the save waits out its debounce
    check('N12: a new artifact is published to wb-web and runs its head in a srcdoc frame; the board keeps the head, not the page',
      !!live && live.srcdoc && live.src === null && live.notice && !!live.head && srv.meta?.head === live.head && srv.content?.kind === 'page' && srv.url === null && !!disk && disk.head === live.head && disk.html === undefined, JSON.stringify({ live, head: srv.meta?.head, disk: disk && { head: disk.head, html: !!disk.html } }));
    const fr = await frameOf();
    const origin = await fr!.evaluate(() => self.origin);
    const written = P.waitForResponse(r => r.request().method() === 'PUT' && new URL(r.url()).pathname === '/api/db/' + id && r.ok());
    await fr!.locator('#count').press('Enter'); await decideGrant('allow');
    await fr!.waitForFunction(() => document.querySelector('#out')?.textContent?.includes('count = 1'));
    await written;
    check('N33: the artifact frame\'s origin is null, it has no allow-same-origin, and the bridge answers (db)', origin === 'null' && !/allow-same-origin/.test(live?.sandbox || '') && (await fr!.textContent('#out'))!.includes('count = 1'), JSON.stringify({ origin, sandbox: live?.sandbox, out: await fr!.textContent('#out') }));
    // N13: artifact.publish from inside the page makes a version on the server and the frame reloads; a stale writer gets 409.
    fr!.evaluate(() => { wb.use('artifact').then(a => a.publish('<title>Hi2</title><p id=v2>second</p>')).catch(() => {}); }).catch(() => {});
    await decideGrant('allow');
    const v2 = await until(async () => { const f = await frameOf(); return f && await f.$('#v2').catch(() => null) ? f : null; }, 8000);
    const s2 = await (await api('/api/artifact/' + id)).json();
    const stale = await api('/api/artifact/' + id, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ html: 'x', ifMatch: srv.meta.head }) });
    const sj = await stale.json();
    check('N13: artifact.publish makes a second version on wb-web and the frame reloads with it; a PUT naming the old head is 409 with the current head',
      !!v2 && s2.meta.versions.length === 2 && s2.content.html.includes('second') && await P.evaluate((id: string) => window.__canvas.S.nodes[id].head, id) === s2.meta.head && stale.status === 409 && sj.error?.code === 'conflict' && sj.error?.head === s2.meta.head, JSON.stringify({ v2: !!v2, versions: s2.meta?.versions?.length, status: stale.status, sj }));
    // N14: the db is on wb-web (N33's count): a node whose board copy lost it takes it back.
    const db = await (await api('/api/db/' + id)).json();
    const restored = await P.evaluate(async (id: string) => { const C = window.__canvas, n = C.S.nodes[id]; n.db = { docs: {} }; C.dbLoad(n); for (let i = 0; i < 50 && !n.db.docs['data/counter']; i++) await new Promise(r => setTimeout(r, 100)); return n.db.docs['data/counter'] || null; }, id);
    check('N14: the db is kept by wb-web (GET /api/db), and a node without it takes it back from there', db.docs?.['data/counter']?.n === 1 && restored?.n === 1, JSON.stringify({ db, restored }));
    // N15: another writer (another tab, wb) publishes; reloading the card shows that head and its versions.
    const other = await api('/api/artifact/' + id, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ html: '<p id=v3>third</p>', ifMatch: s2.meta.head }) });
    const oj = await other.json();
    await P.evaluate((id: string) => { const C = window.__canvas; C.artMount(C.S.nodes[id], C.live[id]); }, id);
    const v3 = await until(async () => { const f = await frameOf(); return f && await f.$('#v3').catch(() => null) ? true : null; }, 8000);
    const node = await P.evaluate((id: string) => { const n = window.__canvas.S.nodes[id]; return { head: n.head, versions: n.versions.length }; }, id);
    check('N15: a version published elsewhere is what a reload of the card runs, and the node takes its head and versions', other.status === 200 && !!v3 && node.head === oj.version && node.versions === 3, JSON.stringify({ status: other.status, v3, node, version: oj.version }));
    // A files publish with its own script and new capabilities (a capabilities change made elsewhere reaches the node).
    const files = await api('/api/artifact/' + id, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ files: { 'index.html': '<p id=v4>four</p><script src="./app.js"></script>', 'app.js': "document.getElementById('v4').dataset.ran = '1';" }, capabilities: { db: {}, downloads: {} }, ifMatch: oj.version }) });
    await P.evaluate((id: string) => { const C = window.__canvas; C.artMount(C.S.nodes[id], C.live[id]); }, id);
    const ran = await until(async () => { const f = await frameOf(); return f && await f.evaluate(() => document.getElementById('v4')?.dataset.ran).catch(() => null); }, 8000);
    const caps = await P.evaluate((id: string) => Object.keys(window.__canvas.S.nodes[id].capabilities).sort().join(), id);
    check('N15: a files artifact runs its own script (inlined: there is no origin to serve it from), and capabilities published elsewhere reach the node', files.status === 200 && ran === '1' && caps === 'db,downloads', JSON.stringify({ status: files.status, ran, caps }));
    await P.locator(`.node[data-id="${id}"] button[title="Open as view"]`).click();
    const pane = (id: string) => `.artifact-view[data-artifact="${id}"]`;
    const viewFrame = async (id: string, marker: string) => {
      const outer = P.locator(`${pane(id)} iframe`);
      await artifactContent(outer).locator(marker).waitFor({ state: 'attached' });
      return artifactFrame(outer);
    };
    const fv = await viewFrame(id, '#v4[data-ran="1"]');
    const isolated = await fv.evaluate(async () => {
      let blocked = false; try { void parent.document.title; } catch (e) { blocked = e instanceof DOMException && e.name === 'SecurityError'; }
      return { origin: self.origin, blocked, ran: document.querySelector<HTMLElement>('#v4')!.dataset.ran, open: await wb.use('open') };
    });
    check('Open as view runs the files page full-size in its own opaque sandbox, without undeclared open',
      isolated.origin === 'null' && isolated.blocked && isolated.ran === '1' && isolated.open === null &&
      await P.locator(pane(id)).isVisible() && await fv.frameElement().then(e => e.evaluate(f =>
        f instanceof HTMLIFrameElement && f.clientWidth === f.parentElement!.clientWidth && f.clientHeight === f.parentElement!.clientHeight)), JSON.stringify(isolated));

    // Both bridges start their ids at c1. Unsubscribing a card must not remove the view's listener.
    const card = (await frameOf())!;
    const dbPermission = card.evaluate(async () => (await wb.use('permissions')).request('db'));
    await decideGrant('allow'); await dbPermission;
    const stop = await card.evaluateHandle(async () => (await wb.use('db')).doc('watch/card').onSnapshot(() => {}));
    await card.evaluate(async () => (await wb.use('db')).doc('watch/card').get());
    await fv.evaluate(async () => {
      const db = await wb.use('db'); db.doc('watch/view').onSnapshot((snap: { data(): { v: number } | undefined }) => { document.body.dataset.seen = String(snap.data()?.v); });
      await db.doc('watch/view').get();   // the subscription has reached the host
    });
    await stop.evaluate((unsubscribe: () => void) => unsubscribe()); await stop.dispose();
    await card.evaluate(async () => (await wb.use('db')).doc('watch/card').get());   // the unsubscribe reached the host too
    const seen = await fv.evaluate(async () => { await (await wb.use('db')).doc('watch/view').set({ v: 42 }); return document.body.dataset.seen; });
    check('A card cannot cancel another presentation’s subscription with the same call id', seen === '42', seen);

    const publish = (name: string, html: string, capabilities: Record<string, object>) => P.evaluate(async args => {
      const C = window.__canvas; await C.AGENT_TOOLS.find((t: AgentTool) => t.name === 'publish_artifact').run({ ...args, asView: true });
      return Object.values<ArtifactNode>(C.S.nodes).find(n => n.kind === 'artifact' && n.name === args.name)!.id;
    }, { name, html, capabilities });
    const agent = await publish('view-cap', '<p id="first">first</p>', { open: {} });
    try {
      let av = await viewFrame(agent, '#first');
      await P.locator('#view-name').focus();
      const managed = await av.evaluate(async () => (await wb.use('permissions')).manage().catch(() => false));
      check('An artifact cannot open the host permission manager', managed === false && await P.locator('#palette').isHidden());
      await P.locator('#view-name').focus();
      const denied = av.evaluate(async () => {
        try { await (await wb.use('open'))('graph'); return 'opened'; } catch (e) { return e.code; }
      });
      await P.locator('#grant-review:enabled').waitFor();
      check('A pending artifact request leaves host focus in place and does not open a dialog',
        await P.locator('#grant').isHidden() && await P.locator('#view-name').evaluate(b => b === document.activeElement));
      await P.click('#grant-review');
      check('The host opens a modal on Deny naming the artifact id and revision', await P.locator('#grant-deny').evaluate(b =>
        b === document.activeElement && !!b.closest('dialog:modal')) && (await P.textContent('#grant-text'))!.includes(agent));
      await P.keyboard.press('Escape');
      check('Dismissing consent settles the request as denied', await denied === 'not_granted');
      check('An agent-created artifact view cannot navigate after denial',
        await P.evaluate(id => document.body.dataset.view === `artifact:${id}`, agent));

      // Replacing the declarations with an empty set makes open unavailable in both presentations.
      await publish('view-cap', '<p id="second">second</p>', {});
      av = await viewFrame(agent, '#second');
      check('Publishing no capabilities removes open', await av.evaluate(async () => await wb.use('open') === null &&
        await (await wb.use('permissions')).state('open') === 'denied'));
      await publish('view-cap', '<p id="third">third</p>', { open: {} });
      av = await viewFrame(agent, '#third');
      await av.locator('#third').click();
      await P.keyboard.press('Control+Space'); await P.locator('#which-key').waitFor();
      check('Leader handoff from the active artifact view blurs only its frame', await P.evaluate(() => document.activeElement?.tagName !== 'IFRAME'));
      await av.locator('#third').click();
      check('Returning focus to the sandbox does not dismiss the host leader menu', await P.locator('#which-key').isVisible());
      await P.keyboard.press('Control+Space');
      await av.evaluate(async () => (await wb.use('permissions')).state('open')); // wait out preceding messages on this port
      check('Handoff while the menu is open does not blur the iframe a second time', await P.evaluate(() => document.activeElement?.tagName === 'IFRAME'));
      await P.locator('#view-name').focus(); await P.keyboard.press('Escape');
      const allowed = av.evaluate(async id => { await (await wb.use('open'))('artifact', { kind: 'artifact', id }); }, id);
      await decideGrant('allow'); await allowed;
      check('An open grant is shared with the card but cannot directly start an artifact view',
        await P.evaluate(agent => document.body.dataset.view === `artifact:${agent}`, agent) &&
        await P.locator('#navigation-review').isEnabled());
      await P.click('#navigation-review'); await P.click('#navigation-open');
      check('Explicit host confirmation delivers the target and preserves the shared grant',
        await P.evaluate(id => document.body.dataset.view === `artifact:${id}`, id) &&
        await artifactContent(P.locator(`.node[data-id="${agent}"] iframe`)).locator('#third').evaluate(async () => await (await wb.use('permissions')).state('open') === 'granted'));
      const hidden = await av.evaluate(async () => { try { await (await wb.use('open'))('graph'); return 'accepted'; } catch (e) { return e.code; } });
      check('An open grant does not authorize requests from a hidden view', hidden === 'not_granted' &&
        await P.evaluate(id => document.body.dataset.view === `artifact:${id}`, id));
      await P.evaluate(id => window.__canvas.openView('artifact', { kind: 'artifact', id }), agent);
      await P.locator('#view-name').focus();
      await av.evaluate(async () => (await wb.use('open'))('graph'));
      check('A visible unfocused pane can use granted navigation', await P.locator('#v-graph').isVisible());

      const sampleFile = path.join(H.notesDir, 'bridge-navigation.txt');
      fs.writeFileSync(sampleFile, 'preview test');
      try {
        await P.clock.install();
        const requests: [string, Record<string, string>][] = [
          ['editor', { kind: 'file', path: sampleFile }], ['editor', { kind: 'file', path: sampleFile + '.missing' }],
          ['editor', { kind: 'page', id: 'preview-page' }], ['agents', { kind: 'session', sid: 'preview-session' }],
          ['canvas', { kind: 'node', id }],
        ];
        for (const [view, target] of requests) {
          await P.evaluate(id => window.__canvas.openView('artifact', { kind: 'artifact', id }), agent);
          const reply = await av.evaluate(async ([view, target]) => {
            try { return await (await wb.use('open'))(view, target); } catch (e) { return e.code; }
          }, [view, target]);
          const review = P.locator('#navigation-review');
          const stayed = await P.evaluate(id => document.body.dataset.view === `artifact:${id}`, agent);
          check(`Artifact ${view}/${target.kind} returns only a receipt and does not enter the destination`, reply === null && stayed && await review.isEnabled());
          await review.click();
          check(`The owner sees the requested ${target.kind} before authorizing its effects`, (await P.locator('#navigation-target').innerText()).includes(String(target.path || target.sid || target.id)));
          if (view === 'canvas') { await P.click('#navigation-open'); check('Explicit host confirmation opens the canvas target', await P.evaluate(() => document.body.dataset.view === 'canvas')); }
          else { await P.keyboard.press('Escape'); await P.clock.fastForward(2500); }
        }
      } finally { fs.unlinkSync(sampleFile); }

      await publish('view-cap', '<p id="locked">permissions</p>', { db: {}, downloads: {}, room: {}, sample: {} });
      av = await viewFrame(agent, '#locked');
      const denies = av.evaluate(async () => (await wb.use('permissions')).request(['db', 'downloads', 'room', 'sample']));
      for (let i = 0; i < 4; i++) await decideGrant('deny');
      await denies;
      const decisions = await av.evaluate(async () => {
        const doc = (await wb.use('db')).doc('test/new');
        const outcome = (p: Promise<unknown>) => p.then(() => 'allowed', e => e.code);
        const watched = new Promise<string>(resolve => doc.onSnapshot(() => resolve('snapshot'), (e: { code: string }) => resolve(e.code)));
        return [await wb.use('user'), await outcome(doc.get()), await watched,
          await outcome((await wb.use('room')).presence()), await outcome((await wb.use('sample')).limits()),
          await outcome((await wb.use('downloads')).save({ filename: 'empty.txt', data: '' }))];
      });
      check('An undeclared identity is unavailable; denied calls and subscriptions never dispatch',
        decisions[0] === null && decisions.slice(1).every(d => d === 'not_granted'), JSON.stringify(decisions));

      await publish('view-cap', '<p id="replacement">replacement</p>', { open: {}, sample: {} });
      av = await viewFrame(agent, '#replacement');
      check('New artifact content awaits its own open decision', await av.evaluate(async () =>
        (await (await wb.use('permissions')).state('open')) === 'prompt'));
      // Observe consent state, never exercise a privileged handler in the replacement.
      const prompt = await av.evaluateHandle(async () => ({
        result: (await wb.use('permissions')).request('sample').then(() => 'accepted', (e: { code: string }) => e.code),
      }));
      await P.click('#grant-review'); await P.locator('#grant:modal').waitFor();
      const { promise: paused, resolve: pause } = Promise.withResolvers<void>();
      const { promise: resume, resolve: release } = Promise.withResolvers<void>();
      await P.route('**/api/artifact/' + agent, async route => {
        if (route.request().method() === 'PUT') { pause(); await resume; }
        await route.continue();
      });
      const publishing = publish('view-cap', '<p id="after">after</p>', { sample: {} });
      try {
        try {
          if (await Promise.race([paused, publishing]) !== undefined) throw Error('Publish returned without the replacement PUT');
          const outcome = await av.waitForFunction(h => h.result, prompt);
          check('A pending permission request is withdrawn and denied before publishing the replacement', await P.locator('#grant').isHidden() &&
            await outcome.jsonValue() === 'not_granted');
        } finally { release(); await publishing; }
        // The tool can report the new version before the presentations finish reading that head.
        // Keep interception in place through that GET; disabling it mid-request can strand the read.
        const after = artifactContent(P.locator(`${pane(agent)} .art-frame`)).locator('#after');
        check('The replacement starts without the pending sample decision', await after.evaluate(async marker =>
          marker.textContent === 'after' && await (await wb.use('permissions')).state('sample') === 'prompt'));
      } finally { await P.unroute('**/api/artifact/' + agent); await prompt.dispose(); }
      const ambiguous = await P.evaluate(async agent => {
        const c = window.__canvas, second = await c.newArtifact('VIEW-CAP', '<p>other</p>', {});
        const tool = c.AGENT_TOOLS.find((t: AgentTool) => t.name === 'publish_artifact');
        const old = c.S.nodes[agent].head;
        try {
          let refused = false;
          try { await tool.run({ name: 'view-cap', html: '<p>ambiguous</p>' }); } catch { refused = true; }
          await tool.run({ name: second.name, id: second.id, html: '<p>chosen</p>' });
          return refused && old === c.S.nodes[agent].head && (await (await fetch('/api/artifact/' + second.id)).json()).content.html === '<p>chosen</p>';
        } finally { c.removeNode(second.id); }
      }, agent);
      check('A name collision requires an artifact id and updates only the chosen artifact', ambiguous);

      const file = path.join(H.notesDir, 'revision-check.html');
      fs.writeFileSync(file, '<p id="file-a">first</p>');
      const fileId = await P.evaluate(file => window.__canvas.addNode({ kind: 'artifact', file, name: 'local file', capabilities: { sample: {} }, x: 100, y: 100, w: 400, h: 300 }).id, file);
      try {
        await P.evaluate(id => window.__canvas.openView('artifact', { kind: 'artifact', id }), fileId);
        const fileFrame = await viewFrame(fileId, '#file-a');
        const decide = fileFrame.evaluate(async () => (await wb.use('permissions')).request('sample'));
        await decideGrant('allow'); await decide;
        fs.writeFileSync(file, '<p id="file-b">second</p>');
        const next = await viewFrame(fileId, '#file-b');
        check('A watched file needs fresh consent when its content changes', await next.evaluate(async () =>
          await (await wb.use('permissions')).state('sample') === 'prompt'));
      } finally { await P.evaluate(id => window.__canvas.removeNode(id), fileId); fs.unlinkSync(file); }

      // A pending prompt belongs to the requesting document, not a future node with that id.
      await publish('n12', '<!doctype html><html><p id="request">request</p></html>', { open: {} });
      const requesting = await viewFrame(id, '#request');
      await requesting.evaluate(() => { void wb.use('open').then(open => open('graph')).catch(() => {}); });
      await P.click('#grant-review'); await P.locator('#grant:modal').waitFor();
      await P.evaluate(id => window.__canvas.removeNode(id), id);
      check('Removing an artifact dismisses its pending grant and disposes its full-size presentation',
        await P.locator('#grant').isHidden() && await P.locator(pane(id)).count() === 0 && await P.evaluate(() => document.body.dataset.view === 'canvas'));
    } finally { await P.evaluate(id => window.__canvas.removeNode(id), agent); }
  } finally {
    try { if (root) await P.evaluate(id => { if (window.__canvas.S.nodes[id]) window.__canvas.removeNode(id); }, root); await settled(P); }
    finally { await P.close(); }
  }
});
