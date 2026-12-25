import { prepareMailHtml, type PreparedMail } from '../cards/mail';
import { $, el } from '../core/dom';
import { toast } from '../core/toast';
import type { AskChoices } from './ask';
import { installKeyHelp } from './describe';
import { keymap } from './host-keys';
import { extendedKeys, readArgument } from './view-commands';
import { editorLayout } from '../views/editor-layout';
import { LayoutMail, MAIL_INFO_TEXT, mailLabel, type MailInfo } from '../views/layout-mail';
import { mapViews, watchViews } from '../views/registry';
import { openView, openViewOn } from '../views/switch';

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

// The Scheme that opens views and mail in this tab, and the help for keys.
export function installViewScheme(L: EdwinLisp, Ed: EdwinApi): void {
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
}
