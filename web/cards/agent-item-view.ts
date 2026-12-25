import { el } from '../core/dom';
import { runCommand } from '../shell/view-commands';
import { type AcpDiffContent, acpDiff, type AcpItem, type AcpToolItem, acpToolLocations, acpToolText, vtext } from './agent-items';

// The items of a transcript as elements of the card: messages, tool calls and diffs. Agent text goes through textContent only.

let disclosureSerial = 0;
export const disclosures = new WeakMap<HTMLButtonElement, HTMLPreElement | string>();
const TOOL_GLYPH: Record<string, string> = { pending: '○', in_progress: '◐', completed: '✓', failed: '✗' };
export function acpItemEl(it: AcpItem): HTMLElement {
  if (it.k === 'thought') { const d = el('details', 'ag-thought'); d.append(el('summary', '', 'thinking'), el('div', 'ag-msg')); return d; }
  return el('div', ({ user: 'ag-msg ag-user', asst: 'ag-msg ag-asst', tool: 'ag-tool', sep: 'ag-sep' } as Record<string, string>)[it.k] || 'ag-note');
}
function acpToolStatus(it: AcpToolItem) {
  const status = vtext(it.status);
  return Object.hasOwn(TOOL_GLYPH, status) ? status : 'pending';
}
export function acpFill(it: AcpItem) {
  const e = it.el!;
  if (it.k === 'user' || it.k === 'asst') e.textContent = it.text;
  else if (it.k === 'thought') e.lastChild!.textContent = it.text;
  else if (it.k === 'note') {
    e.hidden = it.cls === 'held';   // the pending panel already displays the request in the DOM fallback
    e.textContent = it.text; e.classList.toggle('err', it.cls === 'err'); e.classList.toggle('warn', it.cls === 'warn');
  }
  else if (it.k === 'status') e.hidden = true;   // the DOM fallback has its own plan and settings
  else if (it.k === 'tool') {
    const st = acpToolStatus(it), h = el('div', 'th'), locs = acpToolLocations(it.locations);
    h.append(el('span', 'tg ' + st, TOOL_GLYPH[st]), el('b', '', vtext(it.kind) || 'tool'), el('span', 'tt', vtext(it.title)));
    const parts: HTMLElement[] = [h];
    if (locs != null) parts.push(el('div', 'tl', locs));
    for (const c of Array.isArray(it.content) ? it.content : []) parts.push(toolContent(c));
    e.replaceChildren(...parts); e.dataset.status = st;
  }
}
function toolContent(item: JsonValue): HTMLElement {
  const c = item as JsonObject | null;
  if (c?.type === 'diff') return lineDiff(c);
  const t = acpToolText(item);
  if (c?.type === 'terminal') return el('div', 'ag-note', t);
  const lines = t.split('\n').length, pre = el('pre', lines > 20 ? 'clip' : '', t);
  if (lines <= 20) return pre;
  const box = el('div');
  box.append(pre, acpDisclosure('show all ' + lines + ' lines', pre)); return box;
}
export function lineDiff(d: AcpDiffContent): HTMLElement {
  const { title, lines, large } = acpDiff(d), box = el('div', 'ag-diff');
  box.append(el('div', 'dp', title));
  if (large != null) {
    box.append(el('div', 'gap', lines[0][1]));
    box.append(acpDisclosure('show new text', large));
  } else {
    const pre = el('pre');
    for (const [cls, text] of lines) pre.append(el('div', cls, text));
    box.append(pre);
  }
  return box;
}

function acpDisclosure(label: string, content: HTMLPreElement | string): HTMLButtonElement {
  const button = el('button', 'more', label);
  button.type = 'button'; button.id = `agent-output:${++disclosureSerial}`;
  disclosures.set(button, content);
  button.onclick = () => runCommand('wb-agent-reveal-output', button.id);
  return button;
}
