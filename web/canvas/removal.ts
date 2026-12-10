import { boardScope, dirty, SAVE } from '../board/persistence';
import { S } from '../core/state';
import { toast } from '../shell/chrome';
import { keyEvent } from '../shell/host-keys';
import { renderRanger } from '../views/navigator';
import { VIEW } from '../views/switch';
import { clearLayoutUndo } from './selection';

// One local step, not a board snapshot. Never apply an inverse to another mailbox or adopted board.
type Step = { board: Board; scope: string; label: string; restore: () => void | false };
let last: Step | null = null;
const mailboxChanged = () => SAVE.paused === 'conflict' && SAVE.theirs === null;
export const ignoreRemoval = () => !!keyEvent()?.repeat || mailboxChanged();
export const canUndoRemoval = () => !!last && last.board === S && last.scope === boardScope && !mailboxChanged();
export function clearRemoval(): void { last = null; }
export function rememberRemoval(label: string, restore: Step['restore']): void {
  clearLayoutUndo();
  last = { board: S, scope: boardScope, label, restore };
  dirty();
}
export function removeUndo(): boolean {
  const step = last;
  if (!step || !canUndoRemoval() || ignoreRemoval()) return false;
  last = null;
  if (step.restore() === false) { last ??= step; return false; }
  if (VIEW === 'ranger') renderRanger();
  dirty(); toast('Restored ' + step.label + '.'); return true;
}
