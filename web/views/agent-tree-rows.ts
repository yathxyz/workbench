import { el, svgEl } from '../core/dom';
import { runCommand } from '../shell/view-commands';
import type { Detail, Does, Doing, Line, TreeNode } from './agent-tree-page';

const ICON: Record<Does, [string, string]> = {
  run: ['command', 'M3 4l4 4-4 4M8.5 12h4.5'],
  edit: ['edit', 'M3 13l.7-3 6.8-6.8 2.3 2.3L6 12.3z'],
  read: ['read', 'M4 2.5h5.5L12 5v8.5H4zM6.3 7.5h3.4M6.3 10.3h3.4'],
  search: ['search', 'M7 3a4 4 0 1 0 0 8 4 4 0 0 0 0-8zM10 10l3.2 3.2'],
  web: ['web request', 'M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11zM2.5 8h11M8 2.5c-3 3-3 8 0 11M8 2.5c3 3 3 8 0 11'],
  helper: ['helper', 'M3.5 6h9v6.5h-9zM8 6V3.2M6.2 8.8v1M9.8 8.8v1'],
  message: ['message', 'M2.5 3.5h11v7H8l-3 2.6v-2.6H2.5z'],
  other: ['other call', 'M8 5.2a2.8 2.8 0 1 0 0 5.6 2.8 2.8 0 0 0 0-5.6z'],
};
export function icon(does: Does = 'other'): SVGElement {
  const svg = svgEl('svg', { viewBox: '0 0 16 16', class: 'at-icon', role: 'img', 'aria-label': ICON[does][0] });
  svg.append(svgEl('path', { d: ICON[does][1] }));
  return svg;
}
// A tool with no sign of its own says its name: do_it is "do it".
const toolName = (label: string) => label.replace(/_/g, ' ');

