import { ask } from '../board/connection';
import { toast } from './chrome';
import { installKeyHelp } from './describe';
import { keymap } from './host-keys';
import { viewById, viewIds } from '../views/registry';
import { openView } from '../views/switch';

export type CommandName = `wb-${string}`;
type TextArgument = { string: string; initial?: () => string; argument?: () => string | undefined };
type Spec = string | TextArgument | { optional: 'number' | 'string' };
type Handler = (() => unknown) | ((arg: number) => unknown) | ((arg: string) => unknown);
type Available = () => unknown;
type Runtime = { Ed: EdwinApi; L: EdwinLisp };
let image: Runtime | undefined;
const installed = Promise.withResolvers<Runtime>();
// A failed script/manifest fetch can precede the first click. Report it to later
// callers without leaving pre-boot actions queued or creating an unhandled rejection.
void installed.promise.catch(() => {});
export function failViewCommands(error: unknown): void { if (!image) installed.reject(error); }
// Boot declarations are drained once, before init.scm. No handlers are looked up here at dispatch.
const definitions = new Map<CommandName, (r: Runtime) => void>();
const bindings = new Set<(r: Runtime) => void>();
const available = new Map<string, Available>(); // presentation predicates, not authorization

function readArgument(Ed: EdwinApi, prompt: string, initial = '', choices?: () => string[]): Promise<string> {
  if (document.activeElement?.closest('.edwin-frame')) return Ed.readMini(prompt, initial, choices ?? (() => []), { require: !!choices });
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  ask(prompt, initial, resolve, { raw: true, cancel: () => reject(new Error('Command cancelled')) });
  return promise;
}

function register(name: CommandName, doc: string, handler: () => unknown, spec?: undefined, when?: Available): void;
function register(name: CommandName, doc: string, handler: (arg: number) => unknown, spec: string, when?: Available): void;
function register(name: CommandName, doc: string, handler: (arg: string) => unknown, spec: TextArgument, when?: Available): void;
function register(name: CommandName, doc: string, handler: (arg?: string) => unknown, spec: { optional: 'string' }, when?: Available): void;
function register(name: CommandName, doc: string, handler: (arg?: number) => unknown, spec: { optional: 'number' }, when?: Available): void;
function register(name: CommandName, doc: string, handler: Handler, spec?: Spec, when?: Available): void {
  function publish({ Ed, L }: Runtime) {
    if (L.get(name) !== undefined) throw new Error('Duplicate command: ' + name);
    const text = typeof spec === 'object' && 'string' in spec ? spec : null;
    const optional = typeof spec === 'object' && 'optional' in spec;
    const kind = optional ? spec.optional : text ? 'string' : spec ? 'number' : null;
    const interactive = text ? async () => [text.argument?.() ?? await readArgument(Ed, text.string, text.initial?.())]
      : typeof spec === 'string' ? async () => {
        const answer = (await readArgument(Ed, spec)).trim();
        return [answer === '' ? NaN : Number(answer)];
      } : '';
    L.CMD(name, interactive, kind ? (optional ? `[${kind.toUpperCase()}]` : kind.toUpperCase()) : '', doc, args => {
      let result: unknown;
      if ((!kind || optional) && !args.length) result = (handler as () => unknown)();
      else if (args.length === 1 && kind === 'number' && typeof args[0] === 'number' && Number.isFinite(args[0])) result = (handler as (n: number) => unknown)(args[0]);
      else if (args.length === 1 && kind === 'string' && typeof args[0] === 'string') result = (handler as (s: string) => unknown)(args[0]);
      else return L.signal('user-error', `${name}: expected ${kind ? (optional ? 'optional ' : '') + kind : 'no arguments'}`);
      return result instanceof Promise ? result.then(() => false) : false;
    });
    if (when) available.set(name, when);
    // Click-only commands have a typeable default too. RET distinguishes a name
    // from a longer name beginning with it. Natural shorter defaults coexist.
    Ed.defineKey(keymap('extended'), extendedKeys(name), L.intern(name));
  }
  if (image) publish(image);
  else {
    if (definitions.has(name)) throw new Error('Duplicate command: ' + name);
    definitions.set(name, publish);
  }
}
const extendedKeys = (name: string) => [...name.slice(3), 'RET'].join(' ');

