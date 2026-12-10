import { check, section, TMP, until } from '../shared.mts';
import { dpage, settled } from '../daemon.mts';
import { acpSent } from '../acp.mts';

await section('ACP composer keys are Edwin bindings, without taking native text input', async () => {
  const p = await dpage(true, { isolated: true });
  p.setDefaultTimeout(5000);
  let id: string | undefined;
  try {
    await p.bringToFront();
    await p.waitForFunction(() => window.__canvas.FR.online);
    id = await p.evaluate(cwd => {
      const c = window.__canvas;
      const n = c.addNode({ kind: 'acp', name: 'Composer keys', agent: 'stub', cwd, x: 300, y: 200, w: 600, h: 530 });
      c.jumpNode(n, 1);
      return n.id as string;
    }, TMP);
    const card = p.locator(`.node[data-id="${id}"]`);
    const draft = card.locator('.ag-in textarea'), editor = card.locator('.ag-editor-host.edwin-frame');
    const chord = async (second: string) => {
      await p.keyboard.press('Control+c');
      await p.keyboard.press(second);
    };
    await card.locator('.ag-row button[type=submit]:enabled').waitFor();
    await draft.fill('Composer');
    await p.keyboard.press('End'); await p.keyboard.press('Shift+Enter'); await p.keyboard.type('draft');
    await draft.evaluate(el => {
      (el as HTMLTextAreaElement).select();
      el.addEventListener('copy', () => { el.dataset.nativeCopy = 'yes'; }, { once: true });
    });
    await chord('Control+e'); await editor.waitFor();
    check('The lone prefix still permits native copy before the edit chord', await draft.getAttribute('data-native-copy') === 'yes');
    await chord('Control+k'); await editor.waitFor({ state: 'detached' });
    check('Back leaves the draft unsent and focuses the composer', await draft.inputValue() === 'Composer\ndraft' && await draft.evaluate(el => document.activeElement === el));

    await p.evaluate(() => {
      const L = window.L;
      L.resetOps();
      L.ev(L.read(`(begin
        (define-key wb-agent-composer-map "C-c C-e" #f)
        (define-key wb-agent-composer-map "C-c C-b" 'wb-agent-edit-prompt))`));
    });
    await chord('Control+e');
    check('Unbinding the default chord leaves the native composer active', await editor.count() === 0 && await draft.evaluate(el => document.activeElement === el));
    await chord('Control+b'); await editor.waitFor();
    await card.locator('.ag-editor').getByRole('button', { name: 'Back', exact: true }).click();
    await editor.waitFor({ state: 'detached' });
    await draft.press('Enter');
    const sent = await until(() => acpSent(p, id, 'prompt')[0], 3500);
    check('The Scheme-rebound edit preserves the draft; composer Enter sends it once with a submission ID',
      sent?.blocks?.[0]?.text === 'Composer\ndraft' && !!sent.submissionId && acpSent(p, id, 'prompt').length === 1);
    for (const shortcut of ['Control+Enter', 'Alt+Enter', 'Meta+Enter', 'Control+Alt+Enter',
      'Control+Meta+Enter', 'Alt+Meta+Enter', 'Control+Alt+Meta+Enter']) {
      await card.locator('.ag-row button[type=submit]:enabled').waitFor();
      const before = acpSent(p, id, 'prompt').length;
      const value = `Prompt sent by ${shortcut}`;
      await draft.fill(value);
      await draft.press(shortcut);
      const prompt = await until(() => acpSent(p, id, 'prompt')[before], 3500);
      check(`Composer ${shortcut} sends without treating the shortcut as text`,
        prompt?.blocks?.[0]?.text === value && !!prompt.submissionId);
    }

    const epoch = await p.evaluate(async sid => {
      const c = window.__canvas;
      const epoch = c.SESS[sid].createdAt;
      await c.openView('agents', { kind: 'session', sid });
      return epoch as number;
    }, id);
    const viewer = p.locator('#mesh-detail');
    const reader = viewer.locator('.ag-reader .ed-input'), viewerDraft = viewer.locator('.ag-in textarea');
    const viewerEditor = viewer.locator('.ag-editor-host.edwin-frame');
    await viewer.locator('.ag-row button[type=submit]:enabled').waitFor();
    await viewerDraft.fill('Reader draft');
    await reader.focus(); await chord('Control+e'); await viewerEditor.waitFor();
    await p.keyboard.type(' from the transcript');
    const before = acpSent(p, id, 'prompt').length;
    await chord('Control+c'); await viewerEditor.waitFor({ state: 'detached' });
    const fromReader = await until(() => acpSent(p, id, 'prompt')[before], 3500);
    check('The native transcript edit and draft Send keys submit the borrowed viewer’s edited draft with session identity',
      fromReader?.blocks?.[0]?.text === 'Reader draft from the transcript' && !!fromReader.submissionId && fromReader.epoch === epoch);
    await viewerDraft.press('Escape');
    check('Escape in the Agents composer returns keyboard focus to Sessions',
      await p.locator('#mesh-list').evaluate(el => el === document.activeElement));
  } finally {
    try { if (id) await p.evaluate(id => window.__canvas.removeNode(id), id); await settled(p); }
    finally { await p.close(); }
  }
});
