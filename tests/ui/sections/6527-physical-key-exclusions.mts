import { newDaemonPage, ORIGIN } from '../daemon.mts';
import { artifactContent, check, section } from '../shared.mts';

await section('Host and artifact leaders exclude IME/dead/AltGr input, and native paste follows the platform and logical key', async () => {
  const p = await newDaemonPage({ isolated: true });
  p.setDefaultTimeout(5000);
  try {
    await p.route('**/api/board', r => r.request().method() === 'GET'
      ? r.fulfill({ json: { v: 5, nodes: {}, edges: [], strokes: [], shapes: [], views: {}, cam: { x: 0, y: 0, z: 1 } }, headers: { etag: '"physical-keys"' } })
      : r.fulfill({ status: 204 }));
    // Test both accelerator conventions in a Chromium session that cannot really change keyboard layout/OS.
    const cdp = await p.context().newCDPSession(p);
    for (const platform of ['Linux x86_64', 'MacIntel']) {
      await cdp.send('Emulation.setUserAgentOverride', { userAgent: 'Workbench Chromium UI fixture', platform });
      await p.goto(ORIGIN); await p.bringToFront();
      await p.waitForFunction(() => window.__canvas?.BOOTED && window.__canvas.FR.ready, undefined, { timeout: 30000 });
      const mac = platform === 'MacIntel';
      const pasteKeys = await p.evaluate(mac => {
        (document.activeElement as HTMLElement)?.blur();
        const { L } = window, canvas = L.get('wb-canvas-map');
        L.set('wb-test-native-paste-hits', 0);
        L.CMD('wb-test-native-paste-hit', '', '', 'Count a chord that was not native paste', () => {
          L.set('wb-test-native-paste-hits', Number(L.get('wb-test-native-paste-hits')) + 1);
          return false;
        });
        for (const key of ['C-c', 'C-x', 'C-v', '<super-c>', '<super-x>', '<super-v>', 'C-S-v', '<super-shift-v>', 'C-S-j', 'C-M-S-v', '<super-shift-j>']) {
          L.call('define-key', [canvas, key, L.intern('wb-test-native-paste-hit')]);
        }
        const probe = (key: string, code: string, ctrlKey: boolean, metaKey: boolean, shiftKey = true, altKey = false) => {
          const before = L.get('wb-test-native-paste-hits');
          const native = document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', {
            key, code, ctrlKey, metaKey, altKey, shiftKey, cancelable: true, bubbles: true,
          }));
          return { native, ran: before !== L.get('wb-test-native-paste-hits') };
        };
        return {
          platform: navigator.platform,
          clipboard: ['c', 'x', 'v'].map(key => probe(key, 'KeyJ', !mac, mac, false)),
          remappedPaste: probe('V', 'KeyJ', !mac, mac),
          samePosition: probe('J', 'KeyV', !mac, mac),
          differentModifier: probe('V', 'KeyV', mac, !mac),
          altModified: !mac && probe('V', 'KeyV', true, false, true, true),
        };
      }, mac);
      check(`${platform}: logical copy, cut and paste stay native despite competing bindings`,
        pasteKeys.clipboard.every(key => key.native && !key.ran), pasteKeys.clipboard);
      check(`${platform}: Shift-paste is native for logical V, not physical KeyV, and only on the platform modifier`,
        pasteKeys.platform === platform && pasteKeys.remappedPaste.native && !pasteKeys.remappedPaste.ran &&
        !pasteKeys.samePosition.native && pasteKeys.samePosition.ran && !pasteKeys.differentModifier.native && pasteKeys.differentModifier.ran &&
        (mac || (pasteKeys.altModified && !pasteKeys.altModified.native && pasteKeys.altModified.ran)), pasteKeys);
      if (mac) break;

      const id = await p.evaluate(() => {
        const { __canvas: C, L } = window;
        L.call('wb-leader-ctrl-alt-space');
        const input = document.createElement('textarea'); input.id = 'host-physical-keys'; document.body.append(input);
        return C.addNode({ kind: 'artifact', name: 'Physical leader fixture', capabilities: {},
          html: '<textarea aria-label="Artifact entry"></textarea>', x: 200, y: 130, w: 440, h: 300 }).id;
      });
      const which = p.locator('#which-key'), host = p.locator('#host-physical-keys');
      const frame = p.locator(`.node[data-id="${id}"] iframe`);
      const artifact = artifactContent(frame).getByRole('textbox', { name: 'Artifact entry' });
      const bridgeSettled = () => artifact.evaluate(async () => (await wb.use('permissions')).state('open'));
      await artifact.waitFor(); await bridgeSettled();

      for (const [surface, field] of [['host', host], ['artifact', artifact]] as const) {
        for (const variant of ['AltGraph', 'Dead', 'legacy 229', 'isComposing', 'composition session'] as const) {
          await field.focus();
          const released = await field.evaluate((input, variant) => {
            if (variant === 'composition session') input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
            // CDP cannot faithfully send AltGraph, legacy IME keyCode, or a layout's dead key.
            const event = new KeyboardEvent('keydown', { key: variant === 'Dead' ? 'Dead' : ' ', code: 'Space',
              ctrlKey: true, altKey: true, isComposing: variant === 'isComposing', cancelable: true, bubbles: true });
            if (variant === 'AltGraph') Object.defineProperty(event, 'getModifierState', { value: (key: string) => key === 'AltGraph' });
            if (variant === 'legacy 229') Object.defineProperty(event, 'keyCode', { value: 229 });
            const delivered = input.dispatchEvent(event);
            if (variant === 'composition session') input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
            return delivered;
          }, variant);
          if (surface === 'artifact') await bridgeSettled();
          check(`${surface}: ${variant} does not consume input or hand off the keyboard`, released && await which.isHidden() &&
            await field.evaluate(el => el === document.activeElement) && (surface === 'host' || await frame.evaluate(el => el === document.activeElement)));
          if (await which.isVisible()) await p.keyboard.press('Escape');
        }
        await field.fill(''); await p.keyboard.press('x');
        check(`${surface}: a normal key still inserts text`, await field.inputValue() === 'x');
        await p.keyboard.press('Control+Alt+Space'); await which.waitFor();
        check(`${surface}: the actual configured Ctrl-Alt-Space leader opens the host menu`,
          surface === 'host' || await frame.evaluate(el => el !== document.activeElement));
        await p.keyboard.press('Escape');
      }
      await p.evaluate(() => { window.L.call('wb-leader-f1'); });
      await host.focus(); await p.keyboard.press('F1'); await which.waitFor();
      await p.keyboard.press('Escape');
      await bridgeSettled();
      await artifact.focus(); await p.keyboard.press('F1'); await which.waitFor();
      check('F1 remains a leader when explicitly configured, including from the artifact',
        await frame.evaluate(el => el !== document.activeElement));
      await p.keyboard.press('Escape');
    }
  } finally { await p.close(); }
});
