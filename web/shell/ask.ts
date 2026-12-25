import { $ } from '../core/dom';
import { PLACE } from '../core/state';

// The page's one line of input: a label, a value, and what to do with the answer.
let askCb: ((v: string) => void) | null = null, askCancel: (() => void) | undefined, askOwner: HTMLElement | null = null;
export interface AskChoices {
  read: () => string[];
  watch: (refresh: () => void, life: AbortSignal) => void;
}
let askChoices: { read: AskChoices['read']; life: AbortController } | undefined;
function finishAsk(): void {
  const box = $('#ask')!, restore = box.contains(document.activeElement);
  box.hidden = true; askCb = null; askCancel = undefined;
  if (askChoices) {
    askChoices.life.abort();
    askChoices = undefined;
    $('#ask-in')!.removeAttribute('list');
    $('#ask-options')!.replaceChildren();
  }
  const owner = askOwner; askOwner = null;
  if (restore && owner?.isConnected && !owner.closest('[hidden], [inert]')) owner.focus({ preventScroll: true });
  if (box.contains(document.activeElement)) (document.activeElement as HTMLElement).blur();
}
export function cancelAsk(): void {
  if (!askCb) return;
  const cancel = askCancel; finishAsk(); cancel?.();
}
export function ask(label: string, value: string | null | undefined, cb: (v: string) => void, options?: { raw?: boolean; cancel?: () => void; choices?: AskChoices }): void {
  cancelAsk();
  askOwner = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  $('#ask-label')!.textContent = label; const i = $<HTMLInputElement>('#ask-in')!; i.value = value || '';
  askCancel = options?.cancel;
  if (options?.choices) {
    const { read, watch } = options.choices, life = new AbortController(), list = $('#ask-options')!;
    askChoices = { read, life };
    watch(() => list.replaceChildren(...read().map(id => new Option(id, id))), life.signal);
    i.setAttribute('list', 'ask-options');
  }
  askCb = input => { const v = options?.raw ? input : input.trim(); if (v || options?.cancel) cb(v); };
  $('#ask')!.hidden = false; i.focus(); i.select();
}

export function registerAsk(): void {
  $('#ask-form')!.addEventListener('submit', e => {
    e.preventDefault();
    const input = $<HTMLInputElement>('#ask-in')!, cb = askCb;
    let value = input.value;
    const choices = askChoices?.read();
    if (choices && !choices.includes(value)) {
      let match: string | undefined;
      for (const id of choices) if (id.startsWith(value)) {
        if (match !== undefined) { match = undefined; break; }
        match = id;
      }
      if (match === undefined) {
        input.setCustomValidity('Choose a listed value or enter a unique prefix.');
        input.reportValidity(); input.setCustomValidity('');
        return;
      }
      value = match;
    }
    finishAsk(); cb?.(value); PLACE.at = null;
  });
}
