import { check, section, TMP, until } from '../shared.mts';
import { dpage, forgetFixtureSession, settled } from '../daemon.mts';
import { acpEvs, acpSent, toastOf } from '../acp.mts';

await section('ACP composer keys are Edwin bindings, without taking native text input', async () => {
  const p = await dpage(true, { isolated: true });
  p.setDefaultTimeout(5000);
  let id: string | null = null;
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
    const send = async (key: string) => {
      const before = acpSent(p, id, 'prompt').length;
      const lastTurn = acpEvs(p, id, 'turn_end').at(-1)?.seq ?? 0;
      await draft.press(key);
      const prompt = await until(() => acpSent(p, id, 'prompt')[before], 3500);
      if (!prompt) throw new Error(`Composer ${key} did not send: ${await toastOf(p)}`);
      if (!await until(() => acpEvs(p, id, 'turn_end', lastTurn).length > 0, 3500)) {
        throw new Error(`The ACP turn sent by ${key} did not finish`);
      }
      await p.waitForFunction(sid => window.__canvas.live[sid].backend.promptable(), id!);
      return prompt;
    };
    await card.locator('.ag-row button[type=submit]:enabled').waitFor();
    await draft.focus(); await chord('x');
    check('An unmatched plain continuation still types into the composer', await draft.inputValue() === 'x');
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
      L.evalText(`(define-key wb-agent-composer-map "C-c C-e" #f)
        (define-key wb-agent-composer-map "C-c C-b" 'wb-agent-edit-prompt)`);
    });
    await chord('Control+e');
    check('Unbinding the default chord leaves the native composer active', await editor.count() === 0 && await draft.evaluate(el => document.activeElement === el));
    await chord('Control+b'); await editor.waitFor();
    await card.locator('.ag-editor').getByRole('button', { name: 'Back', exact: true }).click();
    await editor.waitFor({ state: 'detached' });
    const sent = await send('Enter');
    check('The Scheme-rebound edit preserves the draft; composer Enter sends it once with a submission ID',
      sent?.blocks?.[0]?.text === 'Composer\ndraft' && !!sent.submissionId && acpSent(p, id, 'prompt').length === 1);
    for (const shortcut of ['Control+Enter', 'Alt+Enter', 'Meta+Enter', 'Control+Alt+Enter',
      'Control+Meta+Enter', 'Alt+Meta+Enter', 'Control+Alt+Meta+Enter']) {
      const value = shortcut === 'Control+Enter' || shortcut === 'Alt+Enter'
        ? `tool request via ${shortcut}` : `Prompt sent by ${shortcut}`;
      await draft.fill(value);
      const prompt = await send(shortcut);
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
    await p.waitForFunction(() => window.__canvas.live.$agents.backend.transcript?.buf.text
      .includes('Prompt: Prompt sent by Control+Alt+Meta+Enter'));
    await reader.focus();
    const points = await p.evaluate(() => {
      const text: string = window.__canvas.live.$agents.backend.transcript.buf.text;
      const tools = [...text.matchAll(/^Tool: edit \[completed\] Edit notes\.txt$/gm)].map(m => m.index);
      if (tools.length !== 2) throw new Error(`Expected two complete tool headings, got ${tools.length}`);
      return {
        last: text.lastIndexOf('Prompt: Prompt sent by Control+Alt+Meta+Enter'),
        previous: text.lastIndexOf('Prompt: Prompt sent by Alt+Meta+Enter'),
        tools,
        fold: text.indexOf('\n', tools[1]),
      };
    });
    const point = () => p.evaluate(() => window.__canvas.live.$agents.backend.transcript.frame.point() as number);
    for (const [key, pos] of [['p', points.last], ['p', points.previous], ['n', points.last],
      ['[', points.tools[1]], ['[', points.tools[0]], [']', points.tools[1]]] as const) {
      await chord(key);
      check(`Transcript C-c ${key} moves to the expected journal heading`, pos >= 0 && await point() === pos);
    }

    const folded = () => p.evaluate(offset => {
      const buf = window.__canvas.live.$agents.backend.transcript.buf as EdwinBuffer;
      return window.Ed.getBufferFolds!(buf).some(({ s, e }) => s <= offset && e > offset);
    }, points.fold);
    const z = async (second: string) => { await p.keyboard.press('z'); await p.keyboard.press(second); };
    for (const [key, closed] of [['C-c Tab', false], ['z c', true], ['z a', false], ['z c', true],
      ['z o', false], ['z c', true], ['z O', false], ['Tab', true], ['C-c a', true],
      ['C-c a', false], ['z M', true], ['z R', false]] as const) {
      if (key.startsWith('C-c ')) await chord(key.slice(4));
      else if (key.startsWith('z ')) await z(key.slice(2));
      else await p.keyboard.press(key);
      check(`Transcript ${key} ${closed ? 'closes' : 'opens'} the tool’s fold`, await folded() === closed);
    }
    await chord('f');
    const tail = await p.evaluate(() => {
      const { buf, frame } = window.__canvas.live.$agents.backend.transcript;
      return frame.point() === buf.rope.length - 1;
    });
    check('Transcript C-c f resumes following at the journal tail', tail);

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
    finally { try { if (id) await forgetFixtureSession(id); } finally { await p.close(); } }
  }
});
