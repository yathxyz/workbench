import { clipboardHeld } from './dom';
import { toast } from './toast';

export function copyText(text: string): void {
  if (clipboardHeld()) return;
  const ok = () => toast('Copied: ' + text);
  try { navigator.clipboard.writeText(text).then(ok, () => toast(text, 6000)); } catch { toast(text, 6000); }
}
