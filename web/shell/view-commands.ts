import { ask, type AskChoices } from '../board/connection';
import { toast } from '../core/toast';
import { installKeyHelp } from './describe';
import { callCommand, keymap } from './host-keys';
import { prepareMailHtml, type PreparedMail } from '../cards/mail';
import { $, el } from '../core/dom';
import { editorLayout } from '../views/editor-layout';
import { LayoutMail, MAIL_INFO_TEXT, mailLabel, type MailInfo } from '../views/layout-mail';
import { mapViews, viewById, watchViews, type BoardView } from '../views/registry';
import { openView, openViewOn } from '../views/switch';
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

function readArgument(Ed: EdwinApi, prompt: string, initial = '', choices?: AskChoices): Promise<string> {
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

export function registerViewDestination({ id, title }: BoardView, keys: string): Dispose {
  const name = `wb-view-${id}` as const;
  const remove = register(name, 'View: ' + title, () => openView(id));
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

// A message's headers for wb-show-mail-html: at most these four, each one string as Edwin's
// notmuch-show-html-part bounds them. They stay hostile text; the pane escapes and clips them.
const MAIL_INFO_KEYS = { subject: 'subject', from: 'from', date: 'date', 'message-id': 'messageId' } as const;
function decodeMailInfo(L: EdwinLisp, info: unknown): MailInfo {
  const bad = (why: string): never => L.signal('user-error', 'wb-show-mail-html: ' + why);
  const result = { subject: '', from: '', date: '', messageId: '' }, seen = new Set<string>();
  let cells = Object.keys(MAIL_INFO_KEYS).length;
  while (info !== L.NIL) {
    if (!(info instanceof L.Pair)) return bad('INFO must be a proper list');
    if (--cells < 0) return bad('INFO has too many entries');
    const pair = info.car;
    if (!(pair instanceof L.Pair)) return bad('INFO must be an association list');
    const key = pair.car instanceof L.Sym ? pair.car.name : pair.car;
    if (typeof key !== 'string' || !Object.hasOwn(MAIL_INFO_KEYS, key)) return bad('INFO keys are subject, from, date and message-id');
    if (seen.has(key)) return bad('duplicate INFO key');
    seen.add(key);
    if (typeof pair.cdr !== 'string' || pair.cdr.length > MAIL_INFO_TEXT) return bad(`each INFO value must be a string of at most ${MAIL_INFO_TEXT} characters`);
    result[MAIL_INFO_KEYS[key as keyof typeof MAIL_INFO_KEYS]] = pair.cdr.toWellFormed();
    info = info.cdr;
  }
  return result;
}

// F-A65: a mail that comes when its reader is elsewhere is offered, once no dialog is open. Only the
// newest one waits for that.
let waiting = new AbortController();
function offerMail(info: MailInfo, show: () => void): void {
  waiting.abort(); waiting = new AbortController();
  const dialog = $('dialog:modal');
  if (dialog) dialog.addEventListener('close', () => offerMail(info, show), { once: true, signal: waiting.signal });
  else toast(el('bdi', null, mailLabel(info)), 30_000, ['Show mail', show]);
}

const viewIds: AskChoices = { read: () => mapViews(v => v.id), watch: watchViews };

export function installViewCommands(L: EdwinLisp, Ed: EdwinApi): void {
  if (image?.L === L) return;
  installKeyHelp(L, Ed);
  Ed.defineKey(keymap('global'), 'C-h k', L.intern('describe-key'));
  Ed.defineKey(keymap('global'), 'C-h c', L.intern('describe-key-briefly'));
  L.D('wb-views', '', 'Return the registered Workbench views as an alist of (ID . TITLE) string pairs.', args => {
    if (args.length) return L.signal('user-error', 'wb-views expects no arguments');
    return L.listOf(mapViews(({ id, title }) => L.cons(id, title)));
  });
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
  L.D('wb-show-mail-html', 'HTML INFO', 'Show the HTML mail part HTML in an Editor layout tab, with no script and no network, and its links listed beside it. ' +
    'INFO is an alist of subject, from, date and message-id strings. The tab is in memory only. When no Edwin frame has the focus, it asks in its minibuffer or for a key, or a dialog is open, the mail is offered in a notice instead. Return #t when dispatched; signal user-error if HTML cannot be shown.', args => {
    const [html, info] = args;
    if (args.length !== 2 || typeof html !== 'string') return L.signal('user-error', 'wb-show-mail-html expects an HTML string and an INFO alist');
    const fields = decodeMailInfo(L, info);
    let mail: PreparedMail;
    try { mail = prepareMailHtml(html); } catch (e) { return L.signal('user-error', e instanceof Error ? e.message : String(e)); }
    const page = new LayoutMail(mail, fields);
    // As wb-open-view: a request from synchronous Scheme. openViewOn displays any failure.
    const show = () => void openViewOn('editor-layout', () => editorLayout.showMail(page)).catch(() => page.close());
    const host = document.hasFocus() ? document.activeElement?.closest('.edwin-frame') : null, frame = host && Ed.E.frames.find(f => f.root === host);
    if (frame && !frame.mini && frame.prompt == null && !$('dialog:modal, .overlay:not([hidden])')) show();
    else offerMail(fields, show);
    return true;
  });
  const runtime = { L, Ed };
  for (const publish of definitions.values()) publish(runtime);
  for (const bind of bindings) bind(runtime);
  definitions.clear(); bindings.clear();
  image = runtime;
  installed.resolve(runtime);
}
