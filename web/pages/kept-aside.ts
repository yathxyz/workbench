import { bar, barClear } from '../board/connection';
import { boardBrowserKey } from '../board/persistence';
import { el, uid } from '../core/dom';
import { lineOps } from '../core/line-ops';
import { FR, nodeList } from '../core/state';
import { toast } from '../shell/chrome';
import { frAppend, frBufNow, frCloseUnused, frDown, frReplaceAll, frUnlessDown, frWatchMoves, frWhenBuf, frWhenWritable } from './edwin';

// ------------------------------------------------------------------ typed text that edwind did not take (F-A55)
// When what was typed here no longer fits the saved page, Edwin shows the saved page and gives the page as it was typed
// to 'kept-aside'. It stays in this browser's storage, one entry per text, until the person has chosen.
// NODE is the page's card: it still names the page after a rename that no tab here saw.
interface Kept { id: string; node?: string; buf: string; base: string; text: string; at: number }
const kept = new Map<string, Kept>(), unstored = new Set<string>();
// The chosen text on its way to edwind. Its entry goes once edwind has it; a text set aside again meanwhile keeps it.
const sending = new Map<string, EdwinBuffer>();
let shown: { id: string; close: (next?: EdwinBuffer | null) => void } | null = null;   // the open comparison
const prefix = () => boardBrowserKey('kept-aside:');
// Leaving the page now would lose a text this browser could not store.
export const keptWarnBeforeUnload = (): boolean => unstored.size > 0;

export function keptAsideWire(Ed: EdwinApi): void {
  Ed.sync.on('kept-aside', ({ buf, copy, base }: { buf: string; copy: EdwinBuffer; base: string }) => {
    for (const [id, b] of sending) if (b.id === buf) sending.delete(id);
    const k: Kept = { id: uid('k'), buf, base, text: copy.text, at: Date.now() };
    k.node = pageOf(k)?.id; kept.set(k.id, k); put(k); render();
  });
  frWatchMoves(new AbortController().signal, map => {
    load();   // another tab may have decided one already: writing it here would bring it back
    for (const k of kept.values()) if (map(k.buf) !== k.buf) { k.buf = map(k.buf); put(k); }
    render();
  });
  addEventListener('storage', e => { if (e.key === null || e.key.startsWith(prefix())) load(); });
  load();
}
function put(k: Kept) {
  try { localStorage.setItem(prefix() + k.id, JSON.stringify(k)); unstored.delete(k.id); } catch { unstored.add(k.id); }
}
// Storage is shared by the browser's tabs: what another tab has decided goes here too.
function load() {
  for (const id of kept.keys()) if (!unstored.has(id)) kept.delete(id);
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i)!; if (!key.startsWith(prefix())) continue;
      const k: Kept = JSON.parse(localStorage.getItem(key)!); kept.set(k.id, k);
    }
  } catch (e) { console.warn('kept-aside', e); }
  render();
}
function drop(id: string) {
  kept.delete(id); unstored.delete(id); sending.delete(id);
  try { localStorage.removeItem(prefix() + id); } catch {}
  render();
}
function pageOf(k: Kept): PageNode | undefined {
  const pages = nodeList().filter((n): n is PageNode => n.kind === 'buffer' && !!n.buf);
  return pages.find(n => n.id === k.node) ?? pages.find(n => frBufNow(n.buf!) === frBufNow(k.buf));
}
const nameOf = (k: Kept) => pageOf(k)?.name || k.buf;
const waiting = () => [...kept.values()].filter(k => !sending.has(k.id)).sort((a, b) => a.at - b.at);
function render() {
  if (shown && !kept.has(shown.id)) shown.close();   // decided in another tab
  const list = waiting(); if (!list.length) return barClear('kept');
  const names = [...new Set(list.map(nameOf))].join(', ');
  bar('kept', `Some of what you typed in ${names} could not be matched with the saved page. Both versions are kept.`
    + (list.some(k => unstored.has(k.id)) ? ' This browser cannot store yours: it is lost when this tab reloads or closes.' : ''),
  [['Compare', () => void compare()]]);
}

// The lines of TEXT, each with whether BASE lacks it.
const changedLines = (base: string, text: string): [boolean, string][] =>
  lineOps(base.split('\n'), text.split('\n')).filter(([op]) => op !== '-').map(([op, line]) => [op === '+', line]);
