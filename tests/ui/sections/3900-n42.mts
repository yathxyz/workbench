import { check, state, until } from '../shared.mts';
import { settled, webRestart } from '../daemon.mts';
import { acpIdle, acpShow, acpView, gatedPage, stubSection } from '../acp.mts';

await stubSection('N42', async () => {
  const { AP, AID } = state;
  const id = AID; await acpIdle(AP, id); await settled(AP);
  const { P: D, g } = await gatedPage();
  try {
    await until(async () => (await acpView(D, id))?.promptable, 20000);
    g.drop = m => m?.t === 'prompt';   // the prompt never arrives, so there is no echo
    const card = D.locator(`.node[data-id="${id}"]`), ta = card.locator('.ag-in textarea'), TEXT = 'n42 draft survives a restart';
    const retry = card.getByRole('button', { name: /send again.*earlier prompt may already have been delivered/i });
    const prompts = () => g.sent.filter(m => m?.t === 'prompt');
    await acpShow(D, id); await ta.fill(TEXT); await ta.press('Enter');
    const pending = await until(async () => { const v = await acpView(D, id); return v!.ro && v!.go === 'Sending…' ? v : null; }, 5000);
    await webRestart();
    const back = await until(async () => { const v = await acpView(D, id); return v?.promptable && g.sent.filter(m => m?.t === 'open' && m.id === id).length >= 2 ? v : null; }, 30000);
    await ta.press('End'); await ta.press('x'); await ta.press('Enter');
    check('N42: a wb-web restart preserves the unconfirmed text read-only; ordinary Send and Enter cannot retry it',
      !!pending && !!back && back.ro && await ta.inputValue() === TEXT && await card.locator('button[type=submit]').isDisabled() &&
      await retry.isVisible() && prompts().length === 1, { pending: !!pending, back, prompts: prompts() });
    g.drop = () => false; await retry.click();
    const first = prompts()[0], again = await until(() => prompts()[1], 5000);
    const resolved = await until(async () => { const v = await acpView(D, id); return v && !v.ta && !v.ro; }, 5000);
    check('N42: the warned resend preserves the exact key, epoch and text, and its matching journal echo resolves the draft',
      !!first.submissionId && again?.submissionId === first.submissionId && again.epoch === first.epoch && first.epoch === back?.epoch &&
      JSON.stringify(first.blocks) === JSON.stringify([{ type: 'text', text: TEXT }]) && JSON.stringify(again.blocks) === JSON.stringify(first.blocks) &&
      g.recv.some(m => m?.t === 'ev' && m.ev.e === 'prompt' && m.ev.submissionId === first.submissionId) && resolved && prompts().length === 2);
  } finally { await D.close(); }
});
