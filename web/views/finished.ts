import { ATTN_SIG, attnTitle } from '../board/shell-tools';
import { INFO } from '../board/rpc';
import { $, el } from '../core/dom';
import { toast } from '../core/toast';
import { appPath } from '../core/urls';
import { runCommand } from '../shell/view-commands';
import { ago } from './agent-tree-rows';
import { closeMade, madeLoad } from './made';
import type { ViewContext } from './registry';
import { OBS } from './sessions';
import { closeUnseen, mountUnseen, unseenLoad } from './unseen';

// The sessions that finished, until their owner has read the closing record, and those
// that ended without one (F-A57).
interface Finished { id: string; base: number; at: string; number: string | null; name: string; summary: { label: string; text: string }[]; result: string; needs: string; open: string; text: string; apart: boolean }
type Row = { id: string; at: number; number: string; name: string; note?: Finished; last?: string };

const REFRESH = 60_000;
const rows = new Map<string, HTMLElement>();
let records: Finished[] = [], more = false, failure = '', asked = 0, soon = 0, paint = finishedRender;
/** The record that the detail pane shows. */
export let openNote: string | null = null;
export function closeNote(): void { openNote = null; }

const list = (): Row[] => [
  ...records.map(note => ({ id: note.id, at: Date.parse(note.at), number: note.number || '', name: note.name, note })),
  ...Object.values(OBS).filter(o => o.lost).map(o => ({ id: o.id, at: o.endedAt || o.lastAt, number: o.number || '', name: o.title, last: o.lastMessage || '' })),
].sort((a, b) => b.at - a.at);

/** Asks for the list; the page does so once it knows whether there is a second-brain. */
export async function finishedLoad(): Promise<void> {
  if (!INFO?.brain) return;
  const turn = ++asked;
  try {
    const r = await fetch(appPath('/api/finished'), { redirect: 'manual', cache: 'no-store' });
    const answer = await r.json().catch(() => null);
    if (turn !== asked) return;
    if (r.ok && answer) { ({ records, more } = answer); failure = ''; }
    else failure = answer?.error || 'Workbench did not answer';
  } catch { if (turn === asked) failure = 'Workbench did not answer'; }
  paint();
}
/** A session that led a project has ended: its record is there now. */
export function finishedSoon(): void { clearTimeout(soon); soon = setTimeout(() => { void finishedLoad(); }, 500); }

