import { dpage, settled } from '../daemon.mts';
import { artifactContent, check, section } from '../shared.mts';

await section('Leaving an artifact view dismisses its pending foreground request', async () => {
  const p = await dpage(true, { isolated: true });
  let id: string | undefined;
  try {
    id = await p.evaluate(async () => {
      const a = await window.__canvas.newArtifact('Pending download fixture', '<button>Request file</button><output></output><script>document.querySelector("button").onclick = async () => { try { await (await wb.use("downloads")).save({filename:"fixture.txt", data:""}); } catch (e) { document.querySelector("output").textContent = e.code; } };</script>', { downloads: {} });
      window.L.call('wb-open-view', ['artifact:' + a.id]); return a.id;
    });
    const selector = `.artifact-view[data-artifact="${id}"] iframe`;
    const pane = artifactContent(p.locator(selector));
    await pane.getByRole('button', { name: 'Request file' }).click();
    await p.locator('#grant-review:enabled').waitFor();
    await p.evaluate(() => window.L.call('wb-open-view', ['canvas']));
    check('Leaving the view withdraws the download from the host Permissions control', await p.locator('#grant-review').isDisabled());
    await p.evaluate(id => window.L.call('wb-open-view', ['artifact:' + id]), id);
    check('Returning to the view cannot rearm the old request', await pane.locator('output').textContent() === 'not_granted' && await p.locator('#grant-review').isDisabled());
  } finally {
    if (id) { await p.evaluate(id => window.__canvas.removeNode(id), id); await settled(p); }
    await p.close();
  }
});
