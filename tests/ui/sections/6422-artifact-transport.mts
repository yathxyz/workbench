import { artifactContent, artifactFrame, check, section, sleep, until } from '../shared.mts';
import { settled } from '../daemon.mts';
import { artifactRpcPage } from '../artifact-rpc.mts';

await section('Artifact authority at the transport', async () => {
  const p = await artifactRpcPage();
  let id: string | undefined;
  try {
    id = await p.evaluate(async (): Promise<string> => (await window.__canvas.newArtifact('Transport', '<p id="transport">Transport</p>',
      { sample: { images: true }, artifact: {}, db: {} })).id);
    const selector = `.node[data-id="${id}"] .art-frame`;
    await artifactContent(p.locator(selector)).locator('#transport').waitFor();
    const frame = await artifactFrame(p.locator(selector));
    const consent = frame.evaluate(async () => (await wb.use('permissions')).request(['sample', 'db', 'artifact']));
    for (let i = 0; i < 3; i++) { await p.click('#grant-review'); await p.click('#grant-allow'); }
    await consent;

    const waiting = await frame.evaluateHandle(async () => {
      const sample = await wb.use('sample');
      const outcome = (r: Promise<unknown>) => r.then(value => ({ value }), e => ({ code: e.code, message: e.message, text: e.text }));
      return { sample: outcome(sample('Held at connect')), limits: outcome(sample.limits()),
        image: outcome(sample('Held at image read', { images: [new Blob(['pixel'], { type: 'image/png' })] })) };
    });
    const staged = await until(() => p.evaluate(() => window.artifactRpc.socket.opens.size >= 2 && window.artifactRpc.reads.length === 1), 2500);
    if (!staged) throw new Error('Sample and limits never reached ready; or image read did not start');
    // Observe a changed head before subsequent rendering/pane replacement catches up.
    await p.evaluate(id => {
      window.__canvas.S.nodes[id].head = 'different-revision';
      window.artifactRpc.reads[0].finish('load');
      window.artifactRpc.socket.open();
    }, id);
    const stale = await Promise.race([waiting.evaluate(async o => Promise.all([o.sample, o.limits, o.image])), sleep(1200).then(() => null)]);
    const wire = await p.evaluate(() => window.artifactRpc.socket.sent.filter(m => m.t === 'sample' || m.t === 'limits'));
    check('Image, readiness and limits all recheck the revision at the actual transport',
      stale?.every(o => 'code' in o && o.code === 'not_granted' && !o.text) && wire.length === 0, { stale, wire });
    await waiting.dispose();
  } finally {
    try { if (id) await p.evaluate(id => window.__canvas.removeNode(id), id); await settled(p); }
    finally { await p.close(); }
  }
});

