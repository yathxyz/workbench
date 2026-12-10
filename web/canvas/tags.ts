import { dirty } from '../board/persistence';
import { AGENT_TOOLS, findNode } from '../board/tools';
import { place, renderTree, updateTitle } from './cards';
import { addNode } from './nodes';
import { adopt } from './selection';
import { $, el } from '../core/dom';
import { activeId, childrenOf, live, nodeList, pathOf, S } from '../core/state';
import { toast } from '../shell/chrome';
import { askName } from '../shell/palette';
import { runCommand, viewCommands } from '../shell/view-commands';
import { renderRanger } from '../views/navigator';
import { VIEW } from '../views/switch';

// ------------------------------------------------------------------ tags on nodes; agents are terminals; no assistant pane
// A node carries tags. Some are read off the node itself (auto), the rest are the user's. #agent: a terminal whose foreground
// process is an agent CLI. #aggregator: the node is a container (folders always are; a tagged terminal gets a folder of its own).
const AGENT_RE = /^(claude|claude-code|oh-my-pi|omp|aider|codex|gemini|goose|opencode|copilot|cursor-agent|amp|crush|pi)$/i;
export let TAG_FILTER = '';
function autoTags(n: BoardNode): string[] {
  const t: string[] = [];
  if (n.kind === 'frame') { t.push('aggregator'); if (n.host) t.push('host'); }
  if (n.kind === 'term') { const first = (n.cmd || '').trim().split(/\s+/)[0]?.split('/').pop() || ''; if ((n._fg && AGENT_RE.test(n._fg)) || AGENT_RE.test(first)) t.push('agent'); }
  if (n.kind === 'acp') t.push('agent');   // the state is never a tag: tags write the board
  return t;
}
export function tagsOf(n: BoardNode | null | undefined): string[] { return n ? [...new Set([...autoTags(n), ...(n.tags || [])])] : []; }
function cleanTags(v: unknown): string[] { return [...new Set(String(Array.isArray(v) ? v.join(' ') : v || '').toLowerCase().split(/[\s,#]+/).map(x => x.replace(/[^a-z0-9_\-:.\/]/g, '')).filter(Boolean))]; }
export function renderTags(n: BoardNode, L: LiveEntry) {
  const box = L?.hdr && $('.tags', L.hdr); if (!box) return;
  const auto = new Set(autoTags(n)); box.replaceChildren();
  box.onclick = ev => {
    const tag = (ev.target as HTMLElement).dataset.tag;
    if (tag) { ev.stopPropagation(); runCommand('wb-tag-filter', TAG_FILTER === tag ? '' : tag); }
  };
  for (const t of tagsOf(n)) {
    if (n.kind === 'frame' && t === 'aggregator') continue;
    const sp = el('span', auto.has(t) ? 'auto' : ''); sp.textContent = '#' + t; sp.dataset.tag = t;
    sp.title = (auto.has(t) ? 'from the node itself · ' : '') + 'click to filter by #' + t; box.append(sp);
  }
  if (L.el) L.el.classList.toggle('dim', !!TAG_FILTER && !tagsOf(n).includes(TAG_FILTER));
}
export function retag(n: BoardNode) { const L = live[n.id]; if (L) renderTags(n, L); renderTree(); }
export function setTags(n: BoardNode | null | undefined, tags: unknown, { remove }: { remove?: boolean } = {}): string[] {
  if (!n) return [];
  const t = cleanTags(tags);
  n.tags = remove ? (n.tags || []).filter(x => !t.includes(x)) : [...new Set([...(n.tags || []), ...t])];
  if (!n.tags.length) delete n.tags;
  if (n.kind !== 'frame') {
    if (tagsOf(n).includes('aggregator') && !n.agg) aggWrap(n);
    else if (!tagsOf(n).includes('aggregator') && n.agg) { const f = S.nodes[n.agg] as FrameNode | undefined; if (f) delete f.owner; delete n.agg; if (f) updateTitle(f); }
  }
  updateTitle(n); renderTree(); if (VIEW === 'ranger') renderRanger(); dirty();
  return tagsOf(n);
}
// An aggregator that is not a folder gets one: the node moves inside it, and its spawned children land there too.
function aggWrap(n: BoardNode) {
  if (n.kind === 'frame' || (n.agg && S.nodes[n.agg])) return S.nodes[n.agg!];
  const f = addNode({ kind: 'frame', name: n.name, mode: 'free', shape: 'folder', x: n.x - 24, y: n.y - 56, w: Math.max(n.w + 48, 520), h: Math.max(n.h + 96, 420), in: n.in, owner: n.id }) as FrameNode;
  n.agg = f.id; adopt(n, f, null); n.x = f.x + 16; n.y = f.y + 44; place(n); updateTitle(f); updateTitle(n);
  for (const k of childrenOf(n.id, 'spawn')) if (S.nodes[k.id] && (k.in || null) === (f.in || null)) adopt(k, f, null);
  return f;
}
export function tagPrompt(n: BoardNode | null | '') {
  if (!n) { toast('Click a node first, then press # to tag it.'); return; }
  const known = [...new Set(nodeList().flatMap(tagsOf))].filter(t => t !== 'aggregator').slice(0, 12);
  askName(`Tags for ${n.name}${known.length ? ' (known: ' + known.map(t => '#' + t).join(' ') + ')' : ''}. Prefix - to remove.`, (n.tags || []).map(t => '#' + t).join(' '), v => {
    const parts = String(v).split(/\s+/), rm = parts.filter(p => p.startsWith('-')).map(p => p.slice(1)), add = parts.filter(p => !p.startsWith('-'));
    if (rm.length) setTags(n, rm, { remove: true });
    n.tags = []; setTags(n, add);
    toast(tagsOf(n).length ? n.name + ': ' + tagsOf(n).map(t => '#' + t).join(' ') : n.name + ': no tags');
  });
}
export function tagFilter(tag: string) {
  TAG_FILTER = cleanTags(tag)[0] || '';
  for (const n of nodeList()) { const L = live[n.id]; if (L?.el) L.el.classList.toggle('dim', !!TAG_FILTER && !tagsOf(n).includes(TAG_FILTER)); }
  let chip = $('#tag-chip');
  if (!TAG_FILTER) { chip?.remove(); renderTree(); return; }
  if (!chip) { chip = el('div'); chip.id = 'tag-chip'; document.body.append(chip); }
  const n = nodeList().filter(x => tagsOf(x).includes(TAG_FILTER)).length;
  chip.innerHTML = ''; chip.append(`#${TAG_FILTER} · ${n} node${n === 1 ? '' : 's'}`); const x = el('button', 'mini', '✕'); x.title = 'Clear the filter'; x.onclick = () => runCommand('wb-tag-clear'); chip.append(x);
  renderTree();
}

export function registerTags(): void {
  viewCommands.register('wb-tag-filter', 'Filter nodes by tag…', tag => {
    if (tag === undefined) askName('Tag to show (empty clears)', TAG_FILTER ? '#' + TAG_FILTER : '#', v => tagFilter(v));
    else tagFilter(tag);
  }, { optional: 'string' });
  viewCommands.register('wb-tag-clear', 'Clear the tag filter', () => tagFilter(''), undefined, () => !!TAG_FILTER);
  viewCommands.register('wb-tag-aggregate', 'Tags: make the active node an aggregator (a folder of its own)', () => {
    const n = activeId && S.nodes[activeId]; if (n) setTags(n, ['aggregator']);
  }, undefined, () => !!activeId);
  AGENT_TOOLS.push(
    { name: 'tag_node', description: 'Add tags to a node (or remove them with remove: true). Tags: agent, aggregator (makes the node a container with its own folder), or any word.', inputSchema: { type: 'object', properties: { path: { type: 'string' }, tags: { type: 'string', description: 'space-separated' }, remove: { type: 'boolean' } }, required: ['path', 'tags'] },
      run: ({ path, tags, remove }: { path: string; tags: string; remove?: boolean }) => { const n = findNode(path); if (!n) throw new Error('no node at ' + path); return pathOf(n.id) + ': ' + (setTags(n, tags, { remove: !!remove }).map(t => '#' + t).join(' ') || 'no tags'); } },
    { name: 'list_nodes', description: 'List nodes on the board: path, kind and tags. tag filters.', inputSchema: { type: 'object', properties: { tag: { type: 'string' } } },
      run: ({ tag }: { tag?: string } = {}) => nodeList().filter(n => !tag || tagsOf(n).includes(cleanTags(tag)[0])).map(n => `${pathOf(n.id)} · ${n.kind}${n.kind === 'term' && n._fg ? ' (' + n._fg + ')' : ''}${tagsOf(n).map(t => ' #' + t).join('')}`).join('\n') || '(no nodes)' },
    { name: 'list_tools', description: 'List the board tools and their input fields.', inputSchema: { type: 'object', properties: {} },
      run: () => AGENT_TOOLS.map(t => `${t.name}(${Object.keys(t.inputSchema?.properties || {}).join(', ')}): ${t.description}`).join('\n') },
  );
}
