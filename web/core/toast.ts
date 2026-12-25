import { $, el } from './dom';

let toastT: number | null = null;
export function toast(msg: string | Node, ms = 2600, act?: [string, () => unknown]): void {
  const t = $('#toast')!; t.replaceChildren(msg);
  // The button goes with the notice: unseen, it would still take a key and hold what it acts on.
  const end = () => { clearTimeout(toastT); t.classList.remove('show'); t.querySelector('button')?.remove(); };
  if (act) { const b = el('button', 'mini', act[0]); b.onclick = () => { end(); act[1](); }; t.append(' ', b); }
  t.classList.add('show'); clearTimeout(toastT); toastT = setTimeout(end, ms);
}
