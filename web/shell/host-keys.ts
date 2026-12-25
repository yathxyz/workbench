import { S } from '../core/state';
import { toast } from '../core/toast';

// The Scheme environment owns the maps. Keep only the names Workbench exposes in Help.
const names = new Set<string>();
export const keymapNames = () => [...names];
export function keymap(name: string): EdwinKeymap {
  const { Ed, L } = window, symbol = `wb-${name}-map`, found = L.get(symbol);
  names.add(name);
  if (found instanceof Ed.Keymap) return found;
  const map = new Ed.Keymap(symbol);
  L.set(symbol, map);
  return map;
}

export const LEADERS: Record<LeaderName, { label: string; key: string }> = { 'C-SPC': { label: 'Ctrl-Space', key: 'C-SPC' }, 'C-M-SPC': { label: 'Ctrl-Alt-Space', key: 'C-M-SPC' }, 'F1': { label: 'F1', key: '<f1>' } };
export const isLeaderName = (name: unknown): name is LeaderName => typeof name === 'string' && Object.hasOwn(LEADERS, name);
export function leaderName(): LeaderName { const name = S?.leader; return isLeaderName(name) ? name : 'C-SPC'; }
export const leaderKeyName = () => LEADERS[leaderName()].key;

const SHIFT_DIGIT = ')!@#$%^&*(';
export const macKeys = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);

// Physical host input only. Edwin's kbd strips s-, so use ordinary named events for Super.
// AltGraph and composing input are data, never Ctrl+Alt shortcuts.
export function keyName(e: KeyboardEvent): string | null {
  const { Ed } = window;
  if (!Ed?.keyName || !e.key || e.key === 'Dead' || e.isComposing || e.keyCode === 229 || e.getModifierState('AltGraph')) return null;
  const { ctrlKey: ctrl, altKey: alt, metaKey: meta, shiftKey: shift, code, key } = e;
  if (ctrl || alt || meta) {
    // Edwin normally uses the letter position. Keep a typed Latin layout such as Dvorak
    // and use the position only when Option/the layout produced a different symbol.
    const letter = /^[a-z]$/i.test(key) ? key.toLowerCase() : [...key].length === 1 && /^Key[A-Z]$/.test(code) ? code[3].toLowerCase() : null;
    const mods = (ctrl ? 'C-' : '') + (alt ? 'M-' : '');
    if (meta) {
      // Reuse Edwin's physical decoder for special and punctuation keys; only the
      // resulting event name is host-specific because native Edwin leaves Cmd alone.
      const base = letter ?? Ed.keyName({ key, code, shiftKey: shift, ctrlKey: false, altKey: true, metaKey: false })?.replace(/^M-(S-)?/, '');
      if (!base) return null;
      const name = base.startsWith('<') && base.endsWith('>') ? base.slice(1, -1) : base;
      return mods + `<super-${shift && (letter || base.length > 1) ? 'shift-' : ''}${name.toLowerCase()}>`;
    }
    if (letter) return Ed.kbd(mods + (shift ? ctrl ? 'S-' + letter : letter.toUpperCase() : letter));
  }
  const k = Ed.keyName(e);
  if (shift && k && /(?:^|-)(RET|DEL|ESC|SPC)$/.test(k) && !k.includes('S-')) return k.replace(/(?:RET|DEL|ESC|SPC)$/, 'S-$&');
  return k;
}

const LABEL: Record<string, string> = { RET: 'Enter', TAB: 'Tab', SPC: 'Space', ESC: 'Esc', DEL: 'Backspace', '<deletechar>': 'Delete', '<left>': '←', '<right>': '→', '<up>': '↑', '<down>': '↓',
  '<prior>': 'PageUp', '<next>': 'PageDown', '<home>': 'Home', '<end>': 'End' };
const MOD_LABEL: Record<string, string> = { C: 'Ctrl-', M: 'Alt-', S: 'Shift-' };
export function label(sequence: string): string {
  if (sequence.includes(' ')) return sequence.split(' ').map(label).join(' ');
  let out = '', key = sequence;
  while (/^[CMS]-.+/.test(key)) { out += MOD_LABEL[key[0]]; key = key.slice(2); }
  const superKey = /^<super-(shift-)?(.+)>$/.exec(key);
  if (superKey) {
    out += superKey[1] ? 'Cmd-Shift-' : 'Cmd-';
    key = superKey[2];
    if (LABEL[key.toUpperCase()]) key = key.toUpperCase();
  }
  if (LABEL[key]) return out + LABEL[key];
  if (/^<f\d+>$/.test(key)) return out + 'F' + key.slice(2, -1);
  if (out && key.length === 1) {
    const digit = SHIFT_DIGIT.indexOf(key);
    return out + (digit >= 0 ? 'Shift-' + digit : key.toUpperCase());
  }
  return out + key;
}

