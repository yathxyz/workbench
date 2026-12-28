import { INFO } from '../board/rpc';
import { webUrlOk } from '../cards/create';
import { $, el } from '../core/dom';
import { toast } from '../core/toast';
import { runCommand, type CommandName } from '../shell/view-commands';
import { brainClient } from './brain';
import { closeNote } from './finished';
import { ISSUE_FIELDS, MADE_FIELDS, madeOf, type Made } from './made-state';
import type { ViewContext } from './registry';
import { OBS } from './sessions';
import { closeUnseen } from './unseen';

const TOP = 4;
// In the order of the whole list. The last two are folded.
const STATES: Record<string, string> = { waits: 'Waits for you', current: 'Current', outdated: 'Out of date', unjudged: 'Not judged', replaced: 'Replaced', parked: 'Parked' };
const FOLDED = ['replaced', 'parked'];
let made: Made[] = [], failure = '', asked = 0, drawn = '', paint = () => {};
const turned = new Set<string>(), busy = new Set<string>();   // states that the owner folded or unfolded; ids
/** The detail pane shows all of them. */
export let madeOpen = false;
export function closeMade(): void { madeOpen = false; }

export async function madeLoad(): Promise<void> {
  if (!INFO?.brain) return;
  const turn = ++asked;
  try {
    const [rows, issues, mark] = await Promise.all([
      brainClient.all({ tag: 'artifact', gone: 1, fields: MADE_FIELDS }), brainClient.all({ tag: 'issue', has: 'names', fields: ISSUE_FIELDS }),
      // Without the key that marks, nothing can be news.
      brainClient.mark().catch(() => null),
    ]);
    if (turn !== asked) return;
    made = madeOf(rows, issues, mark); failure = '';
  } catch (e) { if (turn === asked) failure = (e as Error).message; }
  paint();
}

const wordOf = (state: string) => Object.hasOwn(STATES, state) ? STATES[state]! : state.charAt(0).toUpperCase() + state.slice(1).replaceAll('_', ' ');
const time = (r: Made) => Date.parse(r.changed_at) || 0;
/* The date, and the time too while it is today's. */
function dateOf(r: Made): string {
  const at = new Date(time(r)), now = new Date();
  if (!time(r)) return 'no date';
  if (at.toDateString() === now.toDateString()) return 'today ' + at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return at.toLocaleDateString([], { day: 'numeric', month: 'short', ...(at.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }) });
}
/* What waits for the owner, then what is new, changed or replaced. */
const onTop = () => made.filter(r => r.state === 'waits' || r.news).sort((a, b) => Number(b.state === 'waits') - Number(a.state === 'waits') || time(b) - time(a));

function button(label: string, command: CommandName, id: string | undefined, title: string): HTMLButtonElement {
  const b = el('button', 'tb', label);
  b.type = 'button'; b.title = title; b.dataset.command = command; if (id) b.dataset.commandArg = id;
  b.onclick = () => runCommand(command, id);
  // A key that is held down answers once, not also what shows after it.
  b.onkeydown = e => { if (e.repeat) e.preventDefault(); };
  return b;
}
function row(r: Made): HTMLElement {
  const node = el('div', 'made' + (r.state === 'waits' ? ' waits' : '') + (busy.has(r.id) ? ' busy' : '')), { url, host, path } = r, name = r.title || 'untitled';
  node.dataset.id = r.id; node.setAttribute('role', 'listitem');
  let title: HTMLElement;
  if (webUrlOk(url)) {
    const a = el('a', '', name); a.href = url; a.target = '_blank'; a.rel = 'noopener noreferrer'; title = a;
  } else {
    const b = el('button', '', name); b.type = 'button'; b.dataset.command = 'wb-made-open'; b.dataset.commandArg = r.id;
    b.onclick = () => runCommand('wb-made-open', r.id); title = b;
  }
  title.classList.add('made-title'); title.dir = 'auto';
  const before = r.news ? r.replaces.join(', ') : '';
  const say = (text: string, cls = '') => { if (text) { const p = el('p', cls, text.charAt(0).toUpperCase() + text.slice(1)); p.dir = 'auto'; node.append(p); } };
  node.append(title, el('div', 'made-meta', [r.news, wordOf(r.state), r.type, r.project, r.version && 'version ' + r.version, dateOf(r)].filter(Boolean).join(' · ')));
  if (r.state === 'waits' && r.question) say(r.question, 'made-asks'); else say(r.about);
  say(r.why); say(before && 'replaces ' + before); say(r.remark);
  if (title.tagName !== 'A') say(path && (host ? 'on ' + host : 'in the folder') + ': ' + path, 'made-place');
  const acts = el('div', 'fin-acts');
  if (r.state === 'waits') {
    const session = Object.values(OBS).find(o => o.leads && o.leads === r.project && !o.endedAt);
    if (session) acts.append(button('Its session', 'wb-made-session', session.id, 'Go to the session that leads this project, to answer there'));
    acts.append(button('Answered', 'wb-made-answered', r.id, 'You have answered this, in the page or in its session: it waits no longer'), button('Not needed', 'wb-made-not-needed', r.id, 'The question needs no answer any more'));
  } else if (r.news) acts.append(button('Seen', 'wb-made-seen', r.id, 'You have seen this: it leaves the news'));
  for (const b of acts.children) b.setAttribute('aria-label', b.textContent + ': ' + name);
  if (acts.childElementCount) node.append(acts);
  return node;
}
/* Fills BOX anew, with the keyboard where it was; what is gone gives it to nothing that writes. */
function refill(box: HTMLElement, ...nodes: Node[]): void {
  const e = document.activeElement as HTMLElement | null, held = box.contains(e) ? [e!.closest<HTMLElement>('[data-id]')?.dataset.id, e!.dataset.command, e!.closest<HTMLElement>('[data-state]')?.dataset.state] : null, top = box.scrollTop;
  box.replaceChildren(...nodes);
  box.scrollTop = top;
  if (!held) return;
  const [id, command, state] = held, within = id ? $(`[data-id="${CSS.escape(id)}"]`, box) : state ? $(`[data-state="${CSS.escape(state)}"]`, box) : box;
  const same = within && (command ? $(`[data-command="${command}"]`, within) : $('a, summary', within));
  same?.focus({ preventScroll: true });
  // It may be gone, or in a group that is folded: then the heading of the group, where a key still held down does no harm.
  if (!box.contains(document.activeElement)) (within?.closest('details')?.querySelector('summary') ?? $('summary', box) ?? $('a, button', box))?.focus({ preventScroll: true });
}
const signature = () => JSON.stringify([made, failure, [...busy], new Date().toDateString(), Object.values(OBS).filter(o => o.leads && !o.endedAt).map(o => [o.id, o.leads])]);

