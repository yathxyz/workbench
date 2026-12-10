import { RING } from '../board/persistence';
import { setSpaceHeld } from '../canvas/input';
import { $ } from '../core/dom';
import { viewport } from '../core/state';
import { FOCUS } from '../places/focus';
import { OVW, ovwType } from '../places/overview';
import { WS } from '../places/workspace';
import { ARR, HINTS, hintsType, LEADER, leaderKey, leaderKeyName, leaderOpen } from './actions';
import { readDescriptionKey } from './describe';
import { invoke, keyEvent, keyName, leaderMap, passKey } from './host-keys';
import { advanceViewFocusIntent, VIEW } from '../views/switch';

// These DOM boundaries express ownership, not Workbench command bindings. In particular, keep
// text editing and browser shortcuts native even when a lower layer binds the same character.
const EDITOR_SHORTCUTS = /^(C-k|C-S-p|C-j|C-`|<super-k>|<super-shift-p>|<super-j>|C-M-[\[\]]|M-b|M-[1-8)!@#$%^&*(])$/;
const BROWSER_SHORTCUTS = /^(C-(?:[wtnqlr]|S-[wtn]|(?:S-)?TAB|<prior>|<next>)|<super-(?:shift-)?[wtnqlr]>)$/;
export const browserOwnsKey = (key: string) => BROWSER_SHORTCUTS.test(key);
const EDITABLE = 'input, textarea, select, [contenteditable]:not([contenteditable="false"])';

export function keyInterior(a: Element | null = document.activeElement) {
  if (!a || a === document.body || a === document.documentElement || a === viewport) return null;
  if (a.closest('.xterm')) return 'term';
  if (a.closest('.edwin-frame')) return 'edwin';
  if (a.tagName === 'IFRAME') return 'frame';
  if (a.matches('.pdf-pages')) return 'pdf';
  if (a.closest(EDITABLE)) return 'text';
  if (a.closest('button, a[href], summary')) return 'control';
  return null;
}

export function keyContext() {
  const overlay = $('.overlay:not([hidden])');
  const transient = HINTS.on ? 'hints' : ARR.on ? 'arrange' : OVW.on ? 'overview' : RING.on ? 'ring' : overlay ? (overlay.id === 'palette' ? 'palette' : 'dialog') : null;
  return { transient, interior: transient ? null : keyInterior(), view: VIEW, place: FOCUS.cur ? 'tab' : WS.cur ? 'workspace' : 'board' };
}

// innermost first: a transient owns all keys, then DOM focus, view, place, global.
// Terminal/iframe/Edwin editors never inherit the board maps.
export function activeKeymaps(key?: string, ctx = keyContext()): EdwinKeymap[] {
  const { Ed, L } = window, maps: EdwinKeymap[] = [];
  if (!Ed || !L || $('dialog:modal')) return maps;
  const add = (name: string) => {
    const map = L.get(`wb-${name}-map`);
    if (map instanceof Ed.Keymap) maps.push(map);
  };
  const { transient, interior, view, place } = ctx, a = document.activeElement;
  if (key && /^(RET|SPC)$/.test(key) && a?.closest('button, a[href], summary') && !a.closest(EDITABLE)) return maps;
  if (transient) { add(transient); return maps; }
  if (interior === 'frame' || interior === 'edwin') return maps;
  if (interior === 'term') {
    // Apart from the leader, xterm releases only the dock gesture. A binding
    // added to the host map cannot claim an ordinary byte from the PTY.
    if (!key || key === 'C-`') add('term');
    return maps;
  }
  if (interior === 'text') {
    if (a?.matches('#g-q')) add('graph-search');
    else if (a?.matches('#rg-filter')) add('ranger-filter');
    else if (a?.matches('#tk-brain-quick')) add('tasks-quick');
    else if (a?.matches('#rv-typein')) add('review-typein');
    else if (a?.matches('.ag-in > textarea')) {
      if (a.closest('#mesh-detail')) add('agents-composer');
      add('agent-composer'); return maps;
    }
    const named = a?.closest<HTMLElement>('[data-keymap]')?.dataset.keymap;
    if (named === 'card-title' || named === 'web-address' || named === 'shape-label') add(named);
    add('text');
    if (!key || EDITOR_SHORTCUTS.test(key)) add('global');
    return maps;
  }
  if (interior === 'pdf') add('pdf');
  if (a?.matches('#mesh-grip')) add('mesh-grip');
  if (view !== 'editor-layout') add(view);
  add(place); add('global');
  return maps;
}

