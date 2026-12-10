import { check, section } from '../shared.mts';
import { api, dpage, settled } from '../daemon.mts';

await section('Artifact identity at the storage and fetch boundaries', async () => {
  const p = await dpage(true, { isolated: true });
  const bad = 'x'.repeat(65);
  let id: string | undefined;
  try {
    const result = await p.evaluate(async bad => {
      const c = window.__canvas, original = window.fetch;
      const requests: { path: string; method: string; redirect: string }[] = [];
      // Record the browser's request policy without allowing a redirect or replaying a body.
      window.fetch = (input, init) => {
        const r = new Request(input, init), path = new URL(r.url).pathname;
        if (/\/api\/(?:artifact|db)\//.test(path)) requests.push({ path, method: r.method, redirect: r.redirect });
        return original(input, init);
      };
      try {
        const good = await c.newArtifact('Route policy', '<p>Weather chart</p>', { db: {} });
        const n = c.addNode({ id: bad, kind: 'artifact', name: 'Imported chart', x: 0, y: 0, w: 240, h: 140, capabilities: {}, db: { docs: {} } });
        const notice = await c.artHead(n as ArtifactNode).then(() => '', (e: Error) => e.message);
        return { requests, id: good.id, head: good.head!, notice };
      } finally { window.fetch = original; }
    }, bad);
    id = result.id;
    check('An ID over the server limit is refused locally and makes no artifact or DB request',
      result.notice.includes('artifact ID') && !result.requests.some(r => r.path.endsWith('/' + bad)), result);
    const own = result.requests.filter(r => r.path.endsWith('/' + id));
    check('Artifact publication, head and DB reads forbid redirects at dispatch', own.some(r => r.method === 'PUT') &&
      own.some(r => r.path.includes('/api/db/')) && own.some(r => r.path.includes('/api/artifact/') && r.method === 'GET') &&
      own.every(r => r.redirect === 'error'), own);
    check('A published artifact and its version file use a full SHA-256 digest', /^[a-f0-9]{64}$/.test(result.head) &&
      (await api(`/api/artifact/${id}?v=${result.head}`)).ok(), result.head);

    const scope = (await api('/api/board')).headers.get('X-Workbench-Board-Scope');
    await p.evaluate(({ scope, id, revision }) => {
      // A benign old Deny is no more portable than an old Allow. Neither answers for new content.
      const key = `wb-artifact-permission:${JSON.stringify(scope)}:` + JSON.stringify([id, revision.slice(0, 16), 'db']);
      localStorage.setItem(key + ':withdrawn', 'old-decision');
    }, { scope, id, revision: result.head });
    const card = p.locator(`.node[data-id="${id}"]`);
    await card.getByTitle('Permissions: what this page may use').click();
    const dialog = p.getByRole('dialog', { name: 'Artifact permissions', exact: true });
    check('A short-version decision does not answer for the new version', await dialog.getByText('Not decided', { exact: true }).isVisible(), await dialog.innerText());
    await p.keyboard.press('Escape');
  } finally {
    await p.evaluate(ids => { for (const id of ids) if (id && window.__canvas.S.nodes[id]) window.__canvas.removeNode(id); }, [id, bad]);
    await settled(p); await p.close();
  }
});
