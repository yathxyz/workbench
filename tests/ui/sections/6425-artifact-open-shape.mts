import { artifactContent, artifactFrame, check, section, sleep } from '../shared.mts';
import { dpage, settled } from '../daemon.mts';

await section('Artifact navigation validates without a lookup', async () => {
  const P = await dpage();
  let id: string | undefined;
  try {
    id = await P.evaluate(async (): Promise<string> => {
      const n = await window.__canvas.newArtifact('Report', '<p>Report</p>', { open: {} });
      await window.__canvas.openView('artifact', { kind: 'artifact', id: n.id });
      return n.id;
    });
    const selector = `.artifact-view[data-artifact="${id}"] iframe`;
    await artifactContent(P.locator(selector)).locator('p').waitFor();
    const frame = await artifactFrame(P.locator(selector));
    const requests: [string, Record<string, string>?][] = [
      ['artifact:', undefined], ['artifact:unavailable record', undefined], ['artifact', { kind: 'artifact', id: 'bad/id' }],
      ['graph', { kind: 'file', path: 'report.txt' }], ['graph', { kind: 'node' }],
      [`artifact:${id}`, { kind: 'node', id }], ['unknown view', undefined],
    ];
    const malformed = await Promise.race([frame.evaluate(async requests => {
      const open = await wb.use('open');
      return Promise.all(requests.map(([view, target]) => open(view, target).then(() => null, (e: { code: string; message: string }) => e)));
    }, requests), sleep(1500).then(() => [])]);
    check('Malformed ids and unsupported static kinds are rejected before prompting, without a view title',
      malformed.length === requests.length && malformed.every(e => e?.code === 'invalid_request' && !e.message.includes('Report')) && await P.locator('#grant-review').isDisabled(), malformed);

    const missing = 'a_missing_report';
    const dynamic = frame.evaluate(async id => (await wb.use('open'))(`artifact:${id}`).catch((e: { code: string }) => e.code), missing);
    const requested = await P.locator('#grant-review:enabled').waitFor({ timeout: 1800 }).then(() => true, () => false);
    check('A shape-valid unknown dynamic view reaches normal host consent without revealing its existence', requested,
      !requested && await dynamic);
    if (!requested) return;
    await P.click('#grant-review'); await P.click('#grant-allow');
    check('An unknown dynamic destination gives only a receipt before host review', await dynamic === null && await P.locator('#navigation-review').isEnabled());
    await P.click('#navigation-review'); await P.click('#navigation-open');
    check('A missing dynamic destination produces a host notice after review', await P.locator('#toast.show')
      .getByText('Unknown view: artifact:' + missing, { exact: true }).waitFor().then(() => true));
    const alias = await frame.evaluate(async id => (await wb.use('open'))('artifact', { kind: 'artifact', id }).catch((e: { code: string }) => e.code), missing);
    check('The descriptor spelling gives the same receipt for an unknown artifact', alias === null && await P.locator('#navigation-review').isEnabled(), alias);
    await P.click('#navigation-review'); await P.click('#navigation-cancel');
    const graph = await frame.evaluate(async id => (await wb.use('open'))('graph', { kind: 'node', id }).catch((e: { code: string }) => e.code), missing);
    await P.locator('#toast.show').getByText('No visible graph node: ' + missing, { exact: true }).waitFor();
    check('A missing Graph node also returns the same receipt and its error goes only to the host', graph === null, graph);
    const trusted = await P.evaluate(async id => {
      const open = window.__canvas.openView;
      return Promise.all([open('artifact', { kind: 'artifact', id }).catch((e: Error) => e.message),
        open('graph', { kind: 'file', path: 'report.txt' }).catch((e: Error) => e.message)]);
    }, missing);
    check('Trusted openView still rejects with its original resolution errors',
      trusted[0] === 'Unknown view: artifact:' + missing && trusted[1] === 'Graph cannot open a file target', trusted);
  } finally {
    try { if (id) await P.evaluate(id => window.__canvas.removeNode(id), id); await settled(P); }
    finally { await P.close(); }
  }
});
