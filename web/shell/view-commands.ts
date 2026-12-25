import { toast } from '../core/toast';
import { ask, type AskChoices } from './ask';
import { callCommand, keymap } from './host-keys';
import { viewById, type BoardView, type ViewContext } from '../views/registry';
import { VIEW, viewNavigation } from '../views/visit';

export type CommandName = `wb-${string}`;
type TextArgument = { string: string; initial?: () => string; argument?: () => string | undefined };
type Spec = string | TextArgument | { optional: 'number' | 'string' };
type Handler = (() => unknown) | ((arg: number) => unknown) | ((arg: string) => unknown);
type Available = () => unknown;
type Runtime = { Ed: EdwinApi; L: EdwinLisp };
type Dispose = () => void;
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

export function readArgument(Ed: EdwinApi, prompt: string, initial = '', choices?: AskChoices): Promise<string> {
  if (document.activeElement?.closest('.edwin-frame')) return Ed.readMini(prompt, initial, choices?.read ?? (() => []), { require: !!choices });
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  ask(prompt, initial, resolve, { raw: true, choices, cancel: () => reject(new Error('Command cancelled')) });
  return promise;
}

function register(name: CommandName, doc: string, handler: () => unknown, spec?: undefined, when?: Available, scope?: ViewName): Dispose;
function register(name: CommandName, doc: string, handler: (arg: number) => unknown, spec: string, when?: Available, scope?: ViewName): Dispose;
function register(name: CommandName, doc: string, handler: (arg: string) => unknown, spec: TextArgument, when?: Available, scope?: ViewName): Dispose;
function register(name: CommandName, doc: string, handler: (arg?: string) => unknown, spec: { optional: 'string' }, when?: Available, scope?: ViewName): Dispose;
function register(name: CommandName, doc: string, handler: (arg?: number) => unknown, spec: { optional: 'number' }, when?: Available, scope?: ViewName): Dispose;
function register(name: CommandName, doc: string, handler: Handler, spec?: Spec, when?: Available, scope?: ViewName): Dispose {
  let remove: Dispose | undefined, live = true;
  const inScope = () => scope === undefined || (VIEW === scope && !!viewById(scope));
  const checkScope = (origin = viewNavigation) => {
    if (!live) throw new Error('Command is no longer mounted: ' + name);
    if (scope !== undefined && (!inScope() || origin !== viewNavigation))
      throw new Error(`Open ${viewById(scope)?.title ?? scope} to use this command.`);
  };
  function publish(runtime: Runtime) {
    const { Ed, L } = runtime;
    if (L.get(name) !== undefined) throw new Error('Duplicate command: ' + name);
    const text = typeof spec === 'object' && 'string' in spec ? spec : null;
    const optional = typeof spec === 'object' && 'optional' in spec;
    const kind = optional ? spec.optional : text ? 'string' : spec ? 'number' : null;
    const prompt = text?.string ?? (typeof spec === 'string' ? spec : undefined);
    const interactive = prompt === undefined ? '' : async () => {
      checkScope();
      const origin = viewNavigation;
      const input = text?.argument?.() ?? await readArgument(Ed, prompt, text?.initial?.());
      checkScope(origin);
      return [text ? input : input.trim() === '' ? NaN : Number(input)];
    };
    L.CMD(name, interactive, kind ? (optional ? `[${kind.toUpperCase()}]` : kind.toUpperCase()) : '', doc, args => {
      checkScope();
      let result: unknown;
      if ((!kind || optional) && !args.length) result = (handler as () => unknown)();
      else if (args.length === 1 && kind === 'number' && typeof args[0] === 'number' && Number.isFinite(args[0])) result = (handler as (n: number) => unknown)(args[0]);
      else if (args.length === 1 && kind === 'string' && typeof args[0] === 'string') result = (handler as (s: string) => unknown)(args[0]);
      else return L.signal('user-error', `${name}: expected ${kind ? (optional ? 'optional ' : '') + kind : 'no arguments'}`);
      return result instanceof Promise ? result.then(() => false) : false;
    });
    if (scope !== undefined || when) available.set(name, () => inScope() && (when ? when() : true));
    // Click-only commands have a typeable default too. RET distinguishes a name
    // from a longer name beginning with it. Natural shorter defaults coexist.
    const command = L.get(name);
    const unbind = bindDefault(runtime, 'extended', extendedKeys(name), name);
    remove = () => {
      unbind?.(); available.delete(name);
      if (L.get(name) === command) L.set(name, undefined);
    };
  }
  if (image) publish(image);
  else {
    if (definitions.has(name)) throw new Error('Duplicate command: ' + name);
    definitions.set(name, publish);
  }
  return () => {
    if (!live) return;
    live = false;
    if (definitions.get(name) === publish) definitions.delete(name);
    remove?.(); remove = undefined;
  };
}
export const extendedKeys = (name: string) => [...name.slice(3), 'RET'].join(' ');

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
    await callCommand(L, cmd, f, value);
  },
  items(includeUnavailable = false): PaletteItem[] {
    if (!image) return [];
    const { L } = image;
    const names = L.commandNames();
    return (includeUnavailable ? names : names.filter(n => !available.has(n) || available.get(n)!())).map(name => ({
      k: 'command', name, l: commandLabel(name),
    }));
  },
};

