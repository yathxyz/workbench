import { boardScope, SAVE } from '../board/persistence';
import { el } from '../core/dom';
import { S } from '../core/state';
import { viewNavigation } from '../views/switch';
import { toast } from './chrome';
import { keyEvent } from './host-keys';

interface Confirmation {
  title: string;
  message: string;
  confirm: string;
}

// A command can ask, but only the browser's activation of the visible button can approve.
export function nativeConfirm({ title, message, confirm }: Confirmation, approve: () => void): boolean {
  if (keyEvent()?.repeat || document.querySelector('dialog:modal')) return false;
  const dialog = el('dialog', 'tk-dialog host-confirm');
  const heading = el('h3', '', title), body = el('p', '', message);
  heading.id = 'host-confirm-title'; body.id = 'host-confirm-message';
  dialog.setAttribute('aria-labelledby', heading.id);
  dialog.setAttribute('aria-describedby', body.id);
  const cancel = el('button', 'tb', 'Cancel'), accept = el('button', 'tb', confirm);
  cancel.type = accept.type = 'button'; cancel.autofocus = true;
  dialog.addEventListener('keydown', event => {
    if (event.repeat && (event.key === 'Enter' || event.key === ' ')) event.preventDefault();
  });
  const dismiss = () => { dialog.close(); dialog.remove(); };
  cancel.onclick = dismiss;
  dialog.oncancel = event => { event.preventDefault(); dismiss(); };
  accept.onclick = event => {
    if (!event.isTrusted || !dialog.matches(':modal')) return;
    dismiss();
    approve();
  };
  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  const buttons = el('div', 'ex-btns'); buttons.append(cancel, accept);
  dialog.append(heading, body, buttons);
  document.body.append(dialog);
  dialog.showModal();
  return true;
}

// Approval belongs to this board and this visit, in addition to the caller's target.
export function confirmBoardRemoval(options: Confirmation, current: () => boolean, remove: () => void): void {
  const board = S, scope = boardScope, navigation = viewNavigation;
  nativeConfirm(options, () => {
    if (S !== board || boardScope !== scope || viewNavigation !== navigation ||
      SAVE.paused === 'conflict' && SAVE.theirs === null || !current()) {
      toast('The items changed. Request deletion again.');
      return;
    }
    remove();
  });
}
