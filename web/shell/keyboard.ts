import { RING } from '../board/persistence';
import { setSpaceHeld } from '../canvas/input';
import { $, $$ } from '../core/dom';
import { viewport } from '../core/state';
import { FOCUS } from '../places/focus';
import { OVW } from '../places/overview';
import { WS } from '../places/workspace';
import { ARR, HINTS, LEADER, leaderKey, leaderKeyName, leaderOpen } from './actions';
import { KC } from './keymap';
import { rgKey } from '../views/navigator';
import { reviewKey } from '../views/review';
import { advanceViewFocusIntent, VIEW } from '../views/switch';
import { brainTasksKey } from '../views/tasks';

// ------------------------------------------------------------------ keyboard (DESIGN §6.4)
// One capture listener walks the layers of web/keys.ts, innermost first: leader, transient (an overlay, hints, arrange),
// interior (the card or field that has the keyboard), view, place, global. A card gets every key it needs before the
// board looks at it (K2), and leader Esc takes the keyboard back out of any card (K3).
const typing = () => { const a = document.activeElement; return a && (a.matches('input, textarea, [contenteditable="true"]') || a.closest('.xterm, .edwin-frame')); };
export function keyInterior(a: Element | null = document.activeElement) {
  if (!a || a === document.body || a === document.documentElement || a === viewport) return null;
  if (a.closest('.xterm')) return 'term';
  if (a.closest('.edwin-frame')) return 'edwin';   // an Edwin frame owns every key but the leader (edwind spec R9.7, F-A27)
  if (a.tagName === 'IFRAME') return 'frame';
  if (a.matches('.pdf-pages')) return 'pdf';
  if (a.matches('input, textarea, select, [contenteditable="true"]')) return 'text';
  if (a.matches('button, a[href], summary')) return 'control';
  return null;
}
export function keyContext(): WBKeyContext {
  const ov = $$('.overlay').find(o => !o.hidden);
  const transient = HINTS.on ? 'hints' : ARR.on ? 'arrange' : OVW.on ? 'overview' : RING.on ? 'ring' : ov ? (ov.id === 'palette' ? 'palette' : 'dialog') : null;
  return { transient, interior: transient ? null : keyInterior(), view: VIEW, place: FOCUS.cur ? 'tab' : WS.cur ? 'workspace' : 'board' };
}
const VIEW_KEYFN: Record<string, (e: KeyboardEvent) => unknown> = { ranger: e => !e.ctrlKey && !e.metaKey && !e.altKey && rgKey(e), tasks: e => !e.ctrlKey && !e.metaKey && !e.altKey && brainTasksKey(e.key), review: e => reviewKey(e) };

export function registerKeyboard(): void {
  // Capture before the target handles it, even when it prevents native focus.
  // Do not use focusin: automatic pane/card focus is part of navigation.
  window.addEventListener('pointerdown', e => { if (e.isTrusted) advanceViewFocusIntent(); }, true);
  window.addEventListener('keydown', (e: KeyboardEvent) => {
    if (e.isTrusted && e.key === 'Tab') advanceViewFocusIntent();
    if (LEADER.pass) return;
    if ($('dialog:modal')) return;   // native modal owns focus, Escape and form keys
    const k = WBKeys.keyName(e); if (!k) return;
    if (e.repeat && (LEADER.on || k === leaderKeyName())) { e.preventDefault(); e.stopPropagation(); return; }   // a held leader is one press: its auto-repeat would pass the key through
    if (LEADER.on) { e.preventDefault(); e.stopPropagation(); leaderKey(k, e); return; }
    if (k === leaderKeyName()) { e.preventDefault(); e.stopPropagation(); leaderOpen(); return; }
    for (const s of WBKeys.resolve(keyContext(), k)) {
      if (s.pass) return;
      if (s.swallow) { e.preventDefault(); e.stopPropagation(); return; }
      if (s.fn) { if (VIEW_KEYFN[s.fn](e)) { e.preventDefault(); e.stopPropagation(); return; } continue; }
      const f = KC[s.cmd];
      if (!f) { console.warn('key ' + k + ': no command ' + s.cmd); return; }
      if (f(e, k) === false) return;   // the command did nothing: the browser keeps the key (Tab moves focus, Ctrl-Z undoes text)
      e.preventDefault(); e.stopPropagation(); return;
    }
  }, true);
  window.addEventListener('keyup', (e: KeyboardEvent) => { if (e.key === ' ') setSpaceHeld(false); });
  // a keyup that happens in another window or tab, or inside a frame, never comes here: leaving the page lets go of Space
  window.addEventListener('blur', () => { setSpaceHeld(false); });
  document.addEventListener('visibilitychange', () => { setSpaceHeld(false); });
}
