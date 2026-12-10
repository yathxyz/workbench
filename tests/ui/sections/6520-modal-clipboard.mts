import { artifactContent, artifactFrame, check, section } from '../shared.mts';
import { dpage, settled } from '../daemon.mts';

await section('The clipboard belongs to the foreground modal, not the board', async () => {
  const p = await dpage(true, { isolated: true });
  const ids: string[] = [];
  try {
    const artifact = await p.evaluate(async (): Promise<string> => (await window.__canvas.newArtifact('Clipboard fixture', '<p>Clipboard fixture</p>', { db: {} })).id);
    ids.push(artifact);
    const card = `.node[data-id="${artifact}"]`;
    await artifactContent(p.locator(`${card} iframe`)).getByText('Clipboard fixture').waitFor();
    const frame = await artifactFrame(p.locator(`${card} iframe`));
    const note = await p.evaluate(() => {
      const C = window.__canvas, n = C.addNode({kind: 'ref', name: 'Selected note', text: 'Host clipboard text', x: 90, y: 120, w: 240, h: 140});
      C.pickClear(); C.pickToggle(n.id, true); return n.id;
    });
    ids.push(note);
    const request = frame.evaluate(async () => (await wb.use('permissions')).request('db'));
    await p.click('#grant-review');
    const exercise = async (label: string) => {
      const r = await p.evaluate(note => {
        const C = window.__canvas, S = C.S, before = new Set(Object.keys(S.nodes));
        const event = (type: string, value: string) => {
          const clipboardData = new DataTransfer(); clipboardData.setData('text/plain', value);
          const ev = new ClipboardEvent(type, { clipboardData, bubbles: true, cancelable: true });
          document.activeElement!.dispatchEvent(ev);
          return !ev.defaultPrevented && clipboardData.getData('text/plain') === value && !clipboardData.types.includes('application/x-workbench-items');
        };
        const copy = event('copy', 'untouched'), cut = event('cut', 'untouched'), paste = event('paste', 'A clipboard note\nwith two lines');
        return { copy, cut, paste, kept: !!S.nodes[note], added: Object.keys(S.nodes).filter(id => !before.has(id)) };
      }, note);
      ids.push(...r.added);
      check(`${label}: the board handles no copy, cut or paste and changes no selection data`, r.copy && r.cut && r.paste && r.kept && !r.added.length, r);
    };
    await exercise('Consent');
    await p.click('#grant-deny'); await request;
    await p.locator(`${card} button[title="Permissions: what this page may use"]`).click();
    await exercise('Permission management');
    await p.keyboard.press('Escape');
  } finally {
    await p.evaluate(ids => { for (const id of ids) if (window.__canvas.S.nodes[id]) window.__canvas.removeNode(id); }, ids);
    await settled(p); await p.close();
  }
});
