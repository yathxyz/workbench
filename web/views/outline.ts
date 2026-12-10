import type { ViewContext } from './registry';
import { badgeOf } from '../canvas/cards';
import { fullPath } from '../canvas/layout';
import { agentLabel } from '../cards/agent';
import { $, $$, el } from '../core/dom';
import { childrenOf, frameList, nodeList, parentOf, pathOf, S } from '../core/state';
import { backlinksOf, edOpen, headingsOf } from './editor';
import { runCommand } from '../shell/view-commands';
import { pageText, setView } from './switch';

// ------------------------------------------------------------------ outline view: the whole workspace as a tree
let context: ViewContext;
type Control = { owner: BoardNode | null; group: string; action: string };
const controls = new WeakMap<Element, Control>();
export function mountOutline(ctx: ViewContext): void {
  context = ctx;
  ctx.onDispose(() => $('#ol-list')!.replaceChildren());
  ctx.commands.register('wb-outline-show-on-canvas', 'Outline: Show on the canvas',
    id => ctx.open('canvas', { kind: 'node', id }), { string: 'Node ID: ' }, undefined, 'outline');
  ctx.commands.register('wb-outline-open-in-editor', 'Outline: Open in the editor',
    id => ctx.open('editor', { kind: 'page', id }), { string: 'Page ID: ' }, undefined, 'outline');
}

export function openOutlineTarget(t: JsonObject): void {
  const id = t.id as string;
  const control = renderOutline(Object.hasOwn(S.nodes, id) ? S.nodes[id] : undefined);
  if (!control) throw new Error('No such outline node: ' + id);
  control.closest('details')!.open = true;
  control.setAttribute('aria-current', 'true');
  control.focus({ preventScroll: true });
  control.scrollIntoView({ block: 'nearest' });
}

export function renderOutline(target?: BoardNode): HTMLElement | undefined {
  if (context.signal.aborted) return;
  const { hub } = context.sessions.list();
  const list = $('#ol-list')!, open = new Set($$('#ol-list details:not([open])').map(d => d.dataset.k));
  // Session and page updates rebuild the rows. Restore only the same action on
  // the same board object, and never take focus back from outside the outline.
  const active = !target && document.activeElement ? controls.get(document.activeElement) : undefined;
  const marked = list.querySelector('[aria-current=true]');
  const current = !target && marked ? controls.get(marked) : undefined;
  let restore: HTMLElement | undefined;
  const track = (element: HTMLElement, owner: BoardNode | null, group: string, action: string) => {
    controls.set(element, { owner, group, action });
    if (active && active.owner === owner && active.group === group && active.action === action) restore = element;
    if (current && current.owner === owner && current.group === group && current.action === action) element.setAttribute('aria-current', 'true');
  };
  list.replaceChildren();
  const groups = new Map<string, { f: FrameNode | null; items: BoardNode[] }>(frameList().sort((a, b) => fullPath(a).localeCompare(fullPath(b))).map(f => [f.id, { f, items: [] }])); groups.set('', { f: null, items: [] });
  const groupOf = (n: BoardNode): string => (n.in && S.nodes[n.in] ? n.in : '');
  const targetGroup = target && target.kind !== 'frame' ? groupOf(target) : undefined;
  let destination: HTMLElement | undefined;
  for (const n of nodeList()) groups.get(groupOf(n))!.items.push(n);
  const row = (n: BoardNode, depth: number, box: HTMLElement, group: string): void => {
    const r = el('div', 'ol-row'); r.style.setProperty('--d', depth as unknown as string);
    r.innerHTML = '<span class="ol-k"></span><button class="ol-name"></button><span class="ol-meta"></span><span class="ol-acts"></span>';
    $('.ol-k', r)!.textContent = n.kind === 'buffer' ? 'page' : badgeOf(n);
    const name = $('.ol-name', r)!;
    name.textContent = depth && parentOf(n.id) ? n.name : pathOf(n.id);
    name.onclick = () => n.kind === 'buffer' ? edOpen(n) : setView('canvas', { kind: 'node', id: n.id });
    track(name, n, group, 'name');
    if (n === target && group === targetGroup) destination = name;
    let meta: string | undefined = '';
    if (n.kind === 'buffer') { const t = pageText(n), links = (t.match(/\[\[[^\]]+\]\]/g) || []).length, bl = backlinksOf(n).length; meta = [`${t.split('\n').length} lines`, links && `${links} links out`, bl && `${bl} in`].filter(Boolean).join(' · '); }
    else if (n.kind === 'term') meta = n.backend === 'pty' ? 'real shell' : 'inactive shell';
    else if (n.kind === 'acp') meta = agentLabel(n.agent) + ' · ' + (hub[n.id]?.state || '…').replace(/_/g, ' ');
    else if (n.kind === 'ref') meta = 'from ' + (n.srcLabel || '?');
    const pipes = S.edges.filter(e => e.from === n.id && e.type !== 'spawn').map(e => `${e.type} → ${S.nodes[e.to]?.name}`);
    $('.ol-meta', r)!.textContent = [meta, ...pipes].filter(Boolean).join(' · ');
    const acts = $('.ol-acts', r)!, B = (t: string, title: string, command: `wb-outline-${string}`) => {
      const b = el('button', 'mini', t); b.title = title; b.dataset.command = command; b.dataset.commandArg = n.id;
      track(b, n, group, command);
      b.onclick = () => runCommand(command, n.id); acts.append(b);
    };
    B('canvas', 'Show on the canvas', 'wb-outline-show-on-canvas');
    if (n.kind === 'buffer') B('edit', 'Open in the editor', 'wb-outline-open-in-editor');
    box.append(r);
    if (n.kind === 'buffer') for (const h of headingsOf(pageText(n)).filter(h => h.level > 1 || headingsOf(pageText(n)).length > 1)) {
      const hr = el('button', 'ol-h'); hr.style.setProperty('--d', depth + h.level - 1 as unknown as string); hr.textContent = h.text; hr.onclick = () => edOpen(n, h.pos); box.append(hr);
      track(hr, n, group, `heading:${h.pos}:${h.text}`);
    }
    for (const c of childrenOf(n.id, 'spawn')) row(c, depth + 1, box, group);
  };
  for (const [k, g] of groups) {
    const isTargetFolder = target === g.f;
    if (!g.items.length && !isTargetFolder) continue;
    const d = el('details', 'ol-group'); d.dataset.k = k || 'loose'; d.open = !open.has(d.dataset.k);
    const sm = el('summary'); sm.innerHTML = '<b></b> <span class="muted"></span>';
    $('b', sm)!.textContent = g.f ? fullPath(g.f) + '/' : 'Loose on the canvas'; $('span', sm)!.textContent = `${g.items.length} node${g.items.length > 1 ? 's' : ''}`;
    track(sm, g.f, k, 'group');
    if (isTargetFolder) destination = sm;
    d.append(sm);
    const roots = g.items.filter(n => { const p = parentOf(n.id); return !p || !S.nodes[p] || groupOf(S.nodes[p]) !== k; });
    for (const n of roots.sort((a, b) => a.y - b.y || a.x - b.x)) row(n, 0, d, k);
    list.append(d);
  }
  if (active) (restore ?? list.closest<HTMLElement>('.view'))?.focus({ preventScroll: true });
  return destination;
}
