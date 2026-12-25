import { RING } from '../board/persistence';
import { setSpaceHeld } from '../canvas/input';
import { $ } from '../core/dom';
import { viewport } from '../core/state';
import { FOCUS } from '../places/focus';
import { OVW, ovwClose, ovwType } from '../places/overview';
import { ringDone } from '../places/ring';
import { ARR, arrangeDone, HINTS, hintsClose, hintsType, LEADER, leaderClose, leaderCurrent, leaderKey, leaderOpen } from './actions';
import { cancelKeyDescription, readDescriptionKey } from './describe';
import { entries, invoke, keyEvent, keymapNames, keyName, label, leaderKeyName, leaderMap, macKeys, passKey, procedure } from './host-keys';
import { advanceViewFocusIntent, VIEW, viewNavigation } from '../views/visit';

// These DOM boundaries express ownership, not Workbench command bindings. In particular, keep
// text editing and browser shortcuts native even when a lower layer binds the same character.
const EDITOR_SHORTCUTS = /^(C-k|C-S-p|C-j|C-`|<super-k>|<super-shift-p>|<super-j>|C-M-[\[\]]|M-b|M-[1-8)!@#$%^&*(])$/;
const BROWSER_SHORTCUTS = /^(?:C-(?:[wtnqlrf]|S-[wtnr]|(?:S-)?TAB|<prior>|<next>)|<super-(?:shift-)?(?:[wtnqlrf]|tab)>|(?:C-)?(?:S-)?<f5>|<f(?:3|6|11|12)>|S-<f10>)$/;
export const browserOwnsKey = (key: string) => BROWSER_SHORTCUTS.test(key) || (key === '<f1>' && leaderKeyName() !== key);

function clipboardOwnsKey({ key, ctrlKey, metaKey, altKey, shiftKey }: KeyboardEvent): boolean {
  if (altKey) return false;
  if (!macKeys && !metaKey && ((key === 'Insert' && ctrlKey !== shiftKey) || (key === 'Delete' && shiftKey && !ctrlKey))) return true;
  return (macKeys ? metaKey && !ctrlKey : ctrlKey && !metaKey) && (shiftKey ? /^[vV]$/.test(key) : /^[cCxXvV]$/.test(key));
}

const CONTROL = 'button, a[href], summary, input:is([type=button], [type=submit], [type=reset], [type=image], [type=file], [type=checkbox], [type=radio])';
const EDITABLE = 'input, textarea, select, [contenteditable]:not([contenteditable="false"])';
const COMPOSER = '.ag-in > textarea';
const FIELD_RETURN = `#g-q, #rg-filter, #rv-typein, ${COMPOSER}, [data-keymap="card-title"]`;
const FOCUS_STEP = /^(?:S-)?TAB$/;
const ACTIVATE = /^(?:S-)?(?:RET|SPC)$/;
const TEXT_MOVEMENT = /^(?:[CMS]-)*(?:DEL|<(?:super-(?:shift-)?)?(?:left|right|up|down|home|end|prior|next|del|deletechar|insert)>)$/;
const MAC_TEXT_EDITING = /^<super-(?:a|z|shift-z)>$/;
const CTRL_TEXT_EDITING = /^C-(?:a|z|y|S-z)$/;
const TEXT_CHARACTER = /^(?:SPC|S-SPC|.)$/u;
type KeyInterior = 'term' | 'edwin' | 'frame' | 'pdf' | 'text' | 'control' | null;

function activeKeyTarget() {
  const active = document.activeElement as HTMLElement | null;
  // A native dialog can already be closed while the browser is still restoring its old focus.
  return active?.closest('[hidden], dialog:not([open])') ? document.body : active;
}

export function keyInterior(a: Element | null = activeKeyTarget()): KeyInterior {
  if (!a || a === document.body || a === document.documentElement || a === viewport) return null;
  if (a.closest('.xterm')) return 'term';
  if (a.closest('.edwin-frame')) return 'edwin';
  if (a.tagName === 'IFRAME') return 'frame';
  if (a.matches('.pdf-pages')) return 'pdf';
  if (a.closest(CONTROL)) return 'control';
  if (a.closest(EDITABLE)) return 'text';
  return null;
}

export interface KeyOwner {
  active: HTMLElement | null;
  modal: HTMLElement | null;
  foreground: Element | null;
  transient: 'palette' | 'dialog' | 'hints' | 'arrange' | 'overview' | 'ring' | null;
  interior: KeyInterior;
  view: ViewName;
  navigation: number;
  place: 'tab' | 'board';
}

function nativeFocusOwnsKey(key: string, { interior, active, transient }: KeyOwner, leading = false): boolean {
  if (interior === 'control') {
    return FOCUS_STEP.test(key) || ACTIVATE.test(key) || (active!.matches('input[type=radio]') && TEXT_MOVEMENT.test(key));
  }
  if (interior !== 'text') return false;
  if (FOCUS_STEP.test(key) || (macKeys ? MAC_TEXT_EDITING : CTRL_TEXT_EDITING).test(key)) return true;
  if (active!.matches('select')) {
    return ACTIVATE.test(key) || TEXT_MOVEMENT.test(key) || TEXT_CHARACTER.test(key) || key === 'ESC' || key === '<f4>' ||
      (key === 'C-SPC' && active!.matches('[multiple]'));
  }
  // The palette explicitly owns result navigation, and only the dedicated fields own ordinary Return.
  const palette = transient === 'palette' && active!.id === 'pal-in';
  if (TEXT_MOVEMENT.test(key)) return !(palette && (key === '<up>' || key === '<down>'));
  if (key === 'RET') return !leading && !palette && !active!.matches(FIELD_RETURN);
  return key === 'S-RET' || (!leading && TEXT_CHARACTER.test(key));
}

export function keyContext(): KeyOwner {
  const active = activeKeyTarget(), interior = keyInterior(active);
  const modal = $('dialog:modal'), foreground = modal || active?.closest('.overlay:not([hidden])') || $('.overlay:not([hidden])');
  const transient = foreground ? (foreground.id === 'palette' ? 'palette' : 'dialog')
    : interior && interior !== 'control' ? null
    : HINTS.on ? 'hints' : ARR.on ? 'arrange' : OVW.on ? 'overview' : RING.on ? 'ring' : null;
  return { active, modal, foreground, transient, interior, view: VIEW, navigation: viewNavigation, place: FOCUS.cur ? 'tab' : 'board' };
}

export const sameKeyView = (a: KeyOwner, b: KeyOwner) => a.view === b.view && a.navigation === b.navigation;
export const sameKeyOwner = (a: KeyOwner, b: KeyOwner) =>
  sameKeyView(a, b) && a.active === b.active && a.foreground === b.foreground && a.transient === b.transient && a.place === b.place;

// Foreground prompt, then focused interior or a board transient, view, place and global.
// Terminal/iframe/Edwin editors never inherit the board maps.
export function activeKeymaps(key?: string, ctx = keyContext()): EdwinKeymap[] {
  const { Ed, L } = window, maps: EdwinKeymap[] = [];
  if (!Ed || !L || ctx.modal) return maps;
  const add = (name: string) => {
    const map = L.get(`wb-${name}-map`);
    if (map instanceof Ed.Keymap) maps.push(map);
  };
  const { transient, interior, view, place, active: a } = ctx;
  if (key && nativeFocusOwnsKey(key, ctx)) return maps;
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
    else if (a?.matches('#at-find')) add('agent-tree-find');
    else if (a?.matches('#tk-brain-quick')) add('tasks-quick');
    else if (a?.matches('#rv-typein')) add('review-typein');
    else if (a?.matches(COMPOSER)) {
      if (a.closest('#mesh-detail')) add('agents-composer');
      add('agent-composer'); return maps;
    }
    const named = a?.closest<HTMLElement>('[data-keymap]')?.dataset.keymap;
    if (named === 'card-title' || named === 'web-address' || named === 'shape-label') add(named);
    if (key === 'RET') return maps;
    add('text');
    if (!key || EDITOR_SHORTCUTS.test(key)) add('global');
    return maps;
  }
  if (interior === 'pdf') {
    add('pdf');
    if (!key || EDITOR_SHORTCUTS.test(key)) add('global');
    return maps;
  }
  if (a?.matches('#mesh-grip')) add('mesh-grip');
  if (view === 'agents' && $('#agent-tree:not([hidden])')) add('agent-tree');
  else if (view !== 'editor-layout') add(view);
  add(place); add('global');
  return maps;
}