export function ago(t: number): string {
  const s = Math.max(0, Date.now() - t) / 1000;
  return s < 60 ? 'now' : s < 3600 ? Math.floor(s / 60) + 'm' : s < 86400 ? Math.floor(s / 3600) + 'h' : Math.floor(s / 86400) + 'd';
}
export function lasted(ms: number): string {
  const s = Math.round(ms / 1000), m = Math.floor(s / 60);
  return s < 60 ? s + 's' : m < 60 ? `${m}m ${s % 60}s` : `${Math.floor(m / 60)}h ${m % 60}m`;
}
function clock(t: number): HTMLElement {
  const d = new Date(t), today = d.toDateString() === new Date().toDateString(), e = el('time', 'at-time');
  e.dateTime = d.toISOString(); e.title = d.toLocaleString();
  e.textContent = d.toLocaleString([], { ...(today ? {} : { day: 'numeric', month: 'short' }), hour: '2-digit', minute: '2-digit', hour12: false });
  return e;
}
export function treeButton(label: string, command: string, id?: number, tip?: string) {
  const b = el('button', 'tb', label), name = 'wb-agent-tree-' + command;
  b.dataset.command = name;
  if (id !== undefined) { b.dataset.commandArg = String(id); b.tabIndex = -1; }
  if (tip) {
    b.title = tip; b.setAttribute('aria-label', tip);
    if (id === undefined) { b.dataset.keyTip = name; b.dataset.tip = tip; }
  }
  b.onclick = e => { e.stopPropagation(); runCommand(name, id); };
  return b;
}
// Agents write Markdown. Only what carries meaning in a line is drawn; the rest stays
// as written, so nothing in a transcript becomes a link, an image or an action.
function prose(text: string, whole: boolean): HTMLElement {
  const box = el('div', 'at-prose' + (whole ? ' at-whole' : ''));
  const inline = (to: HTMLElement, s: string) => {
    for (const part of s.split(/(`[^`\n]+`|\*\*[^*\n]+\*\*)/)) {
      if (/^`.+`$/.test(part)) to.append(el('code', null, part.slice(1, -1)));
      else if (/^\*\*.+\*\*$/.test(part)) to.append(el('b', null, part.slice(2, -2)));
      else if (part) to.append(part);
    }
  };
  if (!whole) {
    const plain = text.replace(/^#+ |^```.*\n?|^\|[-:| ]+\|\n?/gm, '').replace(/^\| *(.*?) *\|$/gm, (_, row) => row.replace(/ *\| */g, ' · '))
      .replace(/\[([^\]\n]+)\]\(\S+?\)/g, '$1').replace(/\n\s*\n/g, '\n');
    inline(box, plain); return box;
  }

  text.split(/^```.*$/m).forEach((block, i) => {
    if (i % 2) { box.append(el('pre', null, block.replace(/^\n|\n$/g, ''))); return; }
    for (const par of block.split(/\n\s*\n/)) {
      const trimmed = par.replace(/^\n+|\s+$/g, ''), heading = /^#+ /.test(trimmed), table = /^\|.*\|$/m.test(trimmed);
      if (trimmed) { const p = el(table ? 'pre' : 'p', heading ? 'at-h' : null); inline(p, trimmed.replace(/^#+ /gm, '')); box.append(p); }
    }
  });
  return box;
}
// One line of a longer text, without the marks that only its reader needs.
const plain = (text: string): string => text.replace(/\*\*|<\/?tool_use_error>/g, '');
export function doing(d: Doing | undefined, running: boolean): (Node | string)[] {
  if (!d) return [];
  const said = d.does ? icon(d.does) : null;
  const lead = !running ? 'Last: ' : !d.done ? 'Now: ' : said ? 'Thinking, after: ' : 'Working, said: ';
  return [el('span', 'at-lead', lead), ...(said ? [said, ' '] : []), el('bdi', null, plain(d.summary) || d.label)];
}
export function stateMark(state: string | undefined): HTMLElement {
  const e = el('span', 'at-state', (state ?? 'state unknown').replace(/_/g, ' '));
  e.dataset.state = state ?? '';
  return e;
}
function detail(n: TreeNode, d: Detail): HTMLElement[] {
  return d.parts.map((part, i) => {
    const box = el('div', 'at-part');
    if (part.title) box.append(el('span', 'at-part-title', part.title));
    box.append(!d.raw && n.kind !== 'tool' && n.kind !== 'result' ? prose(part.text, true) : el('pre', null, part.text || '(empty)'));
    if (part.next !== null && d.parts.findIndex(p => p.next !== null) === i) box.append(treeButton('More', 'next-body', n.id, 'Read more of it'));
    return box;
  });
}
const plural = (n: number, what: string) => `${n} ${what}${n === 1 ? '' : 's'}`;

// What a finished step did. Files count once however often they were read; a shell
// command can read several, so there only the times are known.
function sums(parts: TreeNode[]): string {
  const by = (does: Does) => parts.filter(t => t.does === does);
  const times = (n: number) => n === 1 ? 'once' : `${n} times`;
  const files = (of: TreeNode[], verb: string) => of.some(t => !t.files) ? `${verb} files ${times(of.length)}`
    : `${verb} ${plural(new Set(of.flatMap(t => t.files)).size, 'file')}`;
  const says: [Does, (of: TreeNode[]) => string][] = [
    ['edit', of => files(of, 'edited')], ['run', of => 'ran ' + plural(of.length, 'command')], ['read', of => files(of, 'read')],
    ['search', of => 'searched ' + times(of.length)], ['web', of => 'made ' + plural(of.length, 'web request')],
    ['message', of => 'sent ' + plural(of.length, 'message')], ['helper', of => 'started ' + plural(of.length, 'helper')],
    ['other', of => 'made ' + plural(of.length, 'other call')],
  ];
  const text = says.flatMap(([does, say]) => { const of = by(does); return of.length ? [say(of)] : []; }).join(', ');
  return text[0].toUpperCase() + text.slice(1);
}

/* What a row shows. It is drawn again when one of these is another object or value. */
export function shows(line: Line, d: Detail | undefined): unknown[] {
  const { node, level, start, folded, run, results, more, above } = line;
  return [node, level, start, folded, more, above, d, run?.open, run?.cut, run?.parts.length, run?.parts.at(-1), ...(results ?? []),
    node.kind === 'agent' && node.state === 'running' && Math.floor(Date.now() / 60000)];
}
export function makeRow(line: Line, d: Detail | undefined): HTMLElement {
  const { node: n, run, folded } = line, row = el('div', 'at-row'), main = el('div', 'at-line'), side = el('div', 'at-side');
  const kind = run ? 'run' : n.kind;
  row.id = 'at-' + line.id; row.dataset.id = String(line.id); row.dataset.kind = kind; row.dataset.level = String(line.level);
  row.setAttribute('role', 'treeitem'); row.setAttribute('aria-level', String(line.level + 1));
  row.classList.toggle('at-start', line.start); row.classList.toggle('at-failure', n.error || n.state === 'failed');
  const open = run ? run.open : folded !== undefined ? !folded : n.body || n.kind === 'tool' ? !!d : undefined;
  if (open !== undefined) row.setAttribute('aria-expanded', String(open));
  if (line.above) row.append(treeButton(`↑ ${line.above} earlier`, 'earlier', undefined, 'Read earlier records'));

  const text = n.text ?? n.summary, whole = !!d && !d.raw;
  if (run) {
    const failed = run.parts.filter(t => t.errors).length;
    main.append(el('span', 'at-chevron', run.open ? '▾' : '▸'), el('span', 'at-count', sums(run.parts)),
      ...(run.steps > 1 ? [el('span', 'at-steps', `in ${run.steps} steps` + (run.cut ? ' or more' : ''))] : []));
    if (failed) side.append(el('span', 'at-failed', `${failed} failed`));
    const from = run.parts[0].at, to = run.parts.at(-1)!;
    if (from && to.at) side.append(el('span', 'at-took', lasted(to.at + (to.took ?? 0) - from)));
  } else if (n.kind === 'agent') {
    const running = n.state === 'running', card = el('div', 'at-card'), top = el('div', 'at-card-top');
    top.append(icon('helper'), el('bdi', 'at-name', n.summary), stateMark(n.state));
    const facts = [n.label, n.took ? lasted(n.took) : running && n.at ? lasted(Date.now() - n.at) : ''].filter(Boolean).join(' · ');
    const now = el('div', 'at-doing'); now.append(...doing(n.doing, running));
    card.append(top, el('div', 'at-facts', facts), now); main.append(card);
    side.append(treeButton('Open', 'enter', n.id, 'Open this helper'));
  } else if (n.kind === 'tool') {
    const failed = line.results?.find(r => r.error);
    const says = el('bdi', 'at-summary', n.summary); says.title = `${n.label}: ${n.summary}`;
    main.append(icon(n.does), ...(n.does === 'other' ? [el('span', 'at-label', toolName(n.label))] : []), says);
    if (n.open) side.append(el('span', 'at-open', 'waits for an answer'));
    if (n.state === 'failed') side.append(el('span', 'at-failed', 'failed'));
    if (n.state === 'stopped') side.append(el('span', null, 'stopped'));
    if (n.took && n.took >= 1000) side.append(el('span', 'at-took', lasted(n.took)));
    if (failed && !d) main.append(el('bdi', 'at-why', plain(failed.summary)));
  } else {
    const head = el('div', 'at-head');
    if (n.kind === 'turn') {
      const count = folded ? el('span', 'at-count', n.children === 1 ? '1 entry' : `${n.children} entries`) : null;
      head.append(el('span', 'at-chevron', folded ? '▸' : '▾'), el('span', 'at-label', n.label), ...(n.at ? [clock(n.at)] : []), ...(count ? [count] : []));
    } else if (n.kind !== 'message') head.append(el('span', 'at-label', n.label));
    if (whole || text === n.label) main.append(head);
    else main.append(head, prose(text, false));
    if (n.kind === 'message' && n.at) side.append(clock(n.at));
  }
  if (n.branch) side.append(treeButton('Fork', 'seek', n.id, 'Another path from an earlier entry. Go there'));
  if (n.body && !d && (n.kind === 'turn' || n.kind === 'message')) row.classList.add('at-cut');
  if (!run) side.append(treeButton('{ }', 'raw', n.id, 'Show the stored record'));
  if (n.kind === 'turn' && n.body) side.append(treeButton(whole ? 'Less' : 'All of it', 'body', n.id, whole ? 'Show less' : 'Show the whole text'));
  main.append(side); row.append(main);
  if (d) { const box = el('div', d.raw ? 'at-detail at-raw' : 'at-detail'); box.append(...detail(n, d)); row.append(box); }
  if (line.more) row.append(treeButton(`${line.more} more helpers`, 'children', n.id));
  main.onclick = () => {
    if (!getSelection()?.isCollapsed) return;
    const fold = run || folded !== undefined || n.kind === 'tool' || n.body;
    runCommand('wb-agent-tree-' + (n.kind === 'agent' ? 'enter' : fold ? 'fold' : 'select'), line.id);
  };
  return row;
}