await section('Publishing aborts other work without suppressing its own receipt', async () => {
  const p = await artifactRpcPage();
  let id: string | undefined;
  const holdDb = Promise.withResolvers<void>(), dbSeen = Promise.withResolvers<void>();
  const holdPut = Promise.withResolvers<void>(), putSeen = Promise.withResolvers<void>();
  try {
    await p.route('**/api/db/*', async route => {
      if (route.request().method() !== 'GET') return route.continue();
      dbSeen.resolve(); await holdDb.promise;
      try { await route.fulfill({ json: { docs: { 'notes/today': { title: 'Customer note' } } } }); } catch { /* tab teardown */ }
    });
    id = await p.evaluate(async (): Promise<string> => (await window.__canvas.newArtifact('Publish', '<p id="first">First</p>',
      { sample: { images: true }, artifact: {}, db: {} })).id);
    await dbSeen.promise;
    const selector = `.node[data-id="${id}"] .art-frame`;
    await artifactContent(p.locator(selector)).locator('#first').waitFor();
    const frame = await artifactFrame(p.locator(selector));
    const consent = frame.evaluate(async () => (await wb.use('permissions')).request(['sample', 'db', 'artifact']));
    for (let i = 0; i < 3; i++) { await p.click('#grant-review'); await p.click('#grant-allow'); }
    await consent;
    await p.evaluate(id => {
      const socket = window.artifactRpc.socket;
      socket.open();
      const state = Object.assign(window, { publishProbe: { queries: 0, receipt: null as unknown } }).publishProbe;
      const entries = Object.entries;
      Object.entries = (obj: object) => {
        if (obj === window.__canvas.S.nodes[id]?.db?.docs) state.queries++;
        return entries(obj);
      };
      addEventListener('message', e => {
        const outer = window.__canvas.live[id]?.frame as HTMLIFrameElement | undefined;
        const content = outer?.contentDocument?.querySelector<HTMLIFrameElement>('iframe.art-content');
        if (e.source === content?.contentWindow && e.data?.receipt) state.receipt = e.data.receipt;
      });
    }, id);
    const runs = await frame.evaluateHandle(async () => {
      const sample = await wb.use('sample'), db = await wb.use('db'), text: string[] = [];
      const toolInvoked = Promise.withResolvers<void>(), toolAnswer = Promise.withResolvers<string>();
      const watchStarted = Promise.withResolvers<void>(), watchError = Promise.withResolvers<string>();
      db.collection('notes').onSnapshot(() => watchStarted.resolve(), (e: { code: string }) => watchError.resolve(e.code));
      const outcome = (r: Promise<unknown>) => r.then(value => ({ value }), e => ({ code: e.code, message: e.message, text: e.text }));
      const stream = outcome(sample('Tool dispatch', { onText: (x: { text: string }) => text.push(x.text), tools: [{
        name: 'lookup', description: 'Read a label', inputSchema: { type: 'object' },
        execute() { toolInvoked.resolve(); return toolAnswer.promise; },
      }] }));
      const error = outcome(sample('Error dispatch', { onText: (x: { text: string }) => text.push(x.text) }));
      const image = outcome(sample('Image dispatch', { images: [new Blob(['pixel'], { type: 'image/png' })] }));
      await watchStarted.promise;
      return { stream, error, image, text, toolInvoked: toolInvoked.promise, releaseTool: () => toolAnswer.resolve('Local label'), watch: watchError.promise };
    });
    const sent = await until(() => p.evaluate(() => {
      const wire = window.artifactRpc.socket.sent.filter(m => m.t === 'sample');
      return wire.length === 2 && window.artifactRpc.reads.length === 1 ? wire.map(m => m.id) : null;
    }), 2500);
    if (!sent) throw new Error('Expected two live model calls and one reading image');
    const [tool, error] = sent;
    await p.evaluate(id => {
      const s = window.artifactRpc.socket;
      s.receive({ t: 'text', id, text: 'Authorized text' });
      s.receive({ t: 'tool', id, callId: 'lookup-1', name: 'lookup', input: {} });
    }, tool);
    await runs.evaluate(o => o.toolInvoked);
    await p.route('**/api/artifact/' + id, async route => {
      if (route.request().method() === 'PUT') { putSeen.resolve(); await holdPut.promise; }
      await route.continue();
    });
    await frame.evaluate(() => {
      void wb.use('self').then(self => self.publish('<p id="second">Second</p>')).then(
        receipt => window.top!.postMessage({ receipt }, '*'),
        e => window.top!.postMessage({ receipt: { code: e.code } }, '*'));
    });
    await putSeen.promise;
    await runs.evaluate(o => o.releaseTool());
    await p.evaluate(({ tool, error }) => {
      const { socket, reads } = window.artifactRpc;
      socket.receive({ t: 'text', id: tool, text: 'Late text' });
      socket.receive({ t: 'done', id: tool, text: 'Late result' });
      socket.receive({ t: 'error', id: error, code: 'backend_error', message: 'Late error', text: 'Late partial text' });
      reads[0].finish('load');
    }, { tool, error });
    holdDb.resolve();
    const docLoaded = await until(() => p.evaluate(id => !!window.__canvas.S.nodes[id].db.docs['notes/today'], id!), 2500);
    const results = await Promise.race([runs.evaluate(async o => ({ outcomes: await Promise.all([o.stream, o.error, o.image]), text: o.text, watch: await o.watch })), sleep(1200).then(() => null)]);
    const trace = await p.evaluate(() => ({ wire: window.artifactRpc.socket.sent, queries: window.publishProbe.queries }));
    check('Publishing cancels the existing samples, the unencoded image and the DB watch; no late payload crosses either way',
      docLoaded && results?.watch === 'not_granted' && results.text.join() === 'Authorized text' &&
      results.outcomes.every(o => 'code' in o && o.code === 'not_granted' && !o.text && !o.message?.includes('Late')) &&
      trace.queries === 1 && trace.wire.filter(m => m.t === 'cancel').map(m => m.id).sort().join() === [...sent].sort().join() &&
      trace.wire.filter(m => m.t === 'sample').length === 2 && !trace.wire.some(m => m.t === 'tool_result' || m.t === 'tool_error'), { results, trace });
    await runs.dispose();
    holdPut.resolve();
    await artifactContent(p.locator(selector)).locator('#second').waitFor();
    const receipt = await p.evaluate(id => ({ receipt: window.publishProbe.receipt, head: window.__canvas.S.nodes[id].head }), id);
    check('The publishing document still receives the receipt for its own new head before it reloads',
      receipt.receipt?.version === receipt.head && receipt.receipt?.changed === true, receipt);
  } finally {
    holdDb.resolve(); holdPut.resolve();
    try { if (id) await p.evaluate(id => window.__canvas.removeNode(id), id); await settled(p); }
    finally { await p.close(); }
  }
});

declare global { interface Window { publishProbe: { queries: number; receipt: any } } }