let heldPan: string | null = null;
export function holdPan() {
  const e = keyEvent();
  if (!e) return;
  heldPan = e.code || e.key; setSpaceHeld(true); passKey();
}

function releasePan() { if (heldPan !== null) { heldPan = null; setSpaceHeld(false); } }
function keep(e: KeyboardEvent) { e.preventDefault(); e.stopPropagation(); }

export function registerKeyboard(): void {
  let pending = '', composing = false, copyChordUntil = 0;
  // Capture before the target handles it, even when it prevents native focus. Do not use
  // focusin for view intents: automatic pane/card focus is part of navigation.
  window.addEventListener('pointerdown', e => { pending = ''; if (e.isTrusted) advanceViewFocusIntent(); }, true);
  window.addEventListener('focusin', () => { pending = ''; }, true);
  window.addEventListener('compositionstart', () => { composing = true; pending = ''; }, true);
  window.addEventListener('compositionend', () => { composing = false; }, true);
  window.addEventListener('keydown', (e: KeyboardEvent) => {
    if (e.isTrusted && e.key === 'Tab') advanceViewFocusIntent();
    const Ed = window.Ed;
    if (LEADER.pass || composing || $('dialog:modal') || !Ed?.lookupWith) return;
    const raw = keyName(e);
    if (!raw) return;
    if (BROWSER_SHORTCUTS.test(raw)) { pending = ''; return; }
    const k = Ed.kbd(raw), ctx = keyContext();
    // Edwin's interactive key reader (describe-key, global-set-key, …) must see the
    // actual sequence, including the leader event its ordinary frame input releases.
    if (Ed.E.prompt != null && ctx.interior === 'edwin') { keep(e); Ed.feedKey(k); return; }
    if (readDescriptionKey(k)) { keep(e); return; }
    const leader = k === leaderKeyName() && leaderMap();
    if ((LEADER.on || leader) && e.repeat) { keep(e); return; }
    if (LEADER.on) { keep(e); leaderKey(k, e); return; }
    if (leader) { pending = ''; keep(e); leaderOpen(leader); return; }
    if (pending === 'C-c' && copyChordUntil && performance.now() > copyChordUntil) pending = '';
    copyChordUntil = 0;

    const first = pending ? pending.split(' ', 1)[0] : k;
    const maps = activeKeymaps(first, ctx), sequence = pending ? pending + ' ' + k : k;
    const composer = maps.some(m => m.name === 'wb-agent-composer-map');
    if (pending && !composer && (k === 'ESC' || k === 'C-g')) { pending = ''; keep(e); return; }
    const binding = Ed.lookupWith(maps, sequence);
    if (binding === Ed.PREFIX) {
      pending = sequence;
      // Ctrl+C still copies selected composer text, even when it begins an edit chord.
      if (composer && sequence === 'C-c') copyChordUntil = performance.now() + 1500;
      else keep(e);
      return;
    }
    const continued = !!pending;
    pending = '';
    if (binding !== undefined) { if (invoke(binding, e)) keep(e); return; }
    if (continued) {
      // In an editable composer, a stray second key still acts as ordinary text/input.
      if (!composer || invoke(Ed.lookupWith(activeKeymaps(k), k), e)) keep(e);
      return;
    }
    if (ctx.transient === 'hints' || ctx.transient === 'overview') {
      if ([...k].length === 1) (ctx.transient === 'hints' ? hintsType : ovwType)(k); // generated label or search text, not a binding
      keep(e);
    } else if (ctx.transient === 'ring' || ctx.transient === 'arrange') keep(e);
  }, true);
  window.addEventListener('keyup', e => { if ((e.code || e.key) === heldPan) releasePan(); });
  // Focusing a sandbox also blurs this window. That is not dismissal of the
  // visible leader menu and must not rearm the iframe's one-shot handoff.
  window.addEventListener('blur', () => { composing = false; pending = ''; releasePan(); });
  document.addEventListener('visibilitychange', releasePan);
}