export function lookupHostBinding(maps: EdwinKeymap[], sequence: string, ctx: KeyOwner): unknown {
  const { Ed, L } = window;
  if (!maps.length) return;
  if (!ctx.transient && ctx.interior === 'term') {
    if (sequence !== 'C-`') return;
    const binding = Ed.lookupWith(maps, sequence);
    // The released xterm chord may perform the dock action, but it never starts a host prefix.
    const dock = L.fnOrNull(L.get('wb-dock-toggle'));
    if (dock && L.fnOrNull(binding) === dock) return binding;
    return;
  }
  if (!ctx.transient && ctx.interior === 'pdf') {
    const local = maps[0] === L.get('wb-pdf-map') ? maps[0] : null;
    if (maps.length === 1 && local) return Ed.lookupWith(maps, sequence);
    // Only the PDF map can start or complete a sequence here. Explicit global gestures are single-key.
    if (!sequence.includes(' ')) {
      const binding = Ed.lookupWith(maps, sequence);
      if (binding !== Ed.PREFIX) return binding;
    }
    if (local) return Ed.lookupWith([local], sequence);
    return;
  }
  return Ed.lookupWith(maps, sequence);
}

export function shortcuts(commands: Iterable<string>): Map<string, string> {
  const result = new Map<string, string>(), { Ed, L } = window;
  if (!Ed || !L) return result;
  const wanted = new Map<object, string[]>();
  for (const command of commands) {
    const proc = procedure(L.intern(command));
    if (proc?.interactive === undefined) continue;
    const aliases = wanted.get(proc);
    if (aliases) aliases.push(command); else wanted.set(proc, [command]);
  }
  if (!wanted.size) return result;

  const extended = L.get('wb-extended-map'), deferred: [EdwinKeymap, string][] = [];
  type Root = [EdwinKeymap, string];
  const walk = (roots: Root[], checkActive = false, deferExtended = true) => {
    const seen = new Set<EdwinKeymap>();
    for (let i = 0; i < roots.length && wanted.size; i++) {
      const [map, prefix] = roots[i];
      if (seen.has(map)) continue;
      seen.add(map);
      for (const [key, binding] of entries(map)) {
        const seq = prefix ? prefix + ' ' + key : key;
        if (binding instanceof Ed.Keymap) {
          (deferExtended && binding === extended ? deferred : roots).push([binding, seq]);
          continue;
        }
        const proc = procedure(binding);
        if (!proc) continue;
        const aliases = wanted.get(proc);
        if (!aliases) continue;
        const parts = seq.split(' ');
        if (parts.some(browserOwnsKey)) continue;
        if (checkActive) {
          const scope = activeKeymaps(parts[0]);
          let prefix = parts[0], i = 1;
          while (i < parts.length && Ed.lookupWith(scope, prefix) === Ed.PREFIX) prefix += ' ' + parts[i++];
          if (i !== parts.length || procedure(Ed.lookupWith(scope, prefix)) !== proc) continue;
        }
        const keys = label(seq);
        for (const alias of aliases) result.set(alias, keys);
        wanted.delete(proc);
      }
    }
  };
  const active = activeKeymaps();
  walk(active.map(map => [map, '']), true);
  if (wanted.size) {
    const other: Root[] = [];
    for (const name of keymapNames()) {
      if (name === 'extended' || name === 'views' || name.startsWith('leader')) continue;
      const map = L.get(`wb-${name}-map`);
      if (map instanceof Ed.Keymap && !active.includes(map)) other.push([map, '']);
    }
    walk(other);
  }
  const leader = wanted.size && leaderMap();
  if (leader) walk([[leader, leaderKeyName()]]);
  if (wanted.size) walk(deferred, false, false);
  return result;
}

