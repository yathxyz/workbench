import { dpage } from '../daemon.mts';
import { check, section } from '../shared.mts';

await section('Scheme rebinding, transient ownership and native Edwin describe-key', async () => {
  const p = await dpage(true, { isolated: true });
  p.setDefaultTimeout(5000);
  try {
    await p.waitForFunction(() => window.Ed && window.L.get('wb-canvas-map') instanceof window.Ed.Keymap);
    await p.evaluate(async () => {
      const C = window.__canvas;
      const n = Object.values<BoardNode>(C.S.nodes).find(n => n.kind === 'buffer' && !C.stashed(n))!;
      await C.openView('canvas', { kind: 'node', id: n.id });
      (document.activeElement as HTMLElement)?.blur();
    });
    const before = await p.evaluate(() => {
      const L = window.L;
      L.evalText(`(define wb-key-hits 0)
        (define-command (wb-test-key) "Count a host key hit." (interactive) (set! wb-key-hits (+ wb-key-hits 1)))
        (define-command (wb-test-transient) "Count a transient key hit." (interactive) (set! wb-key-hits (+ wb-key-hits 10)))
        (define-key wb-canvas-map "g" 'wb-hints)
        (define-key wb-canvas-map "b x" 'wb-test-key)
        (define-key wb-canvas-map "y" 'wb-test-key)
        (define-key wb-overview-map "y" 'wb-test-transient)
        (define-key wb-leader-map "y" 'wb-test-key)`);
      return { provided: L.evalText("(featurep 'wb-keys)"), leader: L.evalText('(eq? (lookup-key global-map "C-SPC") wb-leader-map)') };
    });
    const hits = () => p.evaluate(() => window.L.get('wb-key-hits'));
    const leader = () => p.keyboard.press('Control+Space');
    const hit = async () => { await leader(); await p.keyboard.press('y'); };
    const which = () => p.locator('#which-key').innerText();
    const hints = p.locator('#hints');
    await p.keyboard.press('g'); await hints.waitFor();
    await p.keyboard.press('Escape'); await hints.waitFor({ state: 'hidden' });
    await leader();
    const help = await which();
    await p.keyboard.press('y');
    await p.keyboard.press('b'); await p.keyboard.press('Escape'); await p.keyboard.press('x');
    const aborted = await hits();
    await p.keyboard.press('b'); await p.keyboard.press('x');
    check('Scheme can rebind the canvas or a leader prefix, and Escape aborts a normal prefix', before.provided === true && before.leader === true && help.includes('Count a host key hit.') && aborted === 1 && await hits() === 2, { before, aborted });

    await p.keyboard.press('Control+h'); await p.keyboard.press('k'); await p.keyboard.press('g');
    await p.waitForFunction(() => document.querySelector('#toast')?.textContent?.includes('wb-hints'));
    check('Host describe-key shows the current Scheme binding without running it', await hints.isHidden());

    await leader(); await p.keyboard.press('g');
    await p.locator('#overview').waitFor(); await p.keyboard.press('y');
    const transient = await hits();
    await p.evaluate(() => { window.L.evalText('(define-key wb-overview-map "y" #f)'); });
    await p.keyboard.press('y');
    const typed = await hits();
    await p.keyboard.press('Escape'); await p.keyboard.press('y');
    check('An active transient wins over the canvas; even an unbound transient search key stays with it', transient === 12 && typed === 12 && await hits() === 13, { transient, typed });

    await p.evaluate(() => window.__canvas.openView('editor-layout', { kind: 'scratch', id: 'key-description' }));
    await p.waitForFunction(() => !!document.activeElement?.closest('.edwin-frame'));
    await p.evaluate(() => window.Ed.feedKey('<cmd:describe-key>'));
    await p.waitForFunction(() => String(window.Ed.E.prompt).startsWith('Describe key: '));
    await hit();
    await p.waitForFunction(() => window.Ed.E.buffers.some(b => b.name === '*Help*' && b.text.includes('C-SPC y runs the command wb-test-key') && b.text.includes('Count a host key hit.')));
    check('Native Edwin describe-key sees the same live leader map and does not invoke its command', await hits() === 13);

    await p.evaluate(async () => {
      await window.__canvas.openView('editor-layout', { kind: 'scratch', id: 'key-handoff' });
      window.L.evalText(`(define wb-key-handoffs 0)
        (define-command (wb-test-handoff) "Count an Edwin handoff." (interactive) (set! wb-key-handoffs (+ wb-key-handoffs 1)))
        (define-key wb-editor-layout-map "C-SPC" 'wb-test-handoff)`);
    });
    await p.waitForFunction(() => !!document.activeElement?.closest('.edwin-frame'));
    await leader(); await leader();
    await p.waitForFunction(() => window.L.get('wb-key-handoffs') === 1);
    check('Double leader invokes the focused Edwin map instead of inserting or reopening which-key', await p.locator('#which-key').isHidden());

    await p.evaluate(async () => {
      const C = window.__canvas;
      await C.openView('canvas'); (document.activeElement as HTMLElement)?.blur();
      window.L.evalText('(define-key wb-canvas-map "g" #f) (define-key wb-leader-map "y" #f)');
    });
    const currentText = () => p.evaluate(() => window.Ed.E.current?.text);
    const text = await currentText();
    await p.keyboard.press('g');
    await leader(); const unbound = await which(); await p.keyboard.press('y');
    check('Unbinding removes the command and its which-key row, without inserting in an Edwin buffer', await hints.isHidden() && !unbound.includes('Count a host key hit.') && await hits() === 13 && await currentText() === text);

    await p.evaluate(() => {
      window.L.evalText('(define-key wb-text-map "y" \'wb-test-key)');
      const dialog = Object.assign(document.createElement('dialog'), { id: 'keys-test-modal' });
      dialog.append(document.createElement('textarea')); document.body.append(dialog); dialog.showModal();
    });
    const modal = p.locator('#keys-test-modal'), textField = modal.locator('textarea');
    await textField.focus(); await p.keyboard.press('y');
    const nativeText = await textField.inputValue();
    await p.keyboard.press('Escape'); await modal.waitFor({ state: 'hidden' });
    await p.evaluate(() => {
      const text = document.querySelector('dialog#keys-test-modal textarea')!;
      text.id = 'keys-test-ime'; document.body.append(text); (text as HTMLElement).focus();
      text.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    });
    await p.keyboard.press('y');
    await p.locator('#keys-test-ime').dispatchEvent('compositionend', { bubbles: true });
    check('A native modal and an IME composition keep their input despite an explicit text-map binding',
      nativeText === 'y' && await p.locator('#keys-test-ime').inputValue() === 'yy' && await hits() === 13);
  } finally { await p.close(); }
});