export const viewCommands = {
  get ready() { return !!image; },
  register,
  bind(map: string, keys: string, name: CommandName): void {
    const publish = ({ Ed, L }: Runtime) => { Ed.defineKey(keymap(map), keys, L.intern(name)); };
    if (image) publish(image); else bindings.add(publish);
  },
  async run(name: string, value?: number | string): Promise<void> {
    const { L } = image ?? await installed.promise;
    const cmd = L.intern(name), f = L.fnOrNull(cmd);
    if (!f || f.interactive === undefined) throw new Error('Not an Edwin command: ' + name);
    L.resetOps();
    // Do not yield browser activation between a click/key and a no-arg action.
    if (value !== undefined) await L.call(name, [value]);
    else if (f.interactive === '' && f.where !== 'server') await L.apply(cmd, []);
    else await L.call('call-interactively', [cmd]);
  },
  items(): PaletteItem[] {
    if (!image) return [];
    const { L } = image;
    return L.commandNames().filter(n => !available.has(n) || available.get(n)!()).map(name => ({
      k: 'command', cmd: true, name, l: commandLabel(name),
    }));
  },
};

function commandLabel(name: string): string {
  const L = image!.L, sym = L.intern(name), id = L.prop(sym, 'wb-view-id');
  if (typeof id === 'string') return 'View: ' + (viewById(id)?.title ?? id);
  return name.startsWith('wb-') ? L.fnOrNull(sym)?.doc || name : name;
}

// Remove only our own binding. A user may have redefined this key (or a prefix).
// Drop empty private prefix maps as well: artifact destinations can come and go.
function unbind(r: Runtime, map: EdwinKeymap, sequence: string, binding: unknown) {
  const parts = r.Ed.kbd(sequence).split(' ');
  const parents: [EdwinKeymap, string][] = [];
  for (const k of parts.slice(0, -1)) {
    const next = map.map.get(k);
    if (!(next instanceof r.Ed.Keymap)) return;
    parents.push([map, k]); map = next;
  }
  const k = parts.at(-1)!;
  if (map.map.get(k) !== binding) return;
  map.map.delete(k);
  while (parents.length && !map.name && !map.parent && !map.map.size) {
    const [parent, key] = parents.pop()!; parent.map.delete(key); map = parent;
  }
}

export function registerViewDestination(id: ViewName, keys: string): () => void {
  const name = `wb-view-${id}` as const;
  register(name, 'View: ' + viewById(id)!.title, () => openView(id));
  const install = ({ Ed, L }: Runtime) => {
    const cmd = L.intern(name);
    L.put(cmd, 'wb-view-id', id);
    Ed.defineKey(keymap('views'), keys, cmd);
  };
  if (image) install(image); else bindings.add(install);
  return () => {
    if (!image) { definitions.delete(name); bindings.delete(install); return; }
    const { L } = image, cmd = L.intern(name);
    unbind(image, keymap('views'), keys, cmd);
    unbind(image, keymap('extended'), extendedKeys(name), cmd);
    if (L.prop(cmd, 'wb-view-id') === id) L.set(name, undefined);
  };
}

// The switcher is a projection of the live map, including a user's replacements.
// Follow symbolic prefix maps and inherited bindings just as lookupWith does.
export function viewChoices(): PaletteItem[] {
  if (!image) return [];
  const { Ed, L } = image, choices = new Map<unknown, PaletteItem>(), seen = new Set<EdwinKeymap>();
  function walk(map: EdwinKeymap) {
    if (seen.has(map)) return;
    seen.add(map);
    const keys = new Set<string>(), chain = new Set<EdwinKeymap>();
    for (let m: EdwinKeymap | null = map; m && !chain.has(m); m = m.parent) {
      chain.add(m);
      for (const k of m.map.keys()) keys.add(k);
    }
    for (const key of keys) {
      const def = Ed.lookupIn(map, [key]);
      if (def instanceof Ed.Keymap) { walk(def); continue; }
      const fn = L.fnOrNull(def);
      if (!fn || fn.interactive === undefined || choices.has(fn)) continue;
      const name = L.cmdName(def), id = L.prop(def, 'wb-view-id');
      if (typeof id === 'string' && !viewById(id)) continue;
      const l = typeof id === 'string' ? viewById(id)!.title : fn.doc || name;
      if (def instanceof L.Sym) choices.set(fn, { k: 'view', name, l, s: typeof id === 'string' ? id : '' });
      else choices.set(fn, { k: 'view', l, run: () => L.call('call-interactively', [def]) });
    }
  }
  walk(keymap('views'));
  return [...choices.values()];
}