let heldPan: string | null = null;
export function holdPan() {
  const e = keyEvent();
  if (!e) return;
  heldPan = e.code || e.key; setSpaceHeld(true); passKey();
}

function releasePan() { if (heldPan !== null) { heldPan = null; setSpaceHeld(false); } }
function keep(e: KeyboardEvent) { e.preventDefault(); e.stopPropagation(); }

let pending: { sequence: string; first: string; owner: KeyOwner; expires: number } | null = null;
function clearPrefix() { pending = null; cancelKeyDescription(); }
function cancelKeySequences() { clearPrefix(); leaderClose(); }

export function cancelBoardTransients() {
  if (!(HINTS.on || ARR.on || OVW.on || RING.on)) return false;
  if (HINTS.on) hintsClose();
  if (ARR.on) arrangeDone(true);
  if (OVW.on) ovwClose();
  if (RING.on) ringDone(false);
  return true;
}

export function cancelKeySurface() {
  cancelKeySequences(); cancelBoardTransients(); releasePan();
}

export function registerKeyboard(): void {
  let composing = false;
  // Capture before the target handles it, even when it prevents native focus. Do not use
  // focusin for view intents: automatic pane/card focus is part of navigation.
  window.addEventListener('pointerdown', e => { cancelKeySequences(); if (e.isTrusted) advanceViewFocusIntent(); }, true);
  window.addEventListener('focusin', () => {
    clearPrefix();
    const ctx = keyContext();
    leaderCurrent(ctx);
    if (ctx.foreground || ctx.active !== document.body) cancelBoardTransients();
  }, true);
  window.addEventListener('focusout', () => {
    composing = false; releasePan();
    clearPrefix();
    if (!LEADER.artifact) leaderClose();
  }, true);
  window.addEventListener('compositionstart', () => { composing = true; cancelKeySequences(); }, true);
  window.addEventListener('compositionend', () => { composing = false; }, true);
  window.addEventListener('keydown', (e: KeyboardEvent) => {
    if (e.isTrusted && e.key === 'Tab') advanceViewFocusIntent();
    const Ed = window.Ed;
    if (LEADER.pass || composing || !Ed?.lookupWith) return;
    let ctx = keyContext();
    if (pending && (!sameKeyOwner(pending.owner, ctx) || pending.expires && performance.now() > pending.expires)) pending = null;
    if ((ctx.foreground || (ctx.interior && ctx.interior !== 'control')) && cancelBoardTransients()) ctx = keyContext();
    const leading = leaderCurrent(ctx);
    if (ctx.modal || ctx.interior === 'frame') return;
    const k = keyName(e);
    if (!k) return;
    const leader = !ctx.foreground && k === leaderKeyName() && leaderMap();
    const composer = ctx.interior === 'text' && ctx.active!.matches(COMPOSER);
    const clipboard = clipboardOwnsKey(e);
    const copyPrefix = clipboard && k === 'C-c' && composer && !leading;
    // Let a live composer prefix resolve a plain second key before treating it as text.
    // An unbound continuation still falls back to native typing below.
    const composerContinuation = composer && !!pending;
    if (browserOwnsKey(k) || (k === '<f1>' && !leader) || (clipboard && !copyPrefix) || nativeFocusOwnsKey(k, ctx, leading || composerContinuation)) {
      cancelKeySequences(); return;
    }
    // Edwin's interactive key reader (describe-key, global-set-key, …) must see the
    // actual sequence, including the leader event its ordinary frame input releases.
    if (!ctx.foreground && Ed.E.prompt != null && ctx.interior === 'edwin') { keep(e); Ed.feedKey(k); return; }
    if (readDescriptionKey(k, ctx)) { keep(e); return; }
    if ((leading || leader) && e.repeat) { keep(e); return; }
    if (leading) { keep(e); leaderKey(k, e, ctx); return; }
    if (leader) { pending = null; keep(e); leaderOpen(leader); return; }

    if (copyPrefix && !e.repeat) pending = null;
    const first = pending?.first ?? k;
    const maps = activeKeymaps(first, ctx), sequence = pending ? pending.sequence + ' ' + k : k;
    if (pending && e.repeat) { if (!composer) keep(e); return; }
    if (pending && !composer && (k === 'ESC' || k === 'C-g')) { pending = null; keep(e); return; }
    const binding = lookupHostBinding(maps, sequence, ctx);
    if (copyPrefix && binding !== Ed.PREFIX) return;
    if (binding === Ed.PREFIX) {
      // Ctrl+C still copies selected composer text, even when it begins an edit chord.
      const copy = composer && sequence === 'C-c';
      if (!e.repeat) pending = { sequence, first, owner: ctx, expires: copy ? performance.now() + 1500 : 0 };
      if (!copy) keep(e);
      return;
    }
    const continued = !!pending;
    pending = null;
    if (binding !== undefined) { if (invoke(binding, e)) keep(e); return; }
    if (continued) {
      // In an editable composer, a stray second key still acts as ordinary text/input.
      if (!composer || invoke(lookupHostBinding(activeKeymaps(k, ctx), k, ctx), e)) keep(e);
      return;
    }
    if ((ctx.transient === 'hints' || ctx.transient === 'overview') && [...k].length === 1) {
      (ctx.transient === 'hints' ? hintsType : ovwType)(k); // generated label or search text, not a binding
      keep(e);
    }
  }, true);
  window.addEventListener('keyup', e => { if ((e.code || e.key) === heldPan) releasePan(); });
  // Focusing a sandbox also blurs this window. That is not dismissal of the
  // visible leader menu and must not rearm the iframe's one-shot handoff.
  window.addEventListener('blur', () => {
    composing = false; clearPrefix(); releasePan();
    if (!LEADER.artifact) leaderClose();
    if (document.activeElement?.tagName === 'IFRAME') cancelBoardTransients();
  });
  document.addEventListener('visibilitychange', () => { if (document.hidden) cancelKeySurface(); });
  window.addEventListener('pagehide', cancelKeySurface);
}
