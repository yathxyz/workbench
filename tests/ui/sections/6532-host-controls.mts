import { check, section } from '../shared.mts';
import { dpage } from '../daemon.mts';

await section('Permission requests, board reset and layout maps keep their owners', async () => {
  const p = await dpage(true, { isolated: true });
  p.setDefaultTimeout(5000);
  try {
    const commands = await p.evaluate(() => window.L.commandNames());
    check('Notification permission is not an Edwin command', !commands.includes('wb-request-notifications'));
    await p.evaluate(() => { window.L.call('wb-help'); });
    const notifications = p.getByRole('button', { name: 'Request notification permission', exact: true });
    check('Help has a native, keyboard-reachable control dedicated to notification permission', await notifications.isVisible());
    if (await notifications.isVisible()) {
      await p.evaluate(() => { Object.defineProperty(window, 'Notification', { configurable: true, value: { permission: 'default', requestPermission: async () => { document.title = 'Notification request received'; return 'default'; } } }); });
      await notifications.focus(); await p.keyboard.press('Enter');
      check('Native activation requests notification permission', await p.title() === 'Notification request received');
    }
    await p.keyboard.press('Escape');
    check('Requesting reset is discoverable in Edwin', commands.includes('wb-board-reset'));
    if (commands.includes('wb-board-reset')) {
      const before = await p.evaluate(() => Object.keys(window.__canvas.S.nodes).sort());
      await p.evaluate(() => window.L.call('wb-board-reset'));
      const modal = p.locator('dialog:modal'); await modal.waitFor();
      check('The reset command only opens a native confirmation, with Cancel focused', await modal.getByRole('button', {name:'Cancel',exact:true}).evaluate(b => b === document.activeElement));
      await p.keyboard.press('Escape'); await modal.waitFor({state:'detached'});
      check('Dismissing the reset request retains the board', await p.evaluate(ids => JSON.stringify(ids) === JSON.stringify(Object.keys(window.__canvas.S.nodes).sort()), before));
    }
    await p.evaluate(() => window.__canvas.openView('editor-layout', { kind: 'scratch', id: 'Replacing a layout map' }));
    const root = p.locator('#v-editor-layout'); await root.locator('.layout-text textarea:focus').waitFor();
    const side = root.locator('.layout-sidebar'), before = await side.isVisible();
    await p.evaluate(() => {
      const { Ed, L } = window;
      L.set('wb-editor-layout-map', new Ed.Keymap('replacement-layout'));
      L.evalText(`(define-key wb-editor-layout-map "C-c ;" 'wb-layout-toggle-sidebar)`);
    });
    await p.keyboard.press('Control+c'); await p.keyboard.press(';');
    check('An existing layout frame resolves the replacement map, not the object installed at boot', await side.isVisible() !== before);
  } finally { await p.close(); }
});