/** The group above the sessions: what waits, what is new, and the way to all of them. */
export function madeRender(): void {
  const box = $('#mesh-made'); if (!box) return;
  const top = onTop(), now = signature(), all = button(`All ${made.length} by state`, 'wb-made-all', undefined, 'Every page, film and build that agents made');
  box.hidden = !made.length && !failure;
  if (now === drawn) return;
  drawn = now;
  const head = el('div', 'made-head'); head.append(el('div', 'mesh-group', 'Pages and builds')); if (made.length) head.append(all);
  const rows = el('div'); rows.setAttribute('role', 'list'); rows.append(...top.slice(0, TOP).map(row));
  const nodes: Node[] = top.length ? [head, rows] : [head];
  if (top.length > TOP) nodes.push(el('p', 'fin-why muted', `${top.length - TOP} more are new or wait for you.`));
  if (failure) { const p = el('p', 'fin-why muted', 'Pages and builds may be missing here: ' + failure); p.setAttribute('role', 'status'); nodes.push(p); }
  refill(box, ...nodes);
}
function noteFold(group: HTMLDetailsElement): void {
  const state = group.dataset.state!;
  if (group.open === FOLDED.includes(state)) turned.add(state); else turned.delete(state);
}
/** All of them by state, in the detail pane. */
export function madeShown(box: HTMLElement): void {
  const now = signature(), shown = $('.made-all', box);
  if (shown?.dataset.drawn === now) return;
  // The event of the last press may still be on its way.
  shown?.querySelectorAll('details').forEach(noteFold);
  const back = el('button', 'tb mesh-back', '← Sessions'), head = el('div', 'mesh-head'), list = el('div', 'made-all');
  back.dataset.command = 'wb-agents-back'; back.onclick = () => runCommand('wb-agents-back');
  head.append(el('h3', '', 'Pages and builds'), el('div', 'mesh-meta', 'what agents made, by state'));
  list.dataset.drawn = now;
  const names = [...new Set([...Object.keys(STATES), ...made.map(r => r.state)])], order = [...names.filter(s => !FOLDED.includes(s)), ...FOLDED];
  for (const state of order) {
    const of = made.filter(r => r.state === state).sort((a, b) => time(b) - time(a)); if (!of.length) continue;
    const group = el('details'), rows = el('div'); group.dataset.state = state;
    group.open = FOLDED.includes(state) === turned.has(state);
    group.ontoggle = () => noteFold(group);
    rows.setAttribute('role', 'list'); rows.append(...of.map(row));
    group.append(el('summary', '', `${wordOf(state)} (${of.length})`), rows); list.append(group);
  }
  if (!made.length) list.append(el('p', 'muted', failure || 'No page or build is noted in second-brain.'));
  refill(box, back, head, list);
}

async function settle({ id, base, question }: Made, answer?: 'answered' | 'not needed'): Promise<void> {
  if (busy.has(id)) return;
  busy.add(id); paint();
  try {
    await brainClient.seen(id, base, answer && { answered: { question, answer } });
    if (answer === 'answered') toast('Noted. second-brain keeps that you answered, not the answer itself.');
  } catch (e) { toast((e as Error).message, 12000); }
  // Its buttons rest until the list is read again: this one is old.
  await madeLoad();
  busy.delete(id); paint();
}

export function mountMade(ctx: ViewContext, render: () => void): void {
  paint = render;
  const { commands } = ctx, find = (id: string) => made.find(r => r.id === id);
  const one = (name: CommandName, doc: string, act: (r: Made) => unknown) => commands.register(name, 'Agents: ' + doc, (id?: string) => {
    const r = id && find(id); if (r) return act(r); toast('Press the button on the row of the page or build.');
  }, { optional: 'string' }, () => made.length, 'agents');
  one('wb-made-seen', 'You have seen a page or build', r => settle(r));
  one('wb-made-answered', 'You have answered what a page or build asked', r => settle(r, 'answered'));
  one('wb-made-not-needed', 'A page or build needs no answer any more', r => settle(r, 'not needed'));
  one('wb-made-open', 'Open the record of a page or build', r => ctx.open('records', { kind: 'brain', id: r.id }));
  commands.register('wb-made-session', 'Agents: Go to the session that a page or build belongs to', (id?: string) => { if (id) return ctx.open('agents', { kind: 'agent-row', id }); }, { optional: 'string' }, () => made.length, 'agents');
  commands.register('wb-made-all', 'Agents: Read all pages and builds by state', () => {
    closeNote(); closeUnseen(); madeOpen = true; $('#v-agents')!.classList.add('detail-open'); render(); $('#mesh-detail summary')?.focus();
  }, undefined, () => made.length, 'agents');
}