function version(title: string, lines: [boolean, string][]): HTMLElement {
  const box = el('section'), pre = el('pre', 'tk-body');
  lines.forEach(([changed, line], i) => { if (i) pre.append('\n'); pre.append(changed ? el('mark', '', line) : line); });
  pre.tabIndex = 0; box.append(el('h4', '', title), pre);
  return box;
}
async function savedPage(k: Kept): Promise<EdwinBuffer | null> {
  if (frDown()) return null;
  const n = pageOf(k);
  try { return await frUnlessDown(n ? frWhenBuf(n) : FR.Ed!.sync.open(frBufNow(k.buf))); } catch { return null; }
}
async function compare(note = ''): Promise<void> {
  const list = waiting(), k = list[0]; if (!k) return;
  const b = await savedPage(k);
  if (!kept.has(k.id) || (!shown && document.querySelector('dialog:modal'))) return;
  shown?.close(b);
  const d = el('dialog', 'tk-dialog kept-aside'), saved = b?.text, mine = changedLines(k.base, k.text), marked = mine.filter(([changed]) => changed).map(([, line]) => line).join('\n');
  const heading = el('h3', '', nameOf(k)); heading.id = 'kept-aside-title'; d.setAttribute('aria-labelledby', heading.id);
  const readOnly = !!b?.meta.readOnly, writable = !!b && !readOnly;
  const say = [note, !b ? 'The saved page cannot be opened now. You can copy your text or decide later.' : readOnly ? 'The saved page is read-only now. You can copy your text or decide later.' : '',
    list.length > 1 ? `The first of ${list.length} texts.` : ''].filter(Boolean).join(' ');
  const cols = el('div', 'tk-fields');
  cols.append(version('Saved page', saved === undefined ? [] : changedLines(k.base, saved)), version(`As you typed it, ${new Date(k.at).toLocaleString()}`, mine));
  const buttons = el('div', 'ex-btns');
  const add = (label: string, act: () => void, on = true) => { const e = el('button', 'tb', label); e.type = 'button'; e.disabled = !on; e.onclick = act; buttons.append(e); return e; };
  // NEXT: the page of the comparison that replaces this one; it still needs that copy.
  const close = (next?: EdwinBuffer | null) => { d.close(); d.remove(); if (shown === self) shown = null; if (b && b !== next) frCloseUnused(b); }, self = shown = { id: k.id, close };
  const use = async (edit: (b: EdwinBuffer) => boolean) => {
    const n = pageOf(k), to = n ? await frWhenWritable(n) : await savedPage(k);
    load();   // another tab may have decided this text, its event still on the way
    if (shown !== self) return;
    if (frDown()) return void compare();   // offline, the edit would wait and then undo what others wrote meanwhile
    if (!to || to !== b || to.text !== saved) return void compare('The saved page has changed meanwhile.');
    sending.set(k.id, to);
    if (!edit(to)) { sending.delete(k.id); toast(`${nameOf(k)} cannot be edited now`); }
    close(); render(); void sent(k.id, to);
  };
  add('Copy my text', () => { navigator.clipboard.writeText(k.text).then(() => toast('Your text is copied'), () => toast('The browser did not allow copying')); });
  add('Decide later', () => close()).autofocus = true;
  add(b ? 'Keep the saved page' : 'Discard my text', () => { close(); drop(k.id); });
  add('Put my marked lines below', () => void use(to => frAppend(to, marked)), writable && !!marked);
  add('Take my text', () => void use(to => frReplaceAll(to, k.text)), writable);
  d.append(heading); if (say) d.append(el('p', '', say)); d.append(cols, buttons);
  d.oncancel = e => { e.preventDefault(); close(); };
  document.body.append(d); d.showModal();
  for (const pre of d.querySelectorAll('pre')) { const m = pre.querySelector('mark'); if (m) pre.scrollTop = m.offsetTop - pre.offsetTop; }
}
async function sent(id: string, b: EdwinBuffer) {
  while (sending.get(id) === b) {
    if (FR.online && !b.inflight && !b.queue?.length) return drop(id);
    await new Promise(r => setTimeout(r, 200));
  }
  render();
}
