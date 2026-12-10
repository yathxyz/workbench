import { artifactContent, artifactFrame, check, section } from '../shared.mts';
import { dpage, settled } from '../daemon.mts';

await section('Artifact consent text', async () => {
  const P = await dpage();
  let id: string | undefined;
  try {
    const name = 'דו״ח\u0001\u007f\u0085\u202e\u2066 2026';
    const path = '/docs/דו״ח\u001b\u007f\u009f\u061c\u200e\u202d\u2069.txt';
    const escapedName = 'דו״ח\\u0001\\u007F\\u0085\\u202E\\u2066 2026';
    const escapedPath = '/docs/דו״ח\\u001B\\u007F\\u009F\\u061C\\u200E\\u202D\\u2069.txt';
    const n = await P.evaluate(async (name): Promise<{ id: string; head: string }> => {
      const n = await window.__canvas.newArtifact(name, '<p>Report</p>', { open: {} });
      await window.__canvas.openView('artifact', { kind: 'artifact', id: n.id });
      return { id: n.id, head: n.head };
    }, name);
    id = n.id;
    const selector = `.artifact-view[data-artifact="${id}"] iframe`;
    await artifactContent(P.locator(selector)).locator('p').waitFor();
    const frame = await artifactFrame(P.locator(selector));
    const submit = frame.evaluate(async path => (await wb.use('open'))('editor', { kind: 'file', path }), path);
    const fields = (selector: string) => P.locator(selector).evaluate(node => Array.from(node.querySelectorAll('bdi'), el => [el.textContent, getComputedStyle(el).unicodeBidi]));
    const isolated = (values: string[], fields: (string | null)[][]) => values.every(value => fields.some(([text, bidi]) => text === value && bidi === 'isolate'));
    const separate = (selector: string, value: string) => P.locator(selector).evaluate((node, value) =>
      [...node.querySelectorAll('span, strong, dd')].some(el => el.textContent === value && !el.querySelector('bdi')), value);
    await P.click('#grant-review');
    const grant = await fields('#grant-text');
    check('Permission consent isolates the printable artifact name, immutable id and revision from the action',
      isolated([escapedName, id, n.head!], grant) && await separate('#grant-text', 'open Workbench views on data'), grant);
    await P.click('#grant-allow'); await submit;
    await P.click('#navigation-review');
    const nav = await fields('#navigation-target');
    check('Navigation consent isolates its source, revision, and each target value from the trusted action',
      isolated([escapedName, id, n.head!, escapedPath], nav) && await separate('#navigation-target', 'Editor'), nav);
    await P.click('#navigation-cancel');
    await P.evaluate(() => window.__canvas.openView('canvas'));
    await P.locator(`.node[data-id="${id}"] button[title="Permissions: what this page may use"]`).click();
    const management = await fields('#artifact-permission-subject');
    check('Permission management isolates the printable artifact name, immutable ID and revision from each action',
      isolated([escapedName, id, n.head!], management) && await separate('#artifact-permission-list', 'open Workbench views on data'), management);
    await P.getByRole('dialog', { name: 'Artifact permissions', exact: true }).getByRole('button', { name: 'Close', exact: true }).click();
    const unknown = `unknown-${name}`;
    const error = await P.evaluate(view => window.__canvas.openView(view).catch((e: Error) => e.message), unknown);
    check('Host navigation errors visibly escape the text without changing the trusted caller’s error',
      error === `Unknown view: ${unknown}` && isolated([`Unknown view: unknown-${escapedName}`], await fields('#toast')));
  } finally {
    try { if (id) await P.evaluate(id => window.__canvas.removeNode(id), id); await settled(P); }
    finally { await P.close(); }
  }
});
