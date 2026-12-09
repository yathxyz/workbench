import { check, state, until } from '../shared.mts';
import { acpClick, acpIdle, acpSay, acpView, stubSection } from '../acp.mts';

await stubSection('N24', async () => {
  const { AP, AID } = state;
  const id = AID;
  await acpSay(AP, id, 'perm');
  await until(async () => { const v = await acpView(AP, id); return v!.perm === 1 && v!.st === 'waiting_permission'; }, 15000);
  const st = await AP.evaluate((id: string) => { const C = window.__canvas; C.statusRender(); const chip = [...document.querySelectorAll('#st-host .stc')].find(b => b.textContent!.startsWith('✦')); return { chip: chip?.textContent, bad: chip?.classList.contains('bad'), attn: C.attnItems().filter((i: RgEntry) => i.key === id).map((i: RgEntry) => i.name) }; }, id);
  check('N24: a card waiting for permission makes the ✦ chip read 1 waiting with class bad, and Attention says needs permission', /· 1 waiting$/.test(st.chip || '') && st.bad && st.attn.some((n: string) => /needs permission$/.test(n)), JSON.stringify(st));
  await acpClick(AP, id, '.ag-perm button[data-kind="allow_once"]'); await acpIdle(AP, id);
});