function commandLabel(name: string): string {
  const L = image!.L, sym = L.intern(name), id = L.prop(sym, 'wb-view-id');
  if (typeof id === 'string') return 'View: ' + (viewById(id)?.title ?? id);
  return name.startsWith('wb-') ? L.fnOrNull(sym)?.doc || name : name;
}

// Binding removal uses the original map and leaf. Scheme may have replaced
// either the live map or a prefix, or put a different command on the key.
const defaultPrefixes = new WeakSet<EdwinKeymap>();
function bindDefault({ Ed, L }: Runtime, mapName: string, keys: string, name: CommandName): Dispose | undefined {
  let map = keymap(mapName);
  const parts = Ed.kbd(keys).split(' '), leaf = parts.pop()!;
  const parents: [EdwinKeymap, string, EdwinKeymap][] = [];
  for (const key of parts) {
    const binding = map.map.get(key);
    let child: EdwinKeymap;
    if (binding instanceof Ed.Keymap) child = binding;
    else {
      if (Ed.lookupIn(map, [key]) !== undefined) return;
      child = new Ed.Keymap();
      defaultPrefixes.add(child);
      map.map.set(key, child);
    }
    parents.push([map, key, child]);
    map = child;
  }
  if (Ed.lookupIn(map, [leaf]) !== undefined) return;
  const binding = L.intern(name);
  map.map.set(leaf, binding);
  return () => {
    if (map.map.get(leaf) === binding) map.map.delete(leaf);
    for (let i = parents.length - 1; i >= 0; i--) {
      const [parent, key, child] = parents[i];
      if (!defaultPrefixes.has(child) || child.parent || child.map.size || parent.map.get(key) !== child) break;
      parent.map.delete(key);
    }
  };
}

function scheduleBinding(publish: (r: Runtime) => Dispose | undefined): Dispose {
  let unbind: Dispose | undefined;
  const install = (r: Runtime) => { unbind = publish(r); };
  if (image) install(image); else bindings.add(install);
  return () => { bindings.delete(install); unbind?.(); unbind = undefined; };
}

export interface ViewCommandScope {
  register: typeof register;
  bind(map: string, keys: string, name: CommandName): void;
}

export function scopedViewCommands(own: (dispose: Dispose) => void): ViewCommandScope {
  // Forward register's overloads unchanged while giving every declaration an owner.
  const registerOwned = ((...args: Parameters<typeof register>) => {
    const dispose = register(...args);
    own(dispose);
    return dispose;
  }) as typeof register;
  return { register: registerOwned, bind(map: string, keys: string, name: CommandName): void {
    own(scheduleBinding(r => bindDefault(r, map, keys, name)));
  } };
}

export function registerViewDestination({ id, title }: BoardView, open: ViewContext['open'], keys: string): Dispose {
  const name = `wb-view-${id}` as const;
  const remove = register(name, 'View: ' + title, () => open(id));
  const unbind = scheduleBinding(r => {
    r.L.put(r.L.intern(name), 'wb-view-id', id);
    return bindDefault(r, 'views', keys, name);
  });
  return () => { unbind(); remove(); };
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
      else choices.set(fn, { k: 'view', l, run: () => callCommand(L, def, fn) });
    }
  }
  walk(keymap('views'));
  return [...choices.values()];
}

/** DOM action boundary. Programmatic callers use the rejecting run() operation. */
export function runCommand(name: string, value?: number | string): void {
  void viewCommands.run(name, value).catch(e => toast(e instanceof Error ? e.message : String(e)));
}

export function installViewCommands(L: EdwinLisp, Ed: EdwinApi): void {
  if (image?.L === L) return;
  const runtime = { L, Ed };
  for (const publish of definitions.values()) publish(runtime);
  for (const bind of bindings) bind(runtime);
  definitions.clear(); bindings.clear();
  image = runtime;
  installed.resolve(runtime);
}
