import { viewIds } from '../views/registry';
import { openView } from '../views/switch';

type CommandName = `wb-${string}`;
type Handler = (...args: number[]) => void | Promise<void>;
const pending = new Map<CommandName, { doc: string; handler: Handler; numberPrompt?: string }>();
let runtime: EdwinLisp | undefined;

function publish(L: EdwinLisp, name: CommandName, doc: string, handler: Handler, numberPrompt?: string) {
  if (L.get(name) !== undefined) throw new Error('Duplicate command: ' + name);
  L.CMD(name, numberPrompt ? 'n' + numberPrompt : '', numberPrompt ? 'NUMBER' : '', doc, args => {
    if (numberPrompt) {
      if (args.length !== 1 || typeof args[0] !== 'number' || !Number.isFinite(args[0])) return L.signal('user-error', name + ' needs one finite number');
      return handler(args[0]) ?? false;
    }
    if (args.length) return L.signal('user-error', name + ' takes no arguments');
    return handler() ?? false;
  });
}

// Views mount before Edwin boots. Queue definitions, not invocations; once published,
// always resolve the command in Edwin so init.scm can replace it.
export const viewCommands = {
  get ready() { return runtime !== undefined; },
  register(name: CommandName, doc: string, handler: Handler, numberPrompt?: string): void {
    if (runtime) publish(runtime, name, doc, handler, numberPrompt);
    else {
      if (pending.has(name)) throw new Error('Duplicate command: ' + name);
      pending.set(name, { doc, handler, numberPrompt });
    }
  },
  async run(name: CommandName, value?: number): Promise<void> {
    if (!runtime) throw new Error('Edwin commands are not ready');
    runtime.resetOps();
    if (value === undefined) await runtime.call('call-interactively', [runtime.intern(name)]);
    else await runtime.call(name, [value]);
  },
};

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
  if (runtime === L) return;
  L.CMD('wb-open-view', async () => [await Ed.readMini('Open Workbench view: ', '', viewIds, { require: true })], 'VIEW [TARGET]',
    'Ask this Workbench tab to open VIEW, optionally on a TARGET alist. Return #t when dispatched; the board reports navigation errors.', args => {
      const [view, target] = args;
      if (args.length < 1 || args.length > 2 || typeof view !== 'string' || !view || view.length > 1024) return L.signal('user-error', 'wb-open-view expects a view name and optionally a target alist');
      const data = args.length === 2 ? decodeTarget(L, target) : undefined;
      // Like Edwin’s open-page, this is a request from synchronous Scheme. Do not hand a JS Promise
      // to the evaluator (which may discard it in a begin). openView itself displays any rejection.
      void openView(view, data).catch(() => {});
      return true;
    });
  for (const [name, { doc, handler, numberPrompt }] of pending) publish(L, name, doc, handler, numberPrompt);
  pending.clear(); runtime = L;
}