function button(label: string, command: string, id: string, title = ''): HTMLButtonElement {
  const b = el('button', 'tb', label);
  b.type = 'button'; b.title = title; b.dataset.command = command; b.dataset.commandArg = id;
  b.onclick = () => runCommand(command, id);
  return b;
}
function build(r: Row): HTMLElement {
  const row = el('div', 'fin' + (r.note ? '' : ' lost')), main = el('div', 'fin-main'), head = el('div', 'fin-head');
  const acts = el('div', 'fin-acts'), form = el('form', 'fin-say'), text = el('input'), send = el('button', 'tb', 'Send');
  row.dataset.id = r.id; row.setAttribute('role', 'listitem');
  head.append(el('span', 'num'), el('b'), el('span', 'fin-at'));
  acts.append(button('Seen', 'wb-finished-seen', r.id, 'You have read this: it leaves the list'), button('Go on', 'wb-finished-go-on', r.id, 'Open this agent again with a line of text'),
    r.note ? button('Open the note', 'wb-finished-open', r.id, 'Read the whole closing record') : button('Read its tree', 'wb-agents-tree', r.id));
  form.hidden = true; text.setAttribute('aria-label', 'What it should do next'); text.placeholder = 'What it should do next'; text.maxLength = 8000; send.type = 'submit';
  form.append(text, send);
  form.onsubmit = e => { e.preventDefault(); if (text.value.trim()) void settle(r.id, text.value.trim()); };
  text.onkeydown = e => { if (e.key === 'Escape') { e.stopPropagation(); form.hidden = true; $('[data-command="wb-finished-go-on"]', row)!.focus(); } };
  main.append(head, el('dl', 'fin-points'), el('p', 'fin-result'), el('p', 'fin-open'), el('p', 'fin-needs'), acts, form);
  row.append(el('i', 'dot'), main);
  return row;
}
function fill(row: HTMLElement, r: Row): void {
  const put = (sel: string, text: string) => { const e = $(sel, row)!; if (e.textContent !== text) e.textContent = text; };
  const { note } = r;
  put('.num', r.number); put('b', r.name); put('.fin-at', ago(r.at));
  put('.fin-result', note ? note.result : 'Ended without a record.' + (r.last ? ` Its last words: “${r.last}”` : ''));
  // Its labelled summary says what is open and what the owner does first, unless it says that there is nothing.
  const summary = note?.summary || [], older = !!note && !summary.length, says = (label: string) => summary.some(p => p.label === label && !nothing(p));
  const nothing = (p: { text: string }) => /^\W*(nothing|none)\W*$/i.test(p.text), points = $('.fin-points', row)!, now = JSON.stringify(summary);
  if (points.dataset.says !== now) {
    points.dataset.says = now;
    points.replaceChildren(...summary.map(p => {
      const line = el('div', p.label === 'Your step' && !nothing(p) ? 'you' : ''); line.append(el('dt', '', p.label), el('dd', '', p.text)); return line;
    }));
  }
  put('.fin-open', older || note?.open && !says('Not done') ? 'Open: ' + (note.open || 'nothing.') : ''); put('.fin-needs', older || note?.needs && !says('Your step') ? 'Needs you: ' + (note.needs || 'nothing.') : '');
  $('.fin-needs', row)!.classList.toggle('you', !!note?.needs);
  row.classList.toggle('on', openNote === r.id);
}
/** The list above the sessions, and its count, which every view shows. */
export function finishedRender(): void {
  const all = list(), box = $('#mesh-finished'), count = $('#finished-count');
  if (ATTN_SIG.finished !== all.length) { ATTN_SIG.finished = all.length; attnTitle(); }
  if (count) { count.hidden = !all.length; const text = all.length + (more ? '+' : '') + ' finished'; if (count.textContent !== text) count.textContent = text; }
  if (!box) return;
  box.hidden = !all.length && !failure;
  for (const id of rows.keys()) if (!all.some(r => r.id === id)) { rows.get(id)!.remove(); rows.delete(id); }
  all.forEach((r, i) => {
    let row = rows.get(r.id); if (!row) { row = build(r); rows.set(r.id, row); }
    fill(row, r);
    if (box.children[i + 1] !== row) box.insertBefore(row, box.children[i + 1] || null);
  });
  const why = $('.fin-why', box)!; why.hidden = !failure; why.textContent = failure && 'Finished agents may be missing here: ' + failure;
}
/** The whole record; false when it is no longer in the list. */
export function noteShown(box: HTMLElement): boolean {
  const note = records.find(r => r.id === openNote);
  if (!note) { openNote = null; return false; }
  const shown = $('.fin-note', box);
  if (shown?.dataset.id === note.id && shown.dataset.base === String(note.base)) return true;
  const back = el('button', 'tb mesh-back', '← Sessions'), head = el('div', 'mesh-head'), number = el('span', 'num', note.number || ''), body = el('div', 'fin-note');
  back.dataset.command = 'wb-agents-back'; back.onclick = () => runCommand('wb-agents-back');
  const acts = el('div', 'ex-btns'); acts.append(button('Seen', 'wb-finished-seen', note.id));
  head.append(number, el('h3', '', note.name), acts, el('div', 'mesh-meta', 'closing record · finished ' + new Date(note.at).toLocaleString() + (note.apart ? ' · kept in its own folder' : '')));
  body.dataset.id = note.id; body.dataset.base = String(note.base);
  let text: string[] = [];
  const flush = () => { const t = text.join('\n').trim(); if (t) body.append(el('p', '', t)); text = []; };
  for (const line of note.text.split('\n')) {
    const h = /^#+ +(.*)$|^\*\*(.*)\*\*$/.exec(line.trim());
    if (h) { flush(); body.append(el('h4', '', h[1] ?? h[2])); } else text.push(line);
  }
  flush();
  box.replaceChildren(back, head, body);
  return true;
}
async function settle(id: string, text?: string): Promise<void> {
  const row = rows.get(id), note = records.find(r => r.id === id);
  if (!row || row.classList.contains('busy')) return;
  row.classList.add('busy');
  let why = 'Workbench did not answer';
  try {
    const r = await fetch(appPath('/api/finished/' + encodeURIComponent(id)), { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text, ...(note && { base: note.base }) }) });
    const answer = await r.json().catch(() => null);
    why = r.ok && answer ? '' : answer?.error || why;
  } catch {}
  row.classList.remove('busy');
  if (why) toast(why, 12000);
  else if (text) toast('It goes on with your text.');
  if (note) await finishedLoad();
}

export function mountFinished(ctx: ViewContext, render: () => void): void {
  paint = render;
  const { commands, signal } = ctx, byId = { optional: 'string' } as const;
  const named = (id?: string) => id ?? list()[0]?.id, some = () => !!list().length;
  commands.register('wb-finished-seen', 'Agents: You have read of a finished agent', (id?: string) => {
    // A record that was read cannot be brought back: never one that is not open.
    const at = id ?? openNote; if (at) return settle(at); toast('Open the record first, or press Seen on its row.');
  }, byId, some, 'agents');
  commands.register('wb-finished-go-on', 'Agents: Open a finished agent again with a line of text', (id?: string) => {
    const row = rows.get(named(id) || ''), form = row && $('.fin-say', row); if (!form) return;
    form.hidden = !form.hidden; if (!form.hidden) $('input', form)!.focus();
  }, byId, some, 'agents');
  commands.register('wb-finished-open', 'Agents: Read the closing record of a finished agent', (id?: string) => {
    closeMade(); closeUnseen(); openNote = named(id) ?? null; if (openNote) $('#v-agents')!.classList.add('detail-open'); render();
  }, byId, some, 'agents');
  const load = () => { if (!document.hidden) { void finishedLoad(); void madeLoad(); void unseenLoad(); } };
  mountUnseen(ctx, render, load);
  $('#finished-count')!.addEventListener('click', () => { void ctx.open('agents'); }, { signal });
  const timer = setInterval(() => { load(); finishedRender(); }, REFRESH);
  document.addEventListener('visibilitychange', load, { signal });
  ctx.onDispose(() => clearInterval(timer));
}
