import { el } from '../core/dom';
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