let installedLeader: { root: EdwinKeymap; key: string; map: EdwinKeymap; previous: unknown } | undefined;
export function frLeaderBind() {
  const { Ed, L } = window, root = L?.get('global-map'), key = leaderKeyName();
  if (!Ed || !(root instanceof Ed.Keymap) || (installedLeader?.root === root && installedLeader.key === key)) return;
  const old = installedLeader;
  if (old && old.root.map.get(old.key) === old.map) Ed.defineKey(old.root, old.key, old.previous ?? false);
  const map = keymap('leader');
  installedLeader = { root, key, map, previous: root.map.get(key) };
  Ed.defineKey(root, key, map);
}

export function leaderMap(): EdwinKeymap | undefined {
  const { Ed, L } = window, root = L?.get('global-map');
  if (!Ed || !(root instanceof Ed.Keymap)) return;
  const binding = Ed.lookupIn(root, [leaderKeyName()]);
  if (binding instanceof Ed.Keymap) return binding;
}

// Edwin releases the leader DOM event, including synthetic events. Dispatch the native definition it displaced
// instead, using the editor's active mode maps first (e.g. Evil insert state), not the Workbench lookup stack.
export function passLeaderToEdwin(target: HTMLElement) {
  const { Ed } = window, installed = installedLeader;
  const frame = Ed.E.frames.find(frame => frame.root.contains(target));
  if (!frame || !installed) return;
  const key = installed.key, maps = Ed.activeMaps(frame.buffer), index = maps.indexOf(installed.root);
  if (index >= 0) {
    const native = new Ed.Keymap();
    native.parent = installed.root.parent;
    if (installed.previous !== undefined) native.map.set(key, installed.previous);
    maps[index] = native;
  }
  const binding = Ed.lookupWith(maps, key);
  if (procedure(binding)?.interactive !== undefined) void Ed.runCommand(binding, key);
}

interface Invocation { event: KeyboardEvent; target?: HTMLElement | null; pass: boolean }
let input: Invocation | undefined;
export const keyEvent = () => input?.event;
export const fromLeader = () => input?.target !== undefined;
export const leaderTarget = () => input?.target ?? document.activeElement as HTMLElement | null;
export function passKey() { if (input) input.pass = true; }

// Host commands have no implicit text frame: Ed.runCommand would take an undo snapshot
// of the last selected buffer. Use the same Scheme procedure for keys, buttons and M-x,
// keeping an argument-free local call synchronous for clipboard/fullscreen activation.
export function callCommand(L: EdwinLisp, binding: unknown, proc: NonNullable<ReturnType<EdwinLisp['fnOrNull']>>, value?: string | number): unknown {
  L.resetOps();
  if (value !== undefined) return L.apply(binding, [value]);
  return proc.interactive === '' && proc.where !== 'server' ? L.apply(binding, []) : L.call('call-interactively', [binding]);
}

export function invoke(binding: unknown, event: KeyboardEvent, target?: HTMLElement | null): boolean {
  const { L } = window;
  const proc = procedure(binding);
  if (!proc || proc.interactive === undefined) return false;
  const previous = input, current = { event, target, pass: false };
  input = current;
  const report = (e: unknown) => toast('Edwin: ' + (e instanceof Error ? e.message : String(e)));
  try {
    const result = callCommand(L, binding, proc);
    if (result instanceof Promise) void result.catch(report);
  } catch (e) { report(e); } finally { input = previous; }
  return !current.pass;
}

interface KeyRow { keys: string; key: string; label: string; cmd?: string }
export function* entries(map: EdwinKeymap) {
  const { Ed } = window, seen = new Set<string>(), parents = new Set<EdwinKeymap>();
  for (let m: EdwinKeymap | null = map; m && !parents.has(m); m = m.parent) {
    parents.add(m);
    for (const [key] of m.map) {
      if (seen.has(key)) continue;
      seen.add(key);
      yield [key, Ed.lookupIn(map, [key])] as const;
    }
  }
}

export function procedure(binding: unknown) {
  const { L } = window;
  return typeof binding === 'function' || binding instanceof L.Sym ? L.fnOrNull(binding) : null;
}

export function rows(map: string | EdwinKeymap): KeyRow[] {
  const { Ed, L } = window;
  if (!Ed || !L) return [];
  const source = typeof map === 'string' ? L.get(`wb-${map}-map`) : map;
  if (!(source instanceof Ed.Keymap)) return [];
  const result: KeyRow[] = [];
  for (const [key, binding] of entries(source)) {
    const keys = label(key);
    if (binding instanceof Ed.Keymap) result.push({ keys, key, label: binding.name?.replace(/^wb-|\-map$/g, '') || 'Prefix' });
    else {
      const proc = procedure(binding);
      if (proc?.interactive === undefined) continue;
      const cmd = L.cmdName(binding);
      result.push({ keys, key, cmd, label: proc.doc || cmd });
    }
  }
  return result;
}