/** DOM action boundary. Programmatic callers use the rejecting run() operation. */
export function runCommand(name: string, value?: number | string): void {
  void viewCommands.run(name, value).catch(e => toast(e instanceof Error ? e.message : String(e)));
}

// Edwin represents pairs, symbols and the empty list by identity, not by JSON shape.
// Count traversed cells (including repeated visits) so cycles and shared trees are bounded.
function decodeTarget(L: EdwinLisp, target: unknown): JsonObject {
  const bad = (why: string): never => L.signal('user-error', 'wb-open-view: ' + why);
  let cells = 512, chars = 16384;
  function string(s: string): string {
    if ((chars -= s.length) < 0) bad('target text too large');
    return s;
  }
  function each(xs: unknown, visit: (item: unknown) => void) {
    while (xs !== L.NIL) {
      if (!(xs instanceof L.Pair)) return bad('expected a proper list');
      if (--cells < 0) bad('target too large or cyclic');
      visit(xs.car); xs = xs.cdr;
    }
  }
  function record(xs: unknown, depth: number): JsonObject {
    const result: JsonObject = {};
    each(xs, pair => {
      if (!(pair instanceof L.Pair)) return bad('expected an association list');
      const key = pair.car instanceof L.Sym ? pair.car.name : pair.car;
      if (typeof key !== 'string' || !key || key === '__proto__' || key === 'prototype' || key === 'constructor') return bad('invalid association key');
      string(key);
      if (Object.hasOwn(result, key)) bad('duplicate association key');
      result[key] = value(pair.cdr, depth + 1);
    });
    return result;
  }
  function value(x: unknown, depth: number): JsonValue {
    if (depth > 16) bad('target nested too deeply');
    if (typeof x === 'string') return string(x);
    if (typeof x === 'boolean' || (typeof x === 'number' && Number.isFinite(x))) return x;
    if (x === L.NIL) return [];
    if (!(x instanceof L.Pair)) return bad('expected a string, finite number, boolean, list or alist');
    // In a value position, symbol keys distinguish an alist from a list of lists of strings.
    if (x.car instanceof L.Pair && x.car.car instanceof L.Sym) return record(x, depth);
    const list: JsonValue[] = [];
    each(x, item => list.push(value(item, depth + 1)));
    return list;
  }
  return record(target, 0);
}

export function installViewCommands(L: EdwinLisp, Ed: EdwinApi): void {
  if (image?.L === L) return;
  installKeyHelp(L, Ed);
  Ed.defineKey(keymap('global'), 'C-h k', L.intern('describe-key'));
  Ed.defineKey(keymap('global'), 'C-h c', L.intern('describe-key-briefly'));
  L.CMD('wb-open-view', async () => [await readArgument(Ed, 'Open Workbench view: ', '', viewIds)], 'VIEW [TARGET]',
    'Ask this Workbench tab to open VIEW, optionally on a TARGET alist. Return #t when dispatched; the board reports navigation errors.', args => {
      const [view, target] = args;
      if (args.length < 1 || args.length > 2 || typeof view !== 'string' || !view || view.length > 1024) return L.signal('user-error', 'wb-open-view expects a view name and optionally a target alist');
      const data = args.length === 2 ? decodeTarget(L, target) : undefined;
      // Like Edwin’s open-page, this is a request from synchronous Scheme. Do not hand a JS Promise
      // to the evaluator (which may discard it in a begin). openView itself displays any rejection.
      void openView(view, data).catch(() => {});
      return true;
    });
  Ed.defineKey(keymap('extended'), extendedKeys('wb-open-view'), L.intern('wb-open-view'));
  const runtime = { L, Ed };
  for (const publish of definitions.values()) publish(runtime);
  for (const bind of bindings) bind(runtime);
  definitions.clear(); bindings.clear();
  image = runtime;
  installed.resolve(runtime);
}
